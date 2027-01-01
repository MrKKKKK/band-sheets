//! Audio clips (D6-2, docs/recording-design.md §2): a range of a blob
//! (WAV or FLAC),
//! read and converted to the output's sample rate off the audio thread,
//! then handed to the renderer whole.
//!
//! A little of the file on both sides of the range comes with it
//! ([`MARGIN_SECONDS`]), for what happens at the clip's ends ([`Edge`],
//! D14, docs/clip-edit-design.md §3): a cut in the middle of a sound is
//! faded outside the range, and a seam runs on into the next clip. Which
//! edge is which is the app's to say; changing it reads nothing again.

use std::path::{Path, PathBuf};

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Resampler};

use crate::audio;

/// Clips of one project at most.
pub const MAX_CLIPS: usize = 256;

/// All clips' samples together at most (f32): 14 channels of 14 minutes.
/// A PC with less memory has less ([`clip_bytes`]).
pub const MAX_CLIP_BYTES: u64 = 2 << 30;

/// What the clips may take on a PC with `memory` bytes: a quarter of it,
/// [`MAX_CLIP_BYTES`] at most (also when it is not known).
pub fn clip_bytes(memory: Option<u64>) -> u64 {
    memory.map_or(MAX_CLIP_BYTES, |m| (m / 4).min(MAX_CLIP_BYTES))
}

/// The memory `frames` at `rate` Hz take at the output's rate.
pub fn needs(frames: u64, rate: u32, out_rate: u32, channels: u64) -> u64 {
    let out_frames = (frames as f64 * f64::from(out_rate) / f64::from(rate)).ceil() as u64;
    out_frames.saturating_mul(channels.min(2) * 4)
}

/// Why a clip is not read when the other clips leave only `budget` bytes.
pub fn too_long(path: &Path, budget: u64) -> String {
    format!(
        "{}: too long to keep in memory (the other clips leave {} MB)",
        path.display(),
        budget >> 20
    )
}

/// How much of the file is read on each side of the range (at least).
const MARGIN_SECONDS: f64 = 0.005;
/// A margin of whole output frames may be this long; rates that need more
/// are rounded instead (by half a frame at most).
const MAX_MARGIN_SECONDS: f64 = 0.02;
/// How long the two sides of a seam are swapped.
const JOIN_SECONDS: f64 = 0.005;
/// How long a cut fades outside the clip, so that it does not click.
const CUT_SECONDS: f64 = 0.002;

/// A clip's sound at the output's rate: one or two channels, interleaved,
/// in the order it is heard.
#[derive(Debug, Clone, PartialEq)]
pub struct ClipAudio {
    pub channels: usize,
    pub samples: Vec<f32>,
    /// Frames before the clip's first one (the file's, if it has them).
    pub lead: usize,
    /// The clip's own frames; what comes after them is the tail.
    pub body: usize,
    /// Output frames per frame of the file.
    pub ratio: f64,
    /// The output's rate.
    pub rate: f64,
}

impl ClipAudio {
    /// A clip with nothing around it, at the output's own rate.
    pub fn whole(channels: usize, samples: Vec<f32>, rate: f64) -> Self {
        Self {
            channels,
            lead: 0,
            body: samples.len() / channels,
            samples,
            ratio: 1.0,
            rate,
        }
    }

    /// The frames the samples hold, the lead and the tail too.
    pub fn frames(&self) -> usize {
        self.samples.len() / self.channels
    }

    /// The memory its samples take.
    pub fn bytes(&self) -> u64 {
        self.samples.len() as u64 * 4
    }

    /// Left and right of the samples' frame `i` (a mono clip on both sides).
    #[inline]
    pub fn frame(&self, i: usize) -> [f32; 2] {
        if self.channels == 1 {
            let v = self.samples[i];
            [v, v]
        } else {
            [self.samples[2 * i], self.samples[2 * i + 1]]
        }
    }
}

