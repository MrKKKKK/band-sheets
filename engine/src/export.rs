//! Writing the song to an audio file (#328, docs/export-design.md): the
//! same [`Renderer`] the sound card runs, run as fast as it goes by a
//! thread of an engine started for it alone (`--render <rate>`).
//!
//! Two passes: the song as 32-bit floats into a temporary file ([`render`]
//! finds where it ends there), then the file asked for, measured on the
//! way (before it is rounded: a rounded over no longer says how far over it
//! was). Only the first pass is slow. With a target loudness the song is
//! measured in between, and the second pass gives it the gain that takes
//! ([`Aligned`]).

use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use flac_codec::encode::FlacSampleWriter;

use crate::loudness::TruePeak;
use crate::measure::Cells;
use crate::media::{self, Codec};
use crate::mix::{BLOCK, Renderer};
use crate::wav;

/// Silence run through the song's chains first (seconds): a plugin's first
/// blocks may be slow or still move its settings to where they are.
const SETTLE_SECONDS: f64 = 0.5;
/// What rings after the song ends once it stays under this for
/// [`QUIET_SECONDS`] (−90 dB).
const QUIET: f32 = 3.162_277_7e-5;
const QUIET_SECONDS: f64 = 1.0;
/// The longest ring kept, its last [`FADE_SECONDS`] fading out.
const MAX_RING_SECONDS: f64 = 10.0;
const FADE_SECONDS: f64 = 0.5;
/// Samples over 0 dBFS this close together are one place.
const OVER_APART_SECONDS: f64 = 0.1;
/// The share of the progress the first pass is, and up to where the song
/// is measured when it gets a target loudness.
const FIRST_PASS: f64 = 0.9;
const MEASURED: f64 = 0.95;
/// A target loudness never takes the true peak over this (−1 dBTP): there
/// is no limiter, the gain stops there.
const CEILING_DB: f64 = -1.0;
/// The progress when done.
const WHOLE: f64 = 1_000.0;

/// How a sample is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sample {
    /// Rounded with dither.
    Pcm16,
    Pcm24,
    Float32,
}

impl Sample {
    /// From the protocol's `bits`.
    pub fn from_bits(bits: u64) -> Option<Self> {
        match bits {
            16 => Some(Self::Pcm16),
            24 => Some(Self::Pcm24),
            32 => Some(Self::Float32),
            _ => None,
        }
    }

    pub fn bits(self) -> u16 {
        match self {
            Self::Pcm16 => 16,
            Self::Pcm24 => 24,
            Self::Float32 => 32,
        }
    }
}

/// The kind of file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Wav(Sample),
    /// 16 or 24 bits.
    Flac(Sample),
    /// By the encoders Windows has, from 16 bits, at so many kbps.
    Lossy(Codec, u32),
}

impl Format {
    /// From the protocol's `format`, `bits` and `kbps`.
    pub fn new(name: &str, bits: Option<u64>, kbps: Option<u64>) -> Option<Self> {
        let sample = bits.and_then(Sample::from_bits);
        let kbps = kbps.and_then(|v| u32::try_from(v).ok().filter(|v| (1..=320).contains(v)));
        match name {
            "wav" => sample.map(Self::Wav),
            "flac" => sample.filter(|s| *s != Sample::Float32).map(Self::Flac),
            "mp3" => kbps.map(|v| Self::Lossy(Codec::Mp3, v)),
            "aac" => kbps.map(|v| Self::Lossy(Codec::Aac, v)),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Wav(_) => "wav",
            Self::Flac(_) => "flac",
            Self::Lossy(Codec::Mp3, _) => "mp3",
            Self::Lossy(Codec::Aac, _) => "aac",
        }
    }

    pub fn bits(self) -> Option<u32> {
        match self {
            Self::Wav(sample) | Self::Flac(sample) => Some(sample.bits().into()),
            Self::Lossy(..) => None,
        }
    }

    pub fn kbps(self) -> Option<u32> {
        match self {
            Self::Lossy(_, kbps) => Some(kbps),
            _ => None,
        }
    }
}

/// What to write.
#[derive(Debug, Clone, PartialEq)]
pub struct Spec {
    /// The file to write. Neither this one nor `temp` may exist yet; what
    /// is not finished is removed.
    pub path: PathBuf,
    /// The first pass's file (8 bytes a frame), removed at the end.
    pub temp: PathBuf,
    /// The chart's end; a clip heard past it goes on to its own.
    pub end_tick: u64,
    pub format: Format,
    /// The integrated loudness to give it (LUFS); none = as it is.
    pub lufs: Option<f64>,
    /// How late the song leaves the renderer (latency compensation): left
    /// out at the front, made up for at the end.
    pub latency: u64,
}

/// Shared with who waits for it.
#[derive(Debug, Default)]
pub struct Watch {
    pub cancel: AtomicBool,
    progress: AtomicU32,
}

impl Watch {
    /// 0 … 1.
    pub fn progress(&self) -> f64 {
        f64::from(self.progress.load(Ordering::Relaxed)) / WHOLE
    }

    fn set(&self, progress: f64) {
        let v = (progress.clamp(0.0, 1.0) * WHOLE) as u32;
        self.progress.store(v, Ordering::Relaxed);
    }

