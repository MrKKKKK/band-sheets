//! Reading an audio file for a clip (D12, docs/import-design.md §2):
//! `ice-engine --import <file> <wav>`, a process of its own per file, so a
//! broken file never takes the app or the running engine down.
//!
//! WAV, AIFF, FLAC, MP3, Ogg Vorbis and M4A (AAC-LC), told apart by what is
//! in them, become a 24-bit WAV at the file's own rate: what the recorder
//! writes, what `blobs/` holds. More than two channels: the first two. A
//! file over 0 dB is written lower, and the clip's gain brings it back.
//!
//! A damaged file is read as far as it goes, and what is wrong with it is
//! told ([`Damage`]); placing it is the person's to decide.

use std::fs::File;
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use symphonia::core::codecs::audio::well_known::{CODEC_ID_AAC, CODEC_ID_FLAC, CODEC_ID_MP3};
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, Track, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::packet::Packet;

use crate::clip::MAX_CLIP_BYTES;
use crate::wav;

/// A clip's gain at most (`{x_clip:}`'s `gain`, dB).
const MAX_GAIN: f64 = 24.0;
/// Frames that may be missing at the end, or between two packets, before it
/// counts as damage: an encoder's last blocks.
const SLACK: u64 = 4_608;
/// How much of an M4A's index is read for its trim.
const MAX_MOOV: u64 = 64 << 20;
/// The most bytes between two MP3 packets looked through (a tag's pictures).
const MAX_JUNK: usize = 64 << 20;

/// Why nothing was read: `reason` is for the app, `message` for the log.
#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    /// `cannotOpen`, `empty`, `unsupported`, `damaged`, `tooLong`,
    /// `noSpace`, `cannotWrite` or `stopped`.
    pub reason: &'static str,
    pub message: String,
}

fn fail(reason: &'static str, message: impl ToString) -> Failure {
    Failure {
        reason,
        message: message.to_string(),
    }
}

/// What is wrong with a file, each the first place, in frames.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Damage {
    /// Sound is missing here, so all that follows comes too early.
    pub shifted: Option<u64>,
    /// Silence here instead of what could not be read; the rest is in place.
    pub hole: Option<u64>,
    /// The file ends here, before its end.
    pub cut: Option<u64>,
}

/// A file read into a WAV.
#[derive(Debug, Clone, PartialEq)]
pub struct Imported {
    pub rate: u32,
    /// 1 or 2.
    pub channels: usize,
    pub frames: u64,
    /// dB the clip needs to sound as the file did (0 = written as it was).
    pub gain: f64,
    /// Over [`MAX_GAIN`]: quieter than the file all the same.
    pub quieter: bool,
    pub source_channels: usize,
    /// An MP3 that does not say how much silence its encoder put before the
    /// sound (about 25 ms).
    pub delay_unknown: bool,
    pub damage: Damage,
}

impl Imported {
    pub fn to_json(&self) -> Value {
        let mut damage = serde_json::Map::new();
        for (name, at) in [
            ("shiftedAt", self.damage.shifted),
            ("holeAt", self.damage.hole),
            ("cutAt", self.damage.cut),
        ] {
            if let Some(at) = at {
                damage.insert(name.into(), json!(at as f64 / f64::from(self.rate)));
            }
        }
        json!({
            "rate": self.rate,
            "channels": self.channels,
            "frames": self.frames,
            "gain": self.gain,
            "quieter": self.quieter,
            "sourceChannels": self.source_channels,
            "delayUnknown": self.delay_unknown,
            "damage": if damage.is_empty() { Value::Null } else { damage.into() },
        })
    }
}

/// Reads `input` into a new WAV at `output`, which is removed again when it
/// fails. `progress` hears 0…1 and answers whether to go on.
pub fn import(
    input: &Path,
    output: &Path,
    progress: &mut dyn FnMut(f64) -> bool,
) -> Result<Imported, Failure> {
    let file = File::options()
        .write(true)
        .create_new(true)
        .open(output)
        .map_err(|e| written(&e))?;
    let done = read_into(input, file, progress);
    if done.is_err() {
        let _ = std::fs::remove_file(output);
    }
    done
}

fn read_into(
    input: &Path,
    mut file: File,
    progress: &mut dyn FnMut(f64) -> bool,
) -> Result<Imported, Failure> {
    let mut sink = Sink::new(&mut file, 1.0)?;
    let mut read = decode(input, &mut sink, &mut |p| progress(p * 0.6))?;
    let (peak, mut frames) = sink.finish(&read)?;
    let (mut gain, mut quieter) = (0.0, false);
    if peak > 1.0 {
        // Up to the next 0.1 dB, which is what the clip's line says.
        let over = (200.0 * f64::from(peak).log10()).ceil() / 10.0;
        quieter = over > MAX_GAIN;
        gain = over.min(MAX_GAIN);
        let scale = 10f64.powf(-over / 20.0) as f32;
        let mut sink = Sink::new(&mut file, scale)?;
        read = decode(input, &mut sink, &mut |p| progress(0.6 + p * 0.4))?;
        frames = sink.finish(&read)?.1;
    }
    if frames == 0 {
        return Err(if read.damage == Damage::default() {
            fail("empty", "no sound in it")
        } else {
            fail("damaged", "nothing could be read")
        });
    }
    Ok(Imported {
        rate: read.rate,
        channels: read.source_channels.min(2),
        frames,
        gain,
        quieter,
        source_channels: read.source_channels,
        delay_unknown: read.delay_unknown,
        damage: read.damage,
    })
}