/// How a fade rises (a fade out falls the mirrored way).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Curve {
    /// Evenly.
    #[default]
    Line,
    /// Most of it first: two sounds crossfaded with it keep their power.
    Fast,
    /// Most of it last.
    Slow,
}

impl Curve {
    /// The gain at `x` (0 … 1) of the way up.
    fn at(self, x: f32) -> f32 {
        use std::f32::consts::FRAC_PI_2;
        match self {
            Curve::Line => x,
            Curve::Fast => (x * FRAC_PI_2).sin(),
            Curve::Slow => 1.0 - ((1.0 - x) * FRAC_PI_2).sin(),
        }
    }
}

/// What happens at one end of a clip, as it is heard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Edge {
    /// Nothing but [`CUT_SECONDS`] outside it, where the file goes on.
    #[default]
    Plain,
    /// The clip goes on in another one: they are swapped over the first
    /// [`JOIN_SECONDS`] of the later one.
    Join,
    /// A fade inside the clip, `frames` of the file long.
    Fade { frames: u64, curve: Curve },
}

/// A rise: 0 before `first`, 1 from `first + frames` on.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
struct Ramp {
    first: f32,
    frames: f32,
    curve: Curve,
}

impl Ramp {
    #[inline]
    fn at(&self, i: f32) -> f32 {
        if self.frames <= 0.0 {
            return 1.0;
        }
        let x = (i - self.first + 0.5) / self.frames;
        self.curve.at(x.clamp(0.0, 1.0))
    }
}

/// A clip's gain over time, from its two [`Edge`]s. Frames count from the
/// clip's first one (the lead is before 0).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Envelope {
    /// It sounds in `from..to`.
    from: i64,
    to: i64,
    /// Its gain is 1 in `flat.0..flat.1`.
    flat: (i64, i64),
    start: Ramp,
    /// Counted backwards from `last`.
    end: Ramp,
    last: i64,
}

impl Envelope {
    /// `room` = the output frames there are before the clip (a clip at the
    /// song's start cannot begin earlier).
    pub fn new(audio: &ClipAudio, start: Edge, end: Edge, room: u64) -> Self {
        let tail = audio.frames().saturating_sub(audio.lead + audio.body);
        Self::of(
            (audio.lead, audio.body, tail),
            (audio.rate, audio.ratio),
            (start, end),
            room,
        )
    }

    /// For a clip read at its file's own `rate`, without what is around it:
    /// only its fades.
    pub fn inside(body: usize, rate: f64, (start, end): (Edge, Edge)) -> Self {
        let only = |edge| match edge {
            Edge::Join => Edge::Plain,
            other => other,
        };
        Self::of((0, body, 0), (rate, 1.0), (only(start), only(end)), 0)
    }

    fn of(
        (lead, body, tail): (usize, usize, usize),
        (rate, ratio): (f64, f64),
        (start, end): (Edge, Edge),
        room: u64,
    ) -> Self {
        let frames = |seconds: f64| (seconds * rate).round() as i64;
        let (body, lead, tail) = (body as i64, lead as i64, tail as i64);
        let line = |first: i64, frames: i64| Ramp {
            first: first as f32,
            frames: frames as f32,
            curve: Curve::Line,
        };
        let fade = |frames: u64, curve| Ramp {
            first: 0.0,
            frames: (frames as f64 * ratio) as f32,
            curve,
        };
        let (from, rise) = match start {
            Edge::Plain => {
                let room = i64::try_from(room).unwrap_or(i64::MAX);
                let pre = frames(CUT_SECONDS).min(lead).min(room);
                (-pre, line(-pre, pre))
            }
            Edge::Join => (0, line(0, frames(JOIN_SECONDS))),
            Edge::Fade { frames, curve } => (0, fade(frames, curve)),
        };
        let (to, last, fall) = match end {
            Edge::Plain => {
                let post = frames(CUT_SECONDS).min(tail);
                (body + post, body + post, line(0, post))
            }
            Edge::Join => {
                let join = frames(JOIN_SECONDS);
                (body + join.min(tail), body + join, line(0, join))
            }
            Edge::Fade { frames, curve } => (body, body, fade(frames, curve)),
        };
        let flat = (
            (rise.first + rise.frames).ceil() as i64,
            last - fall.frames.ceil() as i64,
        );
        Self {
            from,
            to,
            flat,
            start: rise,
            end: fall,
            last,
        }
    }