    fn check(&self) -> Result<(), Fault> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(Fault::Cancelled)
        } else {
            Ok(())
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Fault {
    Cancelled,
    /// The song has no length.
    Empty,
    /// More than a WAV file can hold (4 GiB).
    TooLong,
    /// The disk is full.
    Full,
    /// This PC has no encoder for the format at this rate and kbps.
    NoEncoder,
    Other(String),
}

impl Fault {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Empty => "empty",
            Self::TooLong => "tooLong",
            Self::Full => "full",
            Self::NoEncoder => "noEncoder",
            Self::Other(_) => "other",
        }
    }
}

impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => f.write_str("cancelled"),
            Self::Empty => f.write_str("the song has no length"),
            Self::TooLong => f.write_str("longer than a WAV file can hold"),
            Self::Full => f.write_str("the disk is full"),
            Self::NoEncoder => f.write_str("this PC has no encoder for it"),
            Self::Other(why) => f.write_str(why),
        }
    }
}

fn io_fault(path: &Path) -> impl Fn(io::Error) -> Fault + '_ {
    move |e| match e.kind() {
        io::ErrorKind::StorageFull => Fault::Full,
        io::ErrorKind::Unsupported => Fault::NoEncoder,
        _ => Fault::Other(format!("{}: {e}", path.display())),
    }
}

/// What was written.
#[derive(Debug, Clone, PartialEq)]
pub struct Done {
    pub frames: u64,
    pub rate: u32,
    pub format: Format,
    /// The integrated loudness (LUFS), none for silence.
    pub loudness: Option<f64>,
    /// The highest sample and the highest point between samples (linear),
    /// both before rounding.
    pub sample_peak: f32,
    pub true_peak: f32,
    /// Places with samples over 0 dBFS, and the frame of the first.
    pub overs: u64,
    pub first_over: Option<u64>,
    /// The target loudness.
    pub lufs: Option<f64>,
    /// What it did; none = no target, or silence.
    pub aligned: Option<Aligned>,
}

/// One gain for the whole song: up or down to the target loudness, but
/// only as far as the true peak stays under [`CEILING_DB`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Aligned {
    pub gain_db: f64,
    /// The ceiling decided it: the song is quieter than asked for.
    pub capped: bool,
}

impl Aligned {
    fn new(lufs: f64, measured: &Measured) -> Option<Self> {
        let wanted = lufs - measured.loudness?;
        let room = CEILING_DB - crate::loudness::db(f64::from(measured.true_peak));
        Some(Self {
            gain_db: wanted.min(room),
            capped: room < wanted,
        })
    }
}

/// A file made here: removed again unless it is kept.
struct Made<'a> {
    path: &'a Path,
    keep: bool,
}

impl<'a> Made<'a> {
    fn create(path: &'a Path) -> Result<(Self, File), Fault> {
        let file = (OpenOptions::new().write(true).create_new(true))
            .open(path)
            .map_err(io_fault(path))?;
        Ok((Self { path, keep: false }, file))
    }
}

impl Drop for Made<'_> {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(self.path);
        }
    }
}

/// What the first pass found.
struct Length {
    frames: u64,
    /// The ring was cut: its end fades out.
    cut: bool,
}

/// Writes the song `renderer` holds (stereo, at `rate`; everything it plays
/// sent to it, stopped) to `spec.path`.
pub fn render(
    renderer: &mut Renderer,
    rate: u32,
    spec: &Spec,
    watch: &Watch,
) -> Result<Done, Fault> {
    if let Format::Lossy(codec, kbps) = spec.format
        && !media::offers(codec, kbps, rate)
    {
        // Said at once, not after the whole song was played.
        return Err(Fault::NoEncoder);
    }
    // Closed before it is removed, also when it fails (Windows).
    let (temp, file) = Made::create(&spec.temp)?;
    let length = play_into(renderer, rate, spec, watch, file)?;
    let (mut made, out) = Made::create(&spec.path)?;
    let done = convert(rate, spec, &length, watch, out)?;
    made.keep = true;
    drop(temp);
    watch.set(1.0);
    Ok(done)
}

fn seconds(rate: u32, seconds: f64) -> u64 {
    (seconds * f64::from(rate)).round() as u64
}