fn written(e: &io::Error) -> Failure {
    fail(
        if e.kind() == io::ErrorKind::StorageFull {
            "noSpace"
        } else {
            "cannotWrite"
        },
        e,
    )
}

// --- the WAV -------------------------------------------------------------

/// What follows the sound.
#[derive(Debug, Clone, Copy, PartialEq)]
enum End {
    /// So many frames at the end are the encoder's.
    Padding(u64),
    /// So many frames after the start are the sound.
    Valid(u64),
}

/// What a decode found out.
#[derive(Debug)]
struct Decoded {
    rate: u32,
    source_channels: usize,
    delay_unknown: bool,
    end: Option<End>,
    damage: Damage,
}

struct Sink<'a> {
    out: BufWriter<&'a mut File>,
    scale: f32,
    /// Written channels (1 or 2), known with the first frame.
    channels: usize,
    /// Frames to leave out at the start.
    skip: u64,
    /// Frames that came, also those left out.
    total: u64,
    peak: f32,
}

impl<'a> Sink<'a> {
    fn new(file: &'a mut File, scale: f32) -> Result<Self, Failure> {
        file.set_len(0).map_err(|e| written(&e))?;
        file.rewind().map_err(|e| written(&e))?;
        let mut out = BufWriter::with_capacity(1 << 18, file);
        out.write_all(&[0; wav::HEADER]).map_err(|e| written(&e))?;
        Ok(Self {
            out,
            scale,
            channels: 0,
            skip: 0,
            total: 0,
            peak: 0.0,
        })
    }

    fn put(&mut self, samples: impl Iterator<Item = f32>) -> Result<(), Failure> {
        for v in samples {
            let v = if v.is_finite() { v } else { 0.0 };
            self.peak = self.peak.max(v.abs());
            self.out
                .write_all(&wav::pcm24(v * self.scale))
                .map_err(|e| written(&e))?;
        }
        Ok(())
    }

    /// Whole frames of `from` channels.
    fn write(&mut self, samples: &[f32], from: usize) -> Result<(), Failure> {
        let frames = (samples.len() / from) as u64;
        let skipped = self.skip.saturating_sub(self.total).min(frames);
        self.room(frames)?;
        self.total += frames;
        let samples = &samples[skipped as usize * from..];
        let channels = self.channels;
        // A stream that goes on with one channel sounds on both sides.
        self.put(
            samples
                .chunks_exact(from)
                .flat_map(|f| (0..channels).map(|c| f[c.min(from - 1)])),
        )
    }

    fn silence(&mut self, frames: u64) -> Result<(), Failure> {
        let skipped = self.skip.saturating_sub(self.total).min(frames);
        self.room(frames)?;
        self.total += frames;
        let samples = (frames - skipped) * self.channels as u64;
        self.put((0..samples).map(|_| 0.0))
    }

    /// Longer than a clip may ever be.
    fn room(&self, frames: u64) -> Result<(), Failure> {
        let bytes = (self.total.saturating_add(frames)).saturating_mul(self.channels as u64 * 4);
        if bytes > MAX_CLIP_BYTES {
            return Err(fail("tooLong", "too long to keep in memory"));
        }
        Ok(())
    }

    /// Cuts the end off and writes the header: the peak and the frames.
    fn finish(self, read: &Decoded) -> Result<(f32, u64), Failure> {
        let came = self.total.saturating_sub(self.skip);
        let frames = match read.end {
            // The end the encoder padded is gone.
            _ if read.damage.cut.is_some() => came,
            Some(End::Padding(n)) => came.saturating_sub(n),
            Some(End::Valid(n)) => came.min(n),
            None => came,
        };
        let channels = self.channels.max(1);
        let bytes = frames * (channels * wav::PCM24) as u64;
        let file = self.out.into_inner().map_err(|e| written(e.error()))?;
        // An odd length is followed by a zero byte.
        let len = wav::HEADER as u64 + bytes;
        file.set_len(len)
            .and_then(|()| file.set_len(len + bytes % 2))
            .and_then(|()| file.rewind())
            .and_then(|()| file.write_all(&wav::header_pcm24(read.rate, channels as u16, frames)))
            .and_then(|()| file.flush())
            .map_err(|e| written(&e))?;
        Ok((self.peak, frames))
    }
}

// --- the file ------------------------------------------------------------

/// The file, and how far it was read.
struct Source {
    file: File,
    len: u64,
    at: Arc<AtomicU64>,
}

impl Read for Source {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        self.at.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

impl Seek for Source {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let at = self.file.seek(to)?;
        self.at.store(at, Ordering::Relaxed);
        Ok(at)
    }
}

impl MediaSource for Source {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        Some(self.len)
    }
}