    /// Where it stops sounding.
    pub fn to(&self) -> i64 {
        self.to
    }

    /// The gain of frame `i`; None where the clip does not sound.
    #[inline]
    pub fn gain(&self, i: i64) -> Option<f32> {
        if i < self.from || i >= self.to {
            return None;
        }
        if i >= self.flat.0 && i < self.flat.1 {
            return Some(1.0);
        }
        Some(self.start.at(i as f32) * self.end.at((self.last - 1 - i) as f32))
    }
}

/// Keeps the first two channels of `samples` (`channels` each frame).
fn first_two(samples: Vec<f32>, channels: usize) -> (Vec<f32>, usize) {
    if channels <= 2 {
        return (samples, channels);
    }
    let kept = samples
        .chunks_exact(channels)
        .flat_map(|f| [f[0], f[1]])
        .collect();
    (kept, 2)
}

/// `samples` from `from` Hz to `to` Hz, the converter's delay trimmed off,
/// as long as the input lasts.
pub fn resample(samples: &[f32], channels: usize, from: u32, to: u32) -> Result<Vec<f32>, String> {
    let frames = samples.len() / channels;
    if from == to || frames == 0 {
        return Ok(samples.to_vec());
    }
    let mut resampler =
        Fft::<f32>::new(from as usize, to as usize, 1024, channels, FixedSync::Input)
            .map_err(|e| format!("cannot convert {from} Hz to {to} Hz: {e}"))?;
    let input = InterleavedSlice::new(samples, channels, frames).map_err(|e| e.to_string())?;
    let out = resampler
        .process_all(&input, frames, None)
        .map_err(|e| e.to_string())?;
    Ok(out.take_data())
}

/// The range of a file a clip plays (what its samples are of).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Range {
    pub path: PathBuf,
    /// Frames of the file.
    pub start: u64,
    pub len: u64,
    /// Played backwards.
    pub reverse: bool,
}

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// How many of the `there` frames beside a range are read: whole output
/// frames, so that the range itself does not move.
fn margin(there: u64, rate: u32, out_rate: u32) -> u64 {
    let (rate, out) = (u64::from(rate), u64::from(out_rate));
    let mut unit = rate / gcd(rate, out).max(1);
    if unit as f64 > MAX_MARGIN_SECONDS * rate as f64 {
        unit = 1;
    }
    let most = ((MARGIN_SECONDS * rate as f64).ceil() as u64).div_ceil(unit) * unit;
    // Near the file's end: what it has, half an output frame off at most.
    most.min(there)
}