/// The first pass: the song from its first frame until it has rung out.
fn play_into(
    renderer: &mut Renderer,
    rate: u32,
    spec: &Spec,
    watch: &Watch,
    file: File,
) -> Result<Length, Fault> {
    let failed = io_fault(&spec.temp);
    let mut out = BufWriter::with_capacity(1 << 20, file);
    let mut block = [0.0f32; BLOCK * 2];
    renderer.settle();
    for _ in 0..seconds(rate, SETTLE_SECONDS).div_ceil(BLOCK as u64) {
        watch.check()?;
        renderer.render(&mut block);
    }
    let end = renderer.song_end(spec.end_tick);
    if end == 0 {
        return Err(Fault::Empty);
    }
    fits(end, spec.format)?;
    renderer.play_from_start();
    let quiet = seconds(rate, QUIET_SECONDS);
    let longest = end + seconds(rate, MAX_RING_SECONDS);
    let mut skip = spec.latency;
    // Frames written, and up to the last one that is heard.
    let mut written = 0u64;
    let mut heard = 0u64;
    let mut bytes = Vec::with_capacity(BLOCK * 8);
    loop {
        watch.check()?;
        renderer.render(&mut block);
        let late = skip.min(BLOCK as u64);
        skip -= late;
        bytes.clear();
        for frame in block.as_chunks::<2>().0.iter().skip(late as usize) {
            // A damaged clip may hold a NaN.
            let frame = frame.map(|v| if v.is_finite() { v } else { 0.0 });
            written += 1;
            if frame.iter().any(|v| v.abs() >= QUIET) {
                heard = written;
            }
            for v in frame {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
        }
        out.write_all(&bytes).map_err(&failed)?;
        watch.set(FIRST_PASS * (written as f64 / end as f64).min(1.0));
        let over = heard.max(end);
        if written >= over + quiet || written >= longest {
            out.flush().map_err(&failed)?;
            let cut = written < over + quiet;
            return Ok(Length {
                frames: if cut { longest } else { over },
                cut,
            });
        }
    }
}

fn fits(frames: u64, format: Format) -> Result<(), Fault> {
    let Format::Wav(sample) = format else {
        return Ok(());
    };
    // 37 = what `RIFF` counts besides the data.
    let data = frames.saturating_mul(2 * u64::from(sample.bits() / 8));
    if data > u64::from(u32::MAX - 37) {
        return Err(Fault::TooLong);
    }
    Ok(())
}

/// The file asked for, open.
enum Sink {
    Wav(BufWriter<File>, Sample, Vec<u8>),
    Flac(Box<FlacSampleWriter<BufWriter<File>>>, Sample, Vec<i32>),
    Lossy(media::Encoder, Vec<i16>),
}

/// Each side's own noise, the same every time.
type Noise = [Dither; 2];

fn flac_error(e: flac_codec::Error) -> io::Error {
    match e {
        flac_codec::Error::Io(e) => e,
        other => io::Error::other(other.to_string()),
    }
}

impl Sink {
    fn open(rate: u32, spec: &Spec, frames: u64, file: File) -> io::Result<Self> {
        let buffered = |file| BufWriter::with_capacity(1 << 20, file);
        Ok(match spec.format {
            Format::Wav(sample) => {
                let mut out = buffered(file);
                out.write_all(&match sample {
                    Sample::Pcm16 => wav::header_pcm16(rate, 2, frames),
                    Sample::Pcm24 => wav::header_pcm24(rate, 2, frames),
                    Sample::Float32 => wav::header_f32(rate, 2, frames),
                })?;
                Self::Wav(out, sample, Vec::new())
            }
            Format::Flac(sample) => {
                let out = FlacSampleWriter::new(
                    buffered(file),
                    flac_codec::encode::Options::default(),
                    rate,
                    sample.bits().into(),
                    2,
                    // Of both sides together.
                    Some(frames * 2),
                );
                Self::Flac(Box::new(out.map_err(flac_error)?), sample, Vec::new())
            }
            Format::Lossy(codec, kbps) => {
                // Opened again by Windows.
                drop(file);
                let encoder = media::Encoder::create(&spec.path, codec, kbps, rate)?;
                Self::Lossy(encoder, Vec::new())
            }
        })
    }

    fn write(&mut self, frames: &[[f32; 2]], noise: &mut Noise) -> io::Result<()> {
        let mut each = |put: &mut dyn FnMut(f32, &mut Dither)| {
            for frame in frames {
                for (v, noise) in frame.iter().zip(noise.iter_mut()) {
                    put(*v, noise);
                }
            }
        };
        match self {
            Self::Wav(out, sample, bytes) => {
                bytes.clear();
                match sample {
                    Sample::Pcm16 => each(&mut |v, noise| {
                        bytes.extend_from_slice(&noise.pcm16(v).to_le_bytes());
                    }),
                    Sample::Pcm24 => each(&mut |v, _| {
                        bytes.extend_from_slice(&wav::pcm24(v));
                    }),
                    Sample::Float32 => each(&mut |v, _| {
                        bytes.extend_from_slice(&v.to_le_bytes());
                    }),
                }
                out.write_all(bytes)
            }
            Self::Flac(out, sample, whole) => {
                whole.clear();
                match sample {
                    Sample::Pcm16 => each(&mut |v, noise| whole.push(noise.pcm16(v).into())),
                    _ => each(&mut |v, _| whole.push(wav::int24(v))),
                }
                out.write(whole).map_err(flac_error)
            }
            Self::Lossy(out, whole) => {
                whole.clear();
                each(&mut |v, noise| whole.push(noise.pcm16(v)));
                out.write(whole)
            }
        }
    }

    fn finish(self, path: &Path) -> io::Result<()> {
        match self {
            Self::Wav(mut out, ..) => out.flush()?,
            Self::Flac(out, ..) => out.finalize().map_err(flac_error)?,
            Self::Lossy(out, _) => out.finish()?,
        }
        OpenOptions::new().write(true).open(path)?.sync_all()
    }
}

/// The second pass: `spec.temp`'s first frames as the file asked for.
fn convert(
    rate: u32,
    spec: &Spec,
    length: &Length,
    watch: &Watch,
    file: File,
) -> Result<Done, Fault> {
    let frames = length.frames;
    fits(frames, spec.format)?;
    let write = io_fault(&spec.path);
    let mut out = Sink::open(rate, spec, frames, file).map_err(&write)?;
    let mut noise = [Dither(0x9E37_79B9_7F4A_7C15), Dither(0xD1B5_4A32_D192_ED03)];
    let mut from = FIRST_PASS;
    let mut aligned = None;
    if let Some(lufs) = spec.lufs {
        let steps = (from, MEASURED);
        let measured = read_through(rate, spec, length, watch, steps, 1.0, &mut |_| Ok(()))?;
        aligned = Aligned::new(lufs, &measured);
        from = MEASURED;
    }
    let gain = aligned.map_or(1.0, |a| 10f64.powf(a.gain_db / 20.0) as f32);
    let measured = read_through(rate, spec, length, watch, (from, 1.0), gain, &mut |block| {
        out.write(block, &mut noise).map_err(&write)
    })?;
    out.finish(&spec.path).map_err(&write)?;
    Ok(Done {
        frames,
        rate,
        format: spec.format,
        loudness: measured.loudness,
        sample_peak: measured.sample_peak,
        true_peak: measured.true_peak,
        overs: measured.overs,
        first_over: measured.first_over,
        lufs: spec.lufs,
        aligned,
    })
}

/// The song's levels, as in [`Done`].
struct Measured {
    loudness: Option<f64>,
    sample_peak: f32,
    true_peak: f32,
    overs: u64,
    first_over: Option<u64>,
}

/// What takes the song block by block.
type Each<'a> = dyn FnMut(&[[f32; 2]]) -> Result<(), Fault> + 'a;

/// Reads `spec.temp`'s song at `gain`, its end faded when it was cut, and
/// measures it; `each` gets every block. `steps` = the progress before and
/// after.
fn read_through(
    rate: u32,
    spec: &Spec,
    length: &Length,
    watch: &Watch,
    steps: (f64, f64),
    gain: f32,
    each: &mut Each<'_>,
) -> Result<Measured, Fault> {
    let frames = length.frames;
    let read = io_fault(&spec.temp);
    let mut input = BufReader::with_capacity(1 << 20, File::open(&spec.temp).map_err(&read)?);
    let fade = if length.cut {
        seconds(rate, FADE_SECONDS)
    } else {
        0
    };
    let mut cells = Cells::default();
    let mut feed = cells.feed(0.0, f64::from(rate), 1.0);
    let mut points = TruePeak::new();
    let mut sample_peak = 0.0f32;
    let mut true_peak = 0.0f32;
    let apart = seconds(rate, OVER_APART_SECONDS);
    let mut overs = 0u64;
    let mut first_over = None;
    let mut last_over: Option<u64> = None;
    let mut block = Vec::with_capacity(BLOCK);
    let mut at = 0u64;
    while at < frames {
        watch.check()?;
        let n = (frames - at).min(BLOCK as u64);
        block.clear();
        for i in at..at + n {
            let mut raw = [[0u8; 4]; 2];
            input.read_exact(raw.as_flattened_mut()).map_err(&read)?;
            let left = frames - i;
            let gain = if left < fade {
                gain * (left as f32 / fade as f32)
            } else {
                gain
            };
            let frame = raw.map(|b| f32::from_le_bytes(b) * gain);
            feed.push(frame[0], frame[1]);
            true_peak = true_peak.max(points.push(frame[0], frame[1]));
            if frame.iter().any(|v| v.abs() > 1.0) {
                if last_over.is_none_or(|last| i - last > apart) {
                    overs += 1;
                }
                first_over.get_or_insert(i);
                last_over = Some(i);
            }
            sample_peak = frame.iter().fold(sample_peak, |p, v| p.max(v.abs()));
            block.push(frame);
        }
        each(&block)?;
        at += n;
        watch.set(steps.0 + (steps.1 - steps.0) * at as f64 / frames as f64);
    }
    Ok(Measured {
        loudness: cells.integrated(),
        sample_peak,
        // The points between samples also pass through the samples, within
        // the filter's error.
        true_peak: true_peak.max(sample_peak),
        overs,
        first_over,
    })
}

/// Triangular noise of ±1 step (xorshift64*), so what is rounded away
/// becomes an even hiss instead of distortion.
struct Dither(u64);

impl Dither {
    /// Even over −0.5 … 0.5.
    fn next(&mut self) -> f64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        let v = self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 32;
        v as f64 / 4_294_967_296.0 - 0.5
    }

    fn pcm16(&mut self, v: f32) -> i16 {
        let v = f64::from(v) * 32_768.0 + self.next() + self.next();
        v.round().clamp(-32_768.0, 32_767.0) as i16
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::{Value, json};

    use super::*;
    use crate::mix::{Effect, Shared, channel};
    use crate::server::{DeviceInfo, Loaded, Reply, Server};

    const RATE: u32 = 48_000;
    /// A bar at 120 bpm: 2 s.
    const BAR: u64 = 3_840;

    /// A folder of its own, removed at the end.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("ice-export-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn left(&self) -> Vec<String> {
            let mut names: Vec<String> = (std::fs::read_dir(&self.0).unwrap())
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct Engine {
        server: Server,
        renderer: Renderer,
        watch: Arc<Watch>,
        folder: Folder,
    }

    type Make = fn() -> (Box<dyn Effect>, u32);

    impl Engine {
        fn new(name: &str) -> Self {
            let (tx, rx) = channel(1_024);
            let shared = Arc::new(Shared::default());
            let watch = Arc::new(Watch::default());
            let info = DeviceInfo {
                sample_rate: RATE,
                channels: 2,
                ..DeviceInfo::default()
            };
            let mut engine = Self {
                renderer: Renderer::new(RATE, 2, rx, shared.clone()).to_file(),
                server: Server::new(Some(tx), shared, info).offline(watch.clone()),
                watch,
                folder: Folder::new(name),
            };
            engine.call("project.set", json!({ "id": "s" }));
            engine
        }

        fn reply(&mut self, method: &str, params: Value) -> Reply {
            let line = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
            let reply = self.server.handle(&line.to_string());
            self.renderer.take_commands();
            reply
        }

        fn call(&mut self, method: &str, params: Value) -> Value {
            match self.reply(method, params) {
                Reply::Answer(v) => v,
                other => panic!("{other:?}"),
            }
        }

        /// A clip of these stereo frames on track `t`.
        fn clip(&mut self, id: &str, frames: &[[f32; 2]], more: Value) {
            let path = self.folder.0.join(format!("{id}.clip"));
            let mut file = File::create(&path).unwrap();
            wav::write_f32(&mut file, RATE, 2, frames.as_flattened()).unwrap();
            let mut params = json!({ "project": "s", "id": id, "path": path, "in": 0,
                "len": frames.len(), "tick": 0, "track": "t" });
            for (k, v) in more.as_object().unwrap() {
                params[k] = v.clone();
            }
            let Reply::Load(load) = self.reply("clip.set", params) else {
                panic!("a load")
            };
            let audio = load.run(u64::MAX);
            let answer = self.server.loaded(load, Some(audio)).unwrap();
            assert!(answer.get("error").is_none(), "{answer}");
            self.renderer.take_commands();
            std::fs::remove_file(path).unwrap();
        }

        fn insert(&mut self, kind: &str, id: Value, make: Make) {
            let params = json!({ "project": "s", "kind": kind, "id": id,
                "inserts": [{ "id": "fx", "path": "fx.clap" }] });
            assert!(matches!(
                self.reply("insert.set", params),
                Reply::Insert { .. }
            ));
            for job in self.server.take_jobs() {
                let loaded = (job.loads.iter())
                    .map(|l| {
                        let (effect, latency) = make();
                        let loaded = Loaded {
                            effect,
                            state_error: None,
                            latency,
                        };
                        (l.serial, Ok(loaded))
                    })
                    .collect();
                self.server.chain_ready(job, loaded);
            }
            self.renderer.take_commands();
        }

        fn spec(&mut self, name: &str, end_tick: u64, bits: u32) -> Spec {
            let path = self.folder.0.join(name);
            let temp = self.folder.0.join(format!("{name}.tmp"));
            let params = json!({ "path": path, "temp": temp, "endTick": end_tick,
                "format": "wav", "bits": bits });
            match self.reply("render.start", params) {
                Reply::Render(_, spec) => spec,
                other => panic!("{other:?}"),
            }
        }

        /// The answer's result, and the frames written.
        fn render(&mut self, end_tick: u64, bits: u32) -> (Value, Vec<[f32; 2]>) {
            let spec = self.spec("out.wav", end_tick, bits);
            let done = render(&mut self.renderer, RATE, &spec, &self.watch);
            assert_eq!(self.watch.progress(), 1.0);
            let answer = self.server.render_done(&json!(1), done);
            assert!(answer.get("error").is_none(), "{answer}");
            assert_eq!(self.folder.left(), ["out.wav"], "nothing else is left");
            let (mut file, info) = wav::open(&spec.path).unwrap();
            assert_eq!(u32::from(info.bits), bits);
            assert_eq!((info.sample_rate, info.channels), (RATE, 2));
            assert_eq!(answer["result"]["frames"], info.frames);
            let samples = wav::read_frames(&mut file, &info, 0, info.frames).unwrap();
            (
                answer["result"].clone(),
                samples.as_chunks::<2>().0.to_vec(),
            )
        }
    }

    /// A tone, another on each side, on 24-bit steps.
    fn tone(frames: usize, level: f32) -> Vec<[f32; 2]> {
        (0..frames)
            .map(|i| {
                [440.0, 660.0].map(|hz| {
                    let t = i as f32 / RATE as f32;
                    let v = level * (std::f32::consts::TAU * hz * t).cos();
                    (v * 8_388_608.0).round() / 8_388_608.0
                })
            })
            .collect()
    }

    #[test]
    fn a_clip_alone_comes_out_as_it_went_in() {
        for bits in [24, 32] {
            let mut e = Engine::new(&format!("same-{bits}"));
            let sound = tone(5_000, 0.5);
            e.clip("c", &sound, json!({}));
            // A bar of 96 000 frames: silence after the clip.
            let (answer, out) = e.render(BAR, bits);
            assert_eq!(out.len(), 96_000);
            assert_eq!(out[..5_000], sound[..]);
            assert!(out[5_000..].iter().flatten().all(|&v| v == 0.0));
            assert_eq!(answer["over"], false);
            assert_eq!(
                (&answer["overs"], &answer["firstOver"]),
                (&json!(0), &Value::Null)
            );
            assert_eq!(answer["samplePeak"], -6.02);
            assert_eq!(answer["latencyCapped"], false);
        }
    }

    #[test]
    fn sixteen_bits_are_dithered_the_same_way_every_time() {
        let run = || {
            let mut e = Engine::new("dither");
            // Under half a step: without dither, silence.
            e.clip("c", &vec![[0.3 / 32_768.0; 2]; 48_000], json!({}));
            e.render(BAR / 2, 16).1
        };
        let out = run();
        let mean = |side: usize| {
            out.iter().map(|f| f64::from(f[side])).sum::<f64>() / out.len() as f64 * 32_768.0
        };
        assert!((mean(0) - 0.3).abs() < 0.02, "{}", mean(0));
        assert!((mean(1) - 0.3).abs() < 0.02, "{}", mean(1));
        assert!(out.iter().any(|f| f[0] != f[1]), "each side its own");
        assert!(out == run(), "the same song, the same file");
    }

    #[test]
    fn the_song_ends_with_its_last_heard_clip() {
        let mut e = Engine::new("end");
        e.clip("c", &tone(96_000, 0.5), json!({ "tick": BAR }));
        e.clip(
            "m",
            &tone(200_000, 0.5),
            json!({ "tick": BAR, "mute": true }),
        );
        // On a track that is muted, from the first frame on.
        e.clip("q", &tone(300_000, 0.9), json!({ "track": "quiet" }));
        e.call(
            "channel.set",
            json!({ "project": "s", "kind": "track", "id": "quiet", "mute": true }),
        );
        let (_, out) = e.render(BAR, 32);
        assert_eq!(out.len(), 96_000 * 2);
        assert!(out[..96_000].iter().flatten().all(|&v| v == 0.0));
        assert_eq!(out[96_000], [0.5, 0.5]);
    }

    /// Comes out `LATE` frames later, and says so.
    struct Late(std::collections::VecDeque<[f32; 2]>);
    const LATE: usize = 700;

    impl Effect for Late {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            for i in 0..input[0].len() {
                self.0.push_back([input[0][i], input[1][i]]);
                let [l, r] = self.0.pop_front().unwrap();
                output[0][i] = l;
                output[1][i] = r;
            }
        }
    }

    #[test]
    fn what_the_plugins_are_late_is_left_out() {
        let mut e = Engine::new("late");
        let sound = tone(96_000, 0.25);
        e.clip("c", &sound, json!({}));
        e.clip("d", &sound, json!({ "track": "plain" }));
        e.insert("track", json!("t"), || {
            (Box::new(Late(vec![[0.0; 2]; LATE].into())), LATE as u32)
        });
        let (_, out) = e.render(BAR, 32);
        assert_eq!(out.len(), 96_000, "to the last frame");
        for (i, (o, s)) in out.iter().zip(&sound).enumerate() {
            assert_eq!(*o, s.map(|v| 2.0 * v), "both tracks in time at {i}");
        }
    }

    /// Adds a ring that halves every 0.1 s, once something sounded.
    struct Ring(f32);

    impl Effect for Ring {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            let [l, r] = output;
            for i in 0..input[0].len() {
                self.0 = (self.0 * 0.5f32.powf(1.0 / 4_800.0)).max(input[0][i].abs());
                l[i] = self.0;
                r[i] = self.0;
            }
        }
    }

    #[test]
    fn the_ring_is_kept_until_it_is_silent() {
        let mut e = Engine::new("ring");
        e.clip("c", &vec![[1.0; 2]; 96_000], json!({}));
        e.insert("master", Value::Null, || (Box::new(Ring(0.0)), 0));
        let (_, out) = e.render(BAR, 32);
        // −90 dB is 14.95 halvings: about 1.5 s.
        let ring = (out.len() - 96_000) as f64 / f64::from(RATE);
        assert!((ring - 1.495).abs() < 0.01, "{ring}");
        assert!(out.last().unwrap()[0] >= QUIET);
    }

    /// Never silent.
    struct Hum;

    impl Effect for Hum {
        fn process(&mut self, _: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            for o in output {
                o.fill(0.1);
            }
        }
    }

    #[test]
    fn a_ring_without_end_fades_out() {
        let mut e = Engine::new("hum");
        e.insert("master", Value::Null, || (Box::new(Hum), 0));
        let (_, out) = e.render(BAR, 32);
        assert_eq!(out.len(), 96_000 + 480_000);
        let fade = out.len() - 24_000;
        assert_eq!(out[fade], [0.1; 2]);
        assert!((out[fade + 12_000][0] - 0.05).abs() < 1e-5);
        assert!(out.last().unwrap()[0] < 1e-5);
    }

    #[test]
    fn overs_far_apart_are_places_of_their_own() {
        let mut e = Engine::new("places");
        let mut sound = tone(48_000, 0.5);
        for at in [1_000, 1_001, 3_000, 20_000] {
            sound[at][1] = -1.2;
        }
        e.clip("c", &sound, json!({}));
        let (answer, _) = e.render(BAR / 2, 24);
        assert_eq!(
            (&answer["overs"], &answer["firstOver"]),
            (&json!(2), &json!(1_000))
        );
    }

    #[test]
    fn an_over_is_kept_in_floats_and_said() {
        for (bits, top) in [(32, 1.5), (24, 1.0)] {
            let mut e = Engine::new(&format!("over-{bits}"));
            e.clip("c", &tone(48_000, 1.5), json!({}));
            let (answer, out) = e.render(BAR / 2, bits);
            let peak = out.iter().flatten().fold(0.0f32, |p, v| p.max(v.abs()));
            assert!((peak - top).abs() < 1e-3, "{peak}");
            assert_eq!(answer["over"], true);
            assert_eq!(answer["samplePeak"], 3.52, "before it is cut off");
            // A tone goes over again and again: one place.
            assert_eq!(
                (&answer["overs"], &answer["firstOver"]),
                (&json!(1), &json!(0))
            );
            assert!(answer["truePeak"].as_f64().unwrap() >= 3.52);
            // Two sines of peak 1.5: 1.5² = 3.5 dB, less the K-weighting.
            let loudness = answer["loudness"].as_f64().unwrap();
            assert!((2.0..4.5).contains(&loudness), "{loudness}");
        }
    }

    /// Written as `format` under a name a URL would read another way, and
    /// read again: the engine's answer, what the importer says, the samples.
    #[cfg(feature = "import")]
    fn again(name: &str, format: Format, sound: &[[f32; 2]]) -> (Value, Value, Vec<[f32; 2]>) {
        let mut e = Engine::new(name);
        e.clip("c", sound, json!({}));
        let mut spec = e.spec("夜 #1 %20.wav.part", BAR / 2, 24);
        spec.format = format;
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        let answer = e.server.render_done(&json!(1), done);
        assert!(answer.get("error").is_none(), "{answer}");
        assert_eq!(e.folder.left(), ["夜 #1 %20.wav.part"]);
        let back = e.folder.0.join("back.wav");
        let read = crate::import::import(&spec.path, &back, &mut |_| true).unwrap();
        let (mut file, info) = wav::open(&back).unwrap();
        let samples = wav::read_frames(&mut file, &info, 0, info.frames).unwrap();
        (
            answer["result"].clone(),
            read.to_json(),
            samples.as_chunks::<2>().0.to_vec(),
        )
    }

    #[cfg(feature = "import")]
    #[test]
    fn a_flac_holds_what_a_wav_would() {
        let sound = tone(48_000, 0.5);
        let (answer, _, out) = again("flac24", Format::Flac(Sample::Pcm24), &sound);
        assert!(out == sound, "to the last bit");
        assert_eq!(
            (&answer["format"], &answer["bits"], &answer["kbps"]),
            (&json!("flac"), &json!(24), &Value::Null)
        );
        // Dithered the same way as a WAV.
        let (_, _, out) = again("flac16", Format::Flac(Sample::Pcm16), &sound);
        let mut e = Engine::new("wav16");
        e.clip("c", &sound, json!({}));
        assert!(e.render(BAR / 2, 16).1 == out);
    }

    #[cfg(all(windows, feature = "media", feature = "import"))]
    #[test]
    fn windows_writes_mp3_and_aac() {
        // A burst half a second in, and the song ends with another.
        let mut sound = vec![[0.0; 2]; 48_000];
        for from in [24_000, 47_520] {
            for (i, frame) in sound[from..][..480].iter_mut().enumerate() {
                let turns = 1_000.0 * i as f32 / 48_000.0;
                *frame = [0.5 * (std::f32::consts::TAU * turns).sin(); 2];
            }
        }
        // An MP3 begins with what its encoder and decoder add.
        for (codec, late) in [(Codec::Aac, 0), (Codec::Mp3, 1_201)] {
            for kbps in [128, 192, 256, 320] {
                let format = Format::Lossy(codec, kbps);
                let (answer, _, out) = again(&format!("{codec:?}-{kbps}"), format, &sound);
                assert_eq!(answer["format"], format.name());
                assert_eq!(
                    (&answer["bits"], &answer["kbps"]),
                    (&Value::Null, &json!(kbps))
                );
                assert_eq!(answer["frames"], 48_000);
                let loud = |f: &[f32; 2]| f[0].abs() > 0.2;
                let first = out.iter().position(loud).unwrap();
                let last = out.iter().rposition(loud).unwrap();
                let what = format!("{codec:?} {kbps}: {first} {last} {}", out.len());
                assert!(first.abs_diff(24_000 + late) < 50, "{what}");
                assert!(last.abs_diff(47_990 + late) < 50, "{what}");
                assert!((48_000..58_000).contains(&out.len()), "{what}");
            }
        }
    }

    #[test]
    fn a_format_nobody_can_write_is_said_at_once() {
        let mut e = Engine::new("none");
        let mut spec = e.spec("out.mp3", BAR, 24);
        spec.format = Format::Lossy(Codec::Mp3, 77);
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        assert_eq!(done, Err(Fault::NoEncoder));
        assert_eq!(e.folder.left(), [""; 0]);
        let answer = e.server.render_done(&json!(1), done);
        assert_eq!(answer["error"]["data"]["reason"], "noEncoder");
    }

    #[cfg(all(windows, feature = "media"))]
    #[test]
    fn a_lossy_file_given_up_is_removed() {
        let mut e = Engine::new("lossy-cancel");
        let spec = Spec {
            format: Format::Lossy(Codec::Aac, 192),
            ..e.spec("out.m4a", BAR, 24)
        };
        let (made, file) = Made::create(&spec.path).unwrap();
        let mut sink = Sink::open(RATE, &spec, 48_000, file).unwrap();
        let mut noise = [Dither(1), Dither(2)];
        sink.write(&[[0.5; 2]; 4_800], &mut noise).unwrap();
        drop(sink);
        drop(made);
        assert_eq!(e.folder.left(), [""; 0]);
    }

    /// The answer for these sounds one after another at a target loudness,
    /// as 32-bit floats, and the frames written.
    fn aligned(name: &str, sound: &[[f32; 2]], lufs: f64) -> (Value, Vec<[f32; 2]>) {
        let mut e = Engine::new(name);
        e.clip("c", sound, json!({}));
        let mut spec = e.spec("out.wav", BAR, 32);
        spec.lufs = Some(lufs);
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        let answer = e.server.render_done(&json!(1), done);
        let (mut file, info) = wav::open(&spec.path).unwrap();
        let samples = wav::read_frames(&mut file, &info, 0, info.frames).unwrap();
        (
            answer["result"].clone(),
            samples.as_chunks::<2>().0.to_vec(),
        )
    }

    #[test]
    fn a_target_loudness_is_met_up_and_down() {
        let sound = tone(96_000, 0.1);
        for (name, lufs) in [("up", -14.0), ("down", -30.0)] {
            let (answer, out) = aligned(name, &sound, lufs);
            assert_eq!(answer["loudness"], lufs, "{answer}");
            assert_eq!(answer["lufs"], lufs);
            assert_eq!(answer["capped"], false);
            let gain = 10f64.powf(answer["gain"].as_f64().unwrap() / 20.0);
            assert!((f64::from(out[0][0]) / 0.1 - gain).abs() < 0.01 * gain);
        }
    }

    #[test]
    fn a_target_loudness_stops_at_the_ceiling() {
        // Quiet, with one loud click a second in.
        let mut sound = tone(96_000, 0.05);
        for (i, frame) in sound[48_000..48_100].iter_mut().enumerate() {
            *frame = [0.7 * (i as f32 * 0.2).sin(); 2];
        }
        let (answer, _) = aligned("ceiling", &sound, -14.0);
        assert_eq!(answer["capped"], true);
        assert_eq!(answer["truePeak"], -1.0, "{answer}");
        assert_eq!(answer["overs"], 0);
        assert!(answer["gain"].as_f64().unwrap() > 0.0);
        assert!(answer["loudness"].as_f64().unwrap() < -14.5);
        // What is over already comes down, though it is quieter than asked.
        for frame in &mut sound {
            *frame = frame.map(|v| v * 2.0);
        }
        let (answer, _) = aligned("over", &sound, -5.0);
        assert_eq!(
            (&answer["truePeak"], &answer["capped"]),
            (&json!(-1.0), &json!(true))
        );
        assert!(answer["gain"].as_f64().unwrap() < 0.0);
    }

    #[test]
    fn silence_and_a_song_as_it_is_get_no_gain() {
        let (answer, out) = aligned("silent", &vec![[0.0; 2]; 1_000], -14.0);
        assert_eq!(
            (&answer["gain"], &answer["lufs"], &answer["loudness"]),
            (&Value::Null, &json!(-14.0), &Value::Null)
        );
        assert!(out.iter().flatten().all(|&v| v == 0.0));
        let mut e = Engine::new("as-is");
        e.clip("c", &tone(1_000, 0.5), json!({}));
        let (answer, _) = e.render(BAR, 32);
        assert_eq!(
            (&answer["gain"], &answer["lufs"], &answer["capped"]),
            (&Value::Null, &Value::Null, &json!(false))
        );
    }

    #[test]
    fn what_is_not_finished_is_removed() {
        let mut e = Engine::new("cancel");
        e.clip("c", &tone(1_000, 0.5), json!({}));
        let spec = e.spec("out.wav", BAR, 24);
        assert_eq!(
            e.call("project.set", json!({ "id": "s" }))["error"]["code"],
            -32005
        );
        assert!(e.call("render.cancel", json!({})).get("error").is_none());
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        assert_eq!(done, Err(Fault::Cancelled));
        assert_eq!(e.folder.left(), [""; 0]);
        let answer = e.server.render_done(&json!(1), done);
        assert_eq!(answer["error"]["code"], -32008);
        assert_eq!(answer["error"]["data"]["reason"], "cancelled");
        // One file per engine.
        let again = json!({ "path": "a", "temp": "b", "endTick": 1,
            "format": "wav", "bits": 24 });
        assert_eq!(e.call("render.start", again)["error"]["code"], -32005);
    }

    #[test]
    fn a_file_that_is_there_stays() {
        let mut e = Engine::new("there");
        let spec = e.spec("out.wav", BAR, 24);
        std::fs::write(&spec.path, "mine").unwrap();
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        assert!(matches!(done, Err(Fault::Other(_))), "{done:?}");
        assert_eq!(e.folder.left(), ["out.wav"]);
        assert_eq!(std::fs::read(&spec.path).unwrap(), b"mine");
    }

    #[test]
    fn nothing_and_too_much_are_faults() {
        let mut e = Engine::new("length");
        let spec = e.spec("out.wav", 0, 24);
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        assert_eq!(done, Err(Fault::Empty));
        // 5 hours: more than 4 GiB.
        let spec = Spec {
            end_tick: BAR * 9_000,
            ..spec
        };
        let done = render(&mut e.renderer, RATE, &spec, &e.watch);
        assert_eq!(done, Err(Fault::TooLong));
        assert_eq!(e.folder.left(), [""; 0]);
    }

    #[test]
    fn only_an_engine_for_it_writes_and_it_does_nothing_else() {
        let mut e = Engine::new("only");
        assert_eq!(e.call("audio.open", json!({}))["error"]["code"], -32601);
        for bad in [
            json!({ "format": "wav", "bits": 8 }),
            json!({ "format": "flac", "bits": 32 }),
            json!({ "format": "mp3", "bits": 16 }),
            json!({ "format": "aac", "kbps": 999 }),
            json!({ "bits": 24 }),
            json!({ "format": "wav", "bits": 24, "lufs": 3 }),
            json!({ "format": "wav", "bits": 24, "lufs": "loud" }),
        ] {
            let mut params = json!({ "path": "a", "temp": "b", "endTick": 1 });
            for (k, v) in bad.as_object().unwrap() {
                params[k] = v.clone();
            }
            assert_eq!(e.call("render.start", params)["error"]["code"], -32602);
        }

        let mut playing = Server::new(None, Arc::default(), DeviceInfo::default());
        let line = r#"{"jsonrpc":"2.0","id":1,"method":"render.start","params":{}}"#;
        let Reply::Answer(v) = playing.handle(line) else {
            panic!("an answer")
        };
        assert_eq!(v["error"]["code"], -32601);
    }
}