/// Why the file did not open as audio: broken when it begins as one of the
/// formats read here, else not audio we read.
fn refused(input: &Path, e: &Error) -> Failure {
    let mut head = Vec::new();
    if let Ok(file) = File::open(input) {
        let _ = file.take(12).read_to_end(&mut head);
    }
    let is = |at: usize, magic: &[u8]| head.get(at..).is_some_and(|h| h.starts_with(magic));
    let mp4 = is(4, b"ftyp");
    let ours = (is(0, b"RIFF") && is(8, b"WAVE"))
        || (is(0, b"FORM") && (is(8, b"AIFF") || is(8, b"AIFC")))
        || is(0, b"fLaC")
        || is(0, b"OggS");
    let broken = match e {
        // An M4A without its index was cut short.
        Error::Unsupported(_) => mp4 && moov(input).is_none(),
        _ => ours || mp4,
    };
    fail(if broken { "damaged" } else { "unsupported" }, e)
}

fn decode(
    input: &Path,
    sink: &mut Sink,
    progress: &mut dyn FnMut(f64) -> bool,
) -> Result<Decoded, Failure> {
    let file = File::open(input).map_err(|e| fail("cannotOpen", e))?;
    let len = file.metadata().map_err(|e| fail("cannotOpen", e))?.len();
    if len == 0 {
        return Err(fail("empty", "0 bytes"));
    }
    let at = Arc::new(AtomicU64::new(0));
    let source = Source {
        file,
        len,
        at: at.clone(),
    };
    let stream = MediaSourceStream::new(Box::new(source), Default::default());
    let mut format = symphonia::default::get_probe()
        .probe(
            &Hint::new(),
            stream,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| refused(input, &e))?;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| fail("unsupported", "no sound in it"))?
        .clone();
    let params = track
        .codec_params
        .as_ref()
        .and_then(|c| c.audio())
        .ok_or_else(|| fail("unsupported", "an unknown codec"))?;
    let (mp3, aac) = (params.codec == CODEC_ID_MP3, params.codec == CODEC_ID_AAC);
    let options = AudioDecoderOptions::default().gapless(!mp3 && !aac);
    let decoder = symphonia::default::get_codecs()
        .make_audio_decoder(params, &options)
        .map_err(|e| fail("unsupported", e))?;
    let rate = decoder
        .codec_params()
        .sample_rate
        .or(params.sample_rate)
        .unwrap_or(0);
    if !(8_000..=384_000).contains(&rate) {
        return Err(fail("unsupported", format!("{rate} Hz")));
    }
    // HE-AAC: only its lower half would be read.
    if aac && params.sample_rate.is_some_and(|r| r >= 2 * rate) {
        return Err(fail("unsupported", "HE-AAC"));
    }
    // An MP3's trim is its LAME tag's; its length without one is a guess,
    // which must not cut anything. An M4A's is not read by symphonia.
    let trim = if mp3 {
        track.delay.map(|delay| Trim {
            start: u64::from(delay),
            end: Some(End::Padding(u64::from(track.padding.unwrap_or(0)))),
        })
    } else if aac {
        moov(input).and_then(|m| mp4_trim(&m, track.id, rate))
    } else {
        None
    };
    let endless = format.format_info().short_name == "wave"
        && track.num_frames.is_none_or(|n| unsaid(&track, n));
    let expected = match (track.num_frames, trim) {
        (Some(n), Some(t)) if mp3 => {
            let padding = u64::from(track.padding.unwrap_or(0));
            Some(n.saturating_add(t.start).saturating_add(padding))
        }
        (Some(n), _) if !mp3 && in_frames(&track, rate) && !endless => Some(n),
        _ => None,
    };
    sink.skip = trim.map_or(0, |t| t.start);
    // In another container its packets need not follow each other.
    let mut follow = if mp3 && format.format_info().short_name == "mp3" {
        Some(Follow::new(
            File::open(input).map_err(|e| fail("cannotOpen", e))?,
        ))
    } else {
        None
    };
    let mut reader = Reader {
        decoder,
        rate,
        source_channels: 0,
        buf: Vec::new(),
        exact: params.codec == CODEC_ID_FLAC,
        in_frames: in_frames(&track, rate),
        lenient: mp3,
        wait: 0,
        damage: Damage::default(),
    };
    let mut told = std::time::Instant::now();
    if !progress(0.0) {
        return Err(fail("stopped", "nobody listens"));
    }
    loop {
        let packet = match next(&mut *format, &track) {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            Err(_) => {
                // One that does not know its length ends like this.
                if !endless {
                    reader.damage.cut = Some(sink.total);
                }
                break;
            }
        };
        match follow.as_mut().map(|f| f.lost_before(&packet.data)) {
            None | Some(Some(false)) => {}
            // The first place is enough.
            Some(Some(true)) => {
                reader.damage.shifted.get_or_insert(sink.total);
                follow = None;
            }
            // Not found: never searched for again.
            Some(None) => follow = None,
        }
        if !reader.take(&packet, sink)? {
            break;
        }
        if told.elapsed().as_millis() >= 100 {
            told = std::time::Instant::now();
            if !progress((at.load(Ordering::Relaxed) as f64 / len as f64).min(1.0)) {
                return Err(fail("stopped", "nobody listens"));
            }
        }
    }
    let mut damage = reader.damage;
    if damage.cut.is_none() && expected.is_some_and(|n| sink.total + SLACK < n) {
        // Frames lost on the way are missing at the end, too.
        if damage.shifted.is_none() {
            damage.cut = Some(sink.total);
        }
    }
    // As heard: after what is left out at the start.
    for at in [&mut damage.shifted, &mut damage.hole, &mut damage.cut] {
        *at = at.map(|at| at.saturating_sub(sink.skip));
    }
    Ok(Decoded {
        rate,
        source_channels: reader.source_channels.max(1),
        delay_unknown: mp3 && track.delay.is_none(),
        end: trim.and_then(|t| t.end),
        damage,
    })
}