/// A range of a file at `out_rate`, with a margin of the file on both sides.
/// `budget` = the bytes the clip may take; a longer one is refused before
/// it is converted.
pub fn load(range: &Range, out_rate: u32, budget: u64) -> Result<ClipAudio, String> {
    let Range {
        path,
        start,
        len,
        reverse,
    } = range;
    let (start, len) = (*start, *len);
    let mut file = audio::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let info = file.info;
    if start >= info.frames || len == 0 {
        return Err(format!(
            "{}: the range {start}+{len} is outside its {} frames",
            path.display(),
            info.frames
        ));
    }
    let len = len.min(info.frames - start);
    let before = margin(start, info.sample_rate, out_rate);
    let after = margin(info.frames - start - len, info.sample_rate, out_rate);
    let all = before + len + after;
    if needs(all, info.sample_rate, out_rate, u64::from(info.channels)) > budget {
        return Err(too_long(path, budget));
    }
    let samples = audio::read_range(path, &mut file, start - before, all)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let (samples, channels) = first_two(samples, usize::from(info.channels));
    let mut samples = if info.sample_rate == out_rate {
        samples
    } else {
        resample(&samples, channels, info.sample_rate, out_rate)?
    };
    let ratio = f64::from(out_rate) / f64::from(info.sample_rate);
    let frames = samples.len() / channels;
    let at = |file_frames: u64| ((file_frames as f64 * ratio).round() as usize).min(frames);
    let (mut lead, end) = (at(before), at(before + len));
    let body = end - lead;
    if *reverse {
        // Frame by frame: turned over whole, then each frame's channels.
        samples.reverse();
        if channels == 2 {
            samples
                .as_chunks_mut::<2>()
                .0
                .iter_mut()
                .for_each(|f| f.swap(0, 1));
        }
        lead = frames - end;
    }
    Ok(ClipAudio {
        channels,
        samples,
        lead,
        body,
        ratio,
        rate: f64::from(out_rate),
    })
}

/// Frames read from a file at a time.
const PIECE: u64 = 65_536;