fn next(format: &mut dyn FormatReader, track: &Track) -> Result<Option<Packet>, Error> {
    loop {
        match format.next_packet()? {
            Some(packet) if packet.track_id == track.id => return Ok(Some(packet)),
            Some(_) => {}
            None => return Ok(None),
        }
    }
}

/// The track counts its time in frames.
fn in_frames(track: &Track, rate: u32) -> bool {
    track
        .time_base
        .is_some_and(|t| t.numer.get() == 1 && t.denom.get() == rate)
}

/// A WAV written into a pipe says a length near the most it can.
fn unsaid(track: &Track, frames: u64) -> bool {
    let params = track.codec_params.as_ref().and_then(|c| c.audio());
    let frame = params.map_or(1, |p| {
        let channels = p.channels.as_ref().map_or(1, |c| c.count() as u64);
        channels * u64::from(p.bits_per_sample.unwrap_or(8)).div_ceil(8)
    });
    frames.saturating_mul(frame) >= 0x7FFF_F000
}

struct Reader {
    decoder: Box<dyn AudioDecoder>,
    rate: u32,
    source_channels: usize,
    buf: Vec<f32>,
    /// Every packet says exactly which frame it begins with.
    exact: bool,
    in_frames: bool,
    /// The first packets may need others before them (an MP3 cut out of a
    /// longer one).
    lenient: bool,
    /// Frames that could not be read before the first that could.
    wait: u64,
    damage: Damage,
}

impl Reader {
    /// Decodes a packet; false = the stream cannot go on.
    fn take(&mut self, packet: &Packet, sink: &mut Sink) -> Result<bool, Failure> {
        let begun = self.source_channels > 0;
        if begun && self.exact {
            let begins = u64::try_from(packet.pts.get()).unwrap_or(0);
            // A header that lies does not make hours of silence.
            let lost = begins.saturating_sub(sink.total);
            if lost > 0 && lost < 60 * u64::from(self.rate) {
                self.damage.hole.get_or_insert(sink.total);
                sink.silence(lost)?;
            }
        }
        match self.decoder.decode(packet) {
            Ok(audio) => {
                let spec = audio.spec();
                let channels = spec.channels().count();
                if channels == 0 {
                    return Ok(true);
                }
                if spec.rate() != self.rate {
                    self.damage.cut = Some(sink.total);
                    return Ok(false);
                }
                if !begun {
                    self.source_channels = channels;
                    sink.channels = channels.min(2);
                    sink.silence(self.wait)?;
                }
                self.buf.resize(audio.samples_interleaved(), 0.0);
                audio.copy_to_slice_interleaved(&mut self.buf);
                sink.write(&self.buf, channels)?;
            }
            Err(_) => {
                let frames = if self.in_frames {
                    packet.block_dur().get().min(1 << 16)
                } else {
                    0
                };
                if begun || !self.lenient {
                    self.damage.hole.get_or_insert(sink.total);
                }
                if frames == 0 {
                    self.damage.shifted.get_or_insert(sink.total);
                } else if begun {
                    sink.silence(frames)?;
                } else {
                    self.wait += frames;
                }
            }
        }
        Ok(true)
    }
}

// --- MP3: what was skipped -----------------------------------------------

/// Finds each MP3 packet in the file again: `symphonia` passes over what is
/// no frame without a word, and all that follows then comes too early.
struct Follow {
    file: File,
    buf: Vec<u8>,
    at: usize,
    begun: bool,
}

impl Follow {
    fn new(file: File) -> Self {
        Self {
            file,
            buf: Vec::new(),
            at: 0,
            begun: false,
        }
    }

    /// Has `n` bytes from `at` on, if the file does.
    fn fill(&mut self, n: usize) -> bool {
        if self.at > 1 << 20 {
            self.buf.drain(..self.at);
            self.at = 0;
        }
        while self.buf.len() < self.at + n {
            let mut more = [0; 1 << 16];
            match self.file.read(&mut more) {
                Ok(0) | Err(_) => return false,
                Ok(got) => self.buf.extend_from_slice(&more[..got]),
            }
        }
        true
    }

    /// Whether something between the last packet and this one was lost;
    /// none = this one is not to be found.
    fn lost_before(&mut self, data: &[u8]) -> Option<bool> {
        let mut junk = 0;
        loop {
            if junk > MAX_JUNK || !self.fill(junk + data.len()) {
                return None;
            }
            if self.buf[self.at + junk..].starts_with(data) {
                break;
            }
            junk += 1;
        }
        let between = &self.buf[self.at..self.at + junk];
        // Tags, also in the middle of files put one after the other.
        let tag = [&b"ID3"[..], b"TAG", b"APETAGEX"]
            .iter()
            .any(|t| between.starts_with(t))
            || between[..junk.min(200)]
                .windows(4)
                .any(|w| [b"Xing", b"Info", b"VBRI"].iter().any(|t| w == *t));
        let lost = self.begun && junk > 0 && !tag;
        self.begun = true;
        self.at += junk + data.len();
        Some(lost)
    }
}

// --- M4A: what the encoder put around the sound --------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
struct Trim {
    start: u64,
    end: Option<End>,
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn be64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// The `moov` atom's contents.
fn moov(input: &Path) -> Option<Vec<u8>> {
    let mut file = File::open(input).ok()?;
    let len = file.metadata().ok()?.len();
    let mut at = 0u64;
    while len.saturating_sub(at) >= 8 {
        file.seek(SeekFrom::Start(at)).ok()?;
        let mut head = [0u8; 16];
        let got = file.read(&mut head).ok()?;
        let (size, begins) = match be32(&head, 0)? {
            0 => (len - at, 8),
            1 if got == 16 => (be64(&head, 8)?, 16),
            n => (u64::from(n), 8),
        };
        if size < begins {
            return None;
        }
        if &head[4..8] == b"moov" {
            if size > len - at || size > MAX_MOOV {
                return None;
            }
            let mut body = vec![0; (size - begins) as usize];
            file.seek(SeekFrom::Start(at + begins)).ok()?;
            file.read_exact(&mut body).ok()?;
            return Some(body);
        }
        at = at.checked_add(size)?;
    }
    None
}

/// The atoms in `b`: names and contents.
fn atoms(b: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
    let mut at = 0usize;
    std::iter::from_fn(move || {
        let size = be32(b, at)? as usize;
        let name = b.get(at + 4..at + 8)?;
        let body = b.get(at + 8..at.checked_add(size)?)?;
        at += size;
        Some((name, body))
    })
}

fn atom<'a>(b: &'a [u8], path: &[&[u8]]) -> Option<&'a [u8]> {
    path.iter().try_fold(b, |b, name| {
        atoms(b).find(|(n, _)| n == name).map(|(_, body)| body)
    })
}

/// How much of track `id` is the encoder's: iTunes says it in a tag, exactly;
/// others in the track's edit list.
fn mp4_trim(moov: &[u8], id: u32, rate: u32) -> Option<Trim> {
    itunes_trim(moov).or_else(|| edit_trim(moov, id, rate))
}

/// ` 00000000 00000840 000001CA 00000000003F31F6 …`: the delay, the padding
/// and the length of the sound in frames.
fn itunes_trim(moov: &[u8]) -> Option<Trim> {
    let tag = moov.windows(8).position(|w| w == b"iTunSMPB")?;
    let rest = &moov[tag + 8..];
    let data = rest.windows(4).take(64).position(|w| w == b"data")?;
    // The data's type and language come first.
    let size = be32(rest, data.checked_sub(4)?)? as usize;
    let text = rest.get(data + 12..(data - 4).checked_add(size)?)?;
    let text = std::str::from_utf8(text).ok()?;
    let mut fields = text.split_ascii_whitespace().skip(1);
    let start = u64::from_str_radix(fields.next()?, 16).ok()?;
    let _padding = fields.next()?;
    let frames = u64::from_str_radix(fields.next()?, 16).ok()?;
    // Not a tag that says nothing.
    (start > 0 && frames > 0).then_some(Trim {
        start,
        end: Some(End::Valid(frames)),
    })
}