/// The loudest sample of a range as it is heard (`clip.level`), 0 = silence.
pub fn level(path: &Path, start: u64, len: u64) -> Result<f32, String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let mut file = audio::open(path).map_err(fail)?;
    let channels = usize::from(file.info.channels);
    let end = start.saturating_add(len).min(file.info.frames);
    let mut top = 0.0f32;
    let mut at = start;
    while at < end {
        let frames = file.read(at, PIECE.min(end - at)).map_err(fail)?;
        if frames.is_empty() {
            break;
        }
        for frame in frames.chunks_exact(channels) {
            // What a broken float file holds counts as silence.
            for s in frame[..channels.min(2)].iter().filter(|s| s.is_finite()) {
                top = top.max(s.abs());
            }
        }
        at += (frames.len() / channels) as u64;
    }
    Ok(top)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wav;
    use std::f32::consts::TAU;

    fn temp_wav(name: &str, rate: u32, channels: u16, samples: &[f32]) -> std::path::PathBuf {
        let path =
            std::env::temp_dir().join(format!("ice-engine-clip-{name}-{}.wav", std::process::id()));
        let mut out = Vec::new();
        wav::write_f32(&mut out, rate, channels, samples).unwrap();
        std::fs::write(&path, out).unwrap();
        path
    }

    fn range(path: &Path, start: u64, len: u64) -> Range {
        Range {
            path: path.into(),
            start,
            len,
            reverse: false,
        }
    }

    /// The clip's own samples, without the lead and the tail.
    fn body(clip: &ClipAudio) -> &[f32] {
        let c = clip.channels;
        &clip.samples[clip.lead * c..(clip.lead + clip.body) * c]
    }

    #[test]
    fn loads_a_range_at_the_same_rate() {
        let samples: Vec<f32> = (0..100).map(|i| i as f32 / 100.0).collect();
        let path = temp_wav("range", 48_000, 1, &samples);
        let clip = load(&range(&path, 10, 5), 48_000, MAX_CLIP_BYTES).unwrap();
        assert_eq!(clip.channels, 1);
        assert_eq!(body(&clip), &samples[10..15]);
        assert_eq!((clip.lead, clip.frames()), (10, 100), "what is around it");
        assert_eq!(clip.frame(11), [0.11, 0.11]);
        // Past the end: what is there.
        assert_eq!(
            load(&range(&path, 95, 50), 48_000, MAX_CLIP_BYTES)
                .unwrap()
                .body,
            5
        );
        assert!(load(&range(&path, 100, 5), 48_000, MAX_CLIP_BYTES).is_err());
        assert!(load(&range(&path, 0, 0), 48_000, MAX_CLIP_BYTES).is_err());
        assert!(
            load(&range(&path, 0, 100), 48_000, 100).is_err(),
            "over the budget"
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_small_pc_gives_its_clips_a_quarter_of_its_memory() {
        assert_eq!(clip_bytes(Some(4 << 30)), 1 << 30);
        assert_eq!(clip_bytes(Some(16 << 30)), MAX_CLIP_BYTES);
        assert_eq!(clip_bytes(None), MAX_CLIP_BYTES);
    }

    #[test]
    fn keeps_two_channels_of_more() {
        let path = temp_wav("chans", 48_000, 3, &[0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
        let clip = load(&range(&path, 0, 2), 48_000, MAX_CLIP_BYTES).unwrap();
        assert_eq!(clip.channels, 2);
        assert_eq!(clip.samples, [0.1, 0.2, 0.4, 0.5]);
        assert_eq!(clip.frame(1), [0.4, 0.5]);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn converts_the_rate_without_moving_the_sound() {
        // A click at 0.5 s at 44.1 kHz stays at 0.5 s at 48 kHz.
        let mut samples = vec![0.0f32; 44_100];
        for (i, s) in samples.iter_mut().enumerate().skip(22_050).take(64) {
            *s = (TAU * 1000.0 * (i - 22_050) as f32 / 44_100.0).sin();
        }
        let out = resample(&samples, 1, 44_100, 48_000).unwrap();
        assert!((out.len() as i64 - 48_000).abs() <= 1, "{}", out.len());
        let first = out.iter().position(|v| v.abs() > 0.3).unwrap();
        assert!((first as i64 - 24_000).abs() <= 3, "starts at {first}");

        let path = temp_wav("rate", 44_100, 1, &samples);
        let clip = load(&range(&path, 22_050, 22_050), 48_000, MAX_CLIP_BYTES).unwrap();
        let first = body(&clip).iter().position(|v| v.abs() > 0.3).unwrap();
        assert!(first <= 3, "starts at {first}");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn turns_a_range_around() {
        let samples: Vec<f32> = (0..2_000).map(|i| i as f32 / 2_000.0).collect();
        let path = temp_wav("turned", 48_000, 2, &samples);
        let plain = load(&range(&path, 300, 400), 48_000, MAX_CLIP_BYTES).unwrap();
        let turned = load(
            &Range {
                reverse: true,
                ..range(&path, 300, 400)
            },
            48_000,
            MAX_CLIP_BYTES,
        )
        .unwrap();
        assert_eq!((plain.lead, plain.body, plain.frames()), (240, 400, 880));
        assert_eq!((turned.lead, turned.body, turned.frames()), (240, 400, 880));
        for i in 0..880 {
            assert_eq!(turned.frame(i), plain.frame(879 - i), "frame {i}");
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn the_margin_moves_no_frame_of_another_rate() {
        // 44.1 → 48 kHz: 147 frames are 160.
        assert_eq!(margin(100_000, 44_100, 48_000), 294);
        assert_eq!(margin(200, 44_100, 48_000), 200);
        assert_eq!(margin(0, 44_100, 48_000), 0);
        assert_eq!(margin(100, 48_000, 48_000), 100);
        assert_eq!(margin(9_999, 48_000, 48_000), 240);
        // Rates with next to nothing in common: 5 ms all the same.
        assert_eq!(margin(9_999, 47_999, 48_000), 240);
        // As long as the swap at a seam (221 frames), never one less.
        assert_eq!(margin(9_999, 44_100, 44_100), 221);
    }

    /// `envelope` over the frames it sounds in.
    fn gains(e: &Envelope) -> Vec<(i64, f32)> {
        (-500..60_000)
            .filter_map(|i| e.gain(i).map(|g| (i, g)))
            .collect()
    }

    fn silence(lead: usize, body: usize, tail: usize) -> ClipAudio {
        ClipAudio {
            lead,
            body,
            ..ClipAudio::whole(1, vec![0.0; lead + body + tail], 48_000.0)
        }
    }

    #[test]
    fn a_cut_fades_outside_the_clip() {
        let audio = silence(240, 1_000, 30);
        let all = gains(&Envelope::new(&audio, Edge::Plain, Edge::Plain, 99_999));
        assert_eq!((all[0].0, all.last().unwrap().0), (-96, 1_029));
        assert!(all[0].1 < 0.01 && all.last().unwrap().1 < 0.02);
        assert!(
            all.iter()
                .all(|(i, g)| !(0..1_000).contains(i) || *g == 1.0)
        );
        // Less room than that, and none: nothing is faded inside.
        let all = gains(&Envelope::new(&audio, Edge::Plain, Edge::Plain, 10));
        assert_eq!(all[0].0, -10);
        let all = gains(&Envelope::new(
            &silence(0, 50, 0),
            Edge::Plain,
            Edge::Plain,
            0,
        ));
        assert_eq!(all.len(), 50);
        assert!(all.iter().all(|(_, g)| *g == 1.0));
    }

    #[test]
    fn the_two_sides_of_a_seam_add_up_to_one() {
        let audio = silence(240, 1_000, 240);
        let left = Envelope::new(&audio, Edge::Plain, Edge::Join, 0);
        let right = Envelope::new(&audio, Edge::Join, Edge::Plain, 99);
        for i in 0..1_000 {
            let sum = left.gain(1_000 + i).unwrap_or(0.0) + right.gain(i).unwrap();
            assert!((sum - 1.0).abs() < 1e-5, "frame {i}: {sum}");
        }
        assert_eq!(right.gain(-1), None);
        assert_eq!(left.gain(999), Some(1.0));
    }

    #[test]
    fn fades_lie_inside_and_crossfades_keep_their_level() {
        let audio = ClipAudio {
            ratio: 0.5,
            ..silence(240, 1_000, 240)
        };
        // Frames of the file: half as many here.
        let of = |curve| Edge::Fade { frames: 800, curve };
        for curve in [Curve::Line, Curve::Fast, Curve::Slow] {
            let rise = Envelope::new(&audio, of(curve), Edge::Plain, 999);
            let fall = Envelope::new(&audio, Edge::Plain, of(curve), 999);
            assert_eq!((rise.gain(-1), fall.gain(1_000)), (None, None));
            assert_eq!((rise.gain(400), fall.gain(599)), (Some(1.0), Some(1.0)));
            for i in 0..400 {
                let (up, down) = (rise.gain(i).unwrap(), fall.gain(600 + i).unwrap());
                let mirrored = fall.gain(999 - i).unwrap();
                assert!((up - mirrored).abs() < 1e-5, "{curve:?} {i}");
                match curve {
                    Curve::Line => assert!((up + down - 1.0).abs() < 1e-5),
                    Curve::Fast => assert!((up * up + down * down - 1.0).abs() < 1e-5),
                    Curve::Slow => assert!(up + down < 1.0),
                }
            }
        }
        // `0` is no fade at all, and no cut's fade either would be.
        let none = Edge::Fade {
            frames: 0,
            curve: Curve::Line,
        };
        let all = gains(&Envelope::new(&audio, none, none, 999));
        assert_eq!(all.len(), 1_000);
        assert!(all.iter().all(|(_, g)| *g == 1.0));
    }

    #[test]
    fn the_level_is_the_loudest_sample_of_the_range() {
        let path = temp_wav(
            "level",
            48_000,
            3,
            &[0.1, 0.2, 0.9, 0.3, -0.5, 0.9, 0.8, 0.0, 0.0],
        );
        assert_eq!(level(&path, 0, 2), Ok(0.5));
        assert_eq!(level(&path, 0, 99), Ok(0.8));
        assert_eq!(level(&path, 50, 9), Ok(0.0));
        std::fs::remove_file(path).unwrap();
    }
}