fn edit_trim(moov: &[u8], id: u32, rate: u32) -> Option<Trim> {
    let trak = atoms(moov)
        .filter(|(name, _)| *name == b"trak")
        .map(|(_, body)| body)
        .find(|trak| {
            atom(trak, &[b"tkhd"])
                .and_then(|t| be32(t, if t.first() == Some(&1) { 20 } else { 12 }))
                == Some(id)
        })?;
    // Units a second: of the whole file, and of the track.
    let scale = |b: &[u8]| be32(b, if b.first() == Some(&1) { 20 } else { 12 }).filter(|s| *s > 0);
    let film = scale(atom(moov, &[b"mvhd"])?)?;
    let media = scale(atom(trak, &[b"mdia", b"mdhd"])?)?;
    let elst = atom(trak, &[b"edts", b"elst"])?;
    let long = elst.first() == Some(&1);
    let entry = if long { 20 } else { 12 };
    let mut edits = Vec::new();
    for i in 0..(be32(elst, 4)? as usize).min(16) {
        let at = 8 + i * entry;
        let (duration, begins) = if long {
            (be64(elst, at)?, be64(elst, at + 8)? as i64)
        } else {
            (
                u64::from(be32(elst, at)?),
                i64::from(be32(elst, at + 4)? as i32),
            )
        };
        // Below 0: a wait before the sound.
        if let Ok(begins) = u64::try_from(begins) {
            edits.push((duration, begins));
        }
    }
    let &(duration, begins) = edits.first()?;
    let frames = |n: u64, scale: u32| {
        let frames = u128::from(n) * u128::from(rate) / u128::from(scale);
        u64::try_from(frames).unwrap_or(u64::MAX)
    };
    // The film's units are coarse: never too short by one of them.
    let end = (edits.len() == 1 && duration > 0).then(|| {
        let more = u64::from(film < rate);
        End::Valid(frames(duration.saturating_add(more), film))
    });
    Some(Trim {
        start: frames(begins, media),
        end,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn media(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/media")
            .join(name)
    }

    /// A folder of its own, gone at the end.
    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("ice-import-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        /// Reads `bytes` as a file.
        fn read(&self, bytes: &[u8]) -> Result<(Imported, Vec<f32>), Failure> {
            let input = self.0.join("input");
            std::fs::write(&input, bytes).unwrap();
            self.read_file(&input)
        }

        fn read_file(&self, input: &Path) -> Result<(Imported, Vec<f32>), Failure> {
            let output = self.0.join("out.wav");
            let _ = std::fs::remove_file(&output);
            let done = import(input, &output, &mut |p| (0.0..=1.0).contains(&p));
            assert_eq!(output.exists(), done.is_ok(), "nothing stays of a failure");
            let done = done?;
            let (mut file, info) = wav::open(&output).unwrap();
            assert_eq!((info.bits, info.float), (24, false));
            assert_eq!(
                (info.sample_rate, usize::from(info.channels), info.frames),
                (done.rate, done.channels, done.frames)
            );
            Ok((
                done,
                wav::read_frames(&mut file, &info, 0, u64::MAX).unwrap(),
            ))
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Whole 24-bit steps, from side to side.
    fn steps(n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| ((i * 7_919_113) % 16_777_216) as f32 / 8_388_608.0 - 1.0)
            .collect()
    }

    fn wav24(channels: u16, samples: &[f32]) -> Vec<u8> {
        let frames = samples.len() as u64 / u64::from(channels);
        let mut out = wav::header_pcm24(44_100, channels, frames).to_vec();
        out.extend(samples.iter().flat_map(|&v| wav::pcm24(v)));
        out
    }

    fn wav_f32(channels: u16, samples: &[f32]) -> Vec<u8> {
        let mut out = Vec::new();
        wav::write_f32(&mut out, 48_000, channels, samples).unwrap();
        out
    }

    /// The first frame of the left side over a quarter of full scale.
    fn burst(samples: &[f32], channels: usize) -> usize {
        samples
            .iter()
            .step_by(channels)
            .position(|v| v.abs() > 0.25)
            .expect("a burst")
    }

    #[test]
    fn a_wav_comes_through_as_it_was() {
        let dir = Dir::new("same");
        for channels in [1, 2] {
            // An odd number of odd-sized frames.
            let samples = steps(9_999 * usize::from(channels));
            let (done, got) = dir.read(&wav24(channels, &samples)).unwrap();
            assert_eq!(got, samples);
            assert_eq!(done.rate, 44_100);
            assert_eq!((done.gain, done.quieter), (0.0, false));
            assert_eq!(done.damage, Damage::default());
            assert!(!done.delay_unknown);
        }
        // 16 bits.
        let mut bytes = wav::header_pcm16(22_050, 1, 1_000).to_vec();
        let samples: Vec<i16> = (0..1_000).map(|i| (i * 65 - 32_000) as i16).collect();
        bytes.extend(samples.iter().flat_map(|v| v.to_le_bytes()));
        let (done, got) = dir.read(&bytes).unwrap();
        assert_eq!(done.rate, 22_050);
        let same: Vec<f32> = samples.iter().map(|&v| f32::from(v) / 32_768.0).collect();
        assert_eq!(got, same);
    }

    #[test]
    fn what_is_over_0_db_comes_back_with_the_gain() {
        let dir = Dir::new("over");
        let samples: Vec<f32> = steps(5_000).iter().map(|v| v * 1.9).collect();
        let (done, got) = dir.read(&wav_f32(2, &samples)).unwrap();
        // 5.57 dB, up to the next tenth.
        assert_eq!((done.gain, done.quieter), (5.6, false));
        let up = 10f64.powf(done.gain / 20.0) as f32;
        for (a, b) in got.iter().zip(&samples) {
            assert!((a * up - b).abs() < 3e-7, "{a} {b}");
        }
        // Just at the top: nothing to do.
        assert_eq!(dir.read(&wav_f32(1, &[1.0, -1.0])).unwrap().0.gain, 0.0);
        // More than a clip's gain can give back; what is no number is silence.
        let (done, got) = dir
            .read(&wav_f32(1, &[100.0, f32::NAN, f32::INFINITY, -50.0]))
            .unwrap();
        assert_eq!((done.gain, done.quieter), (24.0, true));
        assert!((0.98..=1.0).contains(&got[0]), "{got:?}");
        assert_eq!(got[1..3], [0.0, 0.0]);
        assert!((got[3] + got[0] / 2.0).abs() < 1e-6);
    }

    #[test]
    fn keeps_the_first_two_of_more_channels() {
        let dir = Dir::new("channels");
        let samples: Vec<f32> = (0..600).map(|i| (i % 6) as f32 / 8.0).collect();
        let (done, got) = dir.read(&wav_f32(6, &samples)).unwrap();
        assert_eq!((done.source_channels, done.channels), (6, 2));
        assert_eq!(done.frames, 100);
        assert!(got.chunks(2).all(|f| f == [0.0, 0.125]));
    }

    #[test]
    fn reads_an_aiff() {
        let dir = Dir::new("aiff");
        let samples = steps(500);
        let mut comm = Vec::new();
        comm.extend(1u16.to_be_bytes());
        comm.extend(500u32.to_be_bytes());
        comm.extend(24u16.to_be_bytes());
        // 48 000 as an 80-bit float.
        comm.extend([0x40, 0x0E, 0xBB, 0x80, 0, 0, 0, 0, 0, 0]);
        let mut bytes = b"FORM".to_vec();
        bytes.extend((4 + 8 + 18 + 16 + 1_500u32).to_be_bytes());
        bytes.extend(b"AIFFCOMM");
        bytes.extend(18u32.to_be_bytes());
        bytes.extend(comm);
        bytes.extend(b"SSND");
        bytes.extend((8 + 1_500u32).to_be_bytes());
        bytes.extend([0; 8]);
        for &v in &samples {
            let [a, b, c] = wav::pcm24(v);
            bytes.extend([c, b, a]);
        }
        let (done, got) = dir.read(&bytes).unwrap();
        assert_eq!((done.rate, done.frames), (48_000, 500));
        assert_eq!(got, samples);
    }

    /// `tests/media` = one second with a burst at 0.5 s, the right side at
    /// half: made with LAME (`burst.mp3`), libvorbis and Windows.
    #[test]
    fn every_format_begins_where_it_should() {
        let dir = Dir::new("formats");
        for (name, late) in [
            ("burst.flac", 0),
            ("burst.ogg", 0),
            ("burst.m4a", 0),
            ("burst.mp3", 0),
            // Its encoder's silence is not told: about 25 ms.
            ("plain.mp3", 1_200),
        ] {
            let (done, got) = dir.read_file(&media(name)).unwrap();
            let at = burst(&got, 2) as f64 - f64::from(done.rate) / 2.0;
            assert!((at - f64::from(late)).abs() < 40.0, "{name}: {at}");
            assert_eq!(done.damage, Damage::default(), "{name}");
            assert_eq!(done.delay_unknown, name == "plain.mp3");
            let peak = |side: usize| {
                let side = got.iter().skip(side).step_by(2);
                side.fold(0f32, |a, v| a.max(v.abs()))
            };
            assert!((peak(0) - 0.8).abs() < 0.06, "{name}: {}", peak(0));
            assert!((peak(1) - 0.4).abs() < 0.04, "{name}: {}", peak(1));
            // LAME and Vorbis say how long the sound is, too.
            if matches!(name, "burst.mp3" | "burst.ogg") {
                assert_eq!(done.frames, 44_100, "{name}");
            }
        }
    }

    /// `burst.m4a` with `inside` put into the atom `path` leads to.
    fn m4a_with(path: &[&[u8]], inside: &[u8]) -> Vec<u8> {
        fn put(b: &[u8], path: &[&[u8]], inside: &[u8]) -> Vec<u8> {
            let Some((first, rest)) = path.split_first() else {
                return [b, inside].concat();
            };
            let mut out = Vec::new();
            for (name, body) in atoms(b) {
                let body = if name == *first {
                    put(body, rest, inside)
                } else {
                    body.to_vec()
                };
                out.extend((body.len() as u32 + 8).to_be_bytes());
                out.extend(name);
                out.extend(body);
            }
            out
        }
        // The index comes after the sound, so no offset moves.
        put(&std::fs::read(media("burst.m4a")).unwrap(), path, inside)
    }

    #[test]
    fn an_m4a_says_what_its_encoder_added() {
        let dir = Dir::new("m4a");
        let (whole, all) = dir.read_file(&media("burst.m4a")).unwrap();
        // An edit list: 1024 frames in, half a second and a bit long.
        let mut edit = Vec::new();
        edit.extend(36u32.to_be_bytes());
        edit.extend(b"edts");
        edit.extend(28u32.to_be_bytes());
        edit.extend(b"elst");
        edit.extend([0; 4]);
        edit.extend(1u32.to_be_bytes());
        edit.extend(26_000u32.to_be_bytes());
        edit.extend(1_024u32.to_be_bytes());
        edit.extend([0, 1, 0, 0]);
        let (done, got) = dir.read(&m4a_with(&[b"moov", b"trak"], &edit)).unwrap();
        assert_eq!(done.frames, 26_000);
        assert_eq!(got, all[2 * 1_024..2 * 27_024]);

        // iTunes' tag, wherever it is in the index; it comes first.
        let mut tag = b"mean....com.apple.iTunesname....iTunSMPB".to_vec();
        let text = b" 00000000 00000840 000001CA 0000000000005DC0 00000000 00000000";
        tag.extend((16 + text.len() as u32).to_be_bytes());
        tag.extend(b"data\0\0\0\x01\0\0\0\0");
        tag.extend(text);
        let mut free = (tag.len() as u32 + 8).to_be_bytes().to_vec();
        free.extend(b"free");
        free.extend(tag);
        let (done, got) = dir.read(&m4a_with(&[b"moov"], &free)).unwrap();
        assert_eq!(done.frames, 24_000);
        assert_eq!(got, all[2 * 2_112..2 * 26_112]);
        assert!(whole.frames > 26_112);
    }

    #[test]
    fn sizes_that_lie_are_no_index() {
        let dir = Dir::new("sizes");
        let file = dir.0.join("lies.m4a");
        let free = [0, 0, 0, 8, b'f', b'r', b'e', b'e'];
        for (name, size) in [
            (b"skip", u64::MAX - 7),
            (b"skip", u64::MAX - 8),
            (b"moov", u64::MAX),
        ] {
            let mut bytes = free.to_vec();
            bytes.extend([0, 0, 0, 1]);
            bytes.extend(name);
            bytes.extend(size.to_be_bytes());
            bytes.extend([0; 32]);
            std::fs::write(&file, bytes).unwrap();
            assert_eq!(moov(&file), None);
        }
    }

    #[test]
    fn a_packet_that_is_not_in_the_file_is_told_as_such() {
        let dir = Dir::new("follow");
        let file = dir.0.join("packets");
        std::fs::write(&file, b"onetwo..three").unwrap();
        let mut follow = Follow::new(File::open(&file).unwrap());
        assert_eq!(follow.lost_before(b"one"), Some(false));
        assert_eq!(follow.lost_before(b"two"), Some(false));
        assert_eq!(follow.lost_before(b"three"), Some(true));
        assert_eq!(follow.lost_before(b"four"), None);
    }

    #[test]
    fn tells_what_it_cannot_read_and_why() {
        let dir = Dir::new("refused");
        let why = |bytes: &[u8]| dir.read(bytes).unwrap_err().reason;
        assert_eq!(why(b""), "empty");
        assert_eq!(why(b"only some text, and no sound at all"), "unsupported");
        assert_eq!(why(&[0; 4_096]), "unsupported");
        assert_eq!(why(&wav24(2, &[])), "empty");
        assert_eq!(why(&wav24(2, &[0.0; 8])[..20]), "damaged");
        // Without its index, which comes last.
        let m4a = std::fs::read(media("burst.m4a")).unwrap();
        assert_eq!(why(&m4a[..12_000]), "damaged");
        assert_eq!(
            dir.read_file(&dir.0.join("none")).unwrap_err().reason,
            "cannotOpen"
        );
        // Nobody listens any more.
        let output = dir.0.join("out.wav");
        let stopped = import(&media("burst.ogg"), &output, &mut |_| false);
        assert_eq!(stopped.unwrap_err().reason, "stopped");
        assert!(!output.exists());
        // Never over a file that is there.
        std::fs::write(&output, "mine").unwrap();
        let there = import(&media("burst.ogg"), &output, &mut |_| true);
        assert_eq!(there.unwrap_err().reason, "cannotWrite");
        assert_eq!(std::fs::read(&output).unwrap(), b"mine");
    }

    #[test]
    fn a_file_cut_short_is_read_as_far_as_it_goes() {
        let dir = Dir::new("cut");
        let samples = steps(40_000);
        let whole = wav24(1, &samples);
        let (done, got) = dir.read(&whole[..whole.len() / 2]).unwrap();
        assert_eq!(done.damage.cut, Some(done.frames));
        assert!((19_000..20_001).contains(&done.frames), "{}", done.frames);
        assert_eq!(got, samples[..got.len()]);

        for name in ["burst.flac", "burst.mp3"] {
            let bytes = std::fs::read(media(name)).unwrap();
            let (done, _) = dir.read(&bytes[..bytes.len() * 6 / 10]).unwrap();
            assert_eq!(done.damage.cut, Some(done.frames), "{name}");
            assert_eq!(done.damage.shifted, None, "{name}");
        }
        // Written into a pipe, a WAV does not know how long it is.
        let mut piped = whole.clone();
        piped[4..8].copy_from_slice(&[0xFF; 4]);
        piped[40..44].copy_from_slice(&[0xFF; 4]);
        let (done, got) = dir.read(&piped).unwrap();
        assert_eq!(done.damage, Damage::default());
        assert_eq!(got.len(), samples.len());
    }

    #[test]
    fn a_broken_middle_is_told_with_its_place() {
        let dir = Dir::new("broken");
        // An MP3 with some frames' bytes gone: the rest comes too early.
        let mp3 = std::fs::read(media("plain.mp3")).unwrap();
        let (_, all) = dir.read(&mp3).unwrap();
        let mut bytes = mp3.clone();
        let hurt = bytes.len() / 4;
        bytes[hurt..hurt + 3_000].fill(0);
        let (done, got) = dir.read(&bytes).unwrap();
        let at = done.damage.shifted.expect("shifted") as f64 / f64::from(done.rate);
        assert!((0.2..0.35).contains(&at), "{at}");
        assert!(burst(&got, 2) < burst(&all, 2));
        // Two files one after the other, each with its tag, are not broken.
        let mut tagged = mp3.clone();
        tagged.extend(b"TAG");
        tagged.extend([0; 125]);
        tagged.extend(&mp3);
        assert_eq!(dir.read(&tagged).unwrap().0.damage, Damage::default());

        // A FLAC says where each packet belongs: silence, the rest in place.
        let mut flac = std::fs::read(media("burst.flac")).unwrap();
        let (_, all) = dir.read(&flac).unwrap();
        let hurt = flac.len() / 5;
        flac[hurt..hurt + 60].fill(0x55);
        let (done, got) = dir.read(&flac).unwrap();
        assert!(done.damage.hole.is_some(), "{:?}", done.damage);
        assert_eq!(done.damage.shifted, None);
        assert_eq!(got.len(), all.len());
    }
}
