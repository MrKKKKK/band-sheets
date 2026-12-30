//! Audio clips (D6-2, docs/recording-design.md §2): a range of a blob
//! (WAV or FLAC),
//! read and converted to the output's sample rate off the audio thread,
//! then handed to the renderer whole.

use std::path::Path;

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

/// A clip's sound at the output's rate: one or two channels, interleaved.
#[derive(Debug, Clone, PartialEq)]
pub struct ClipAudio {
    pub channels: usize,
    pub samples: Vec<f32>,
}

impl ClipAudio {
    pub fn frames(&self) -> usize {
        self.samples.len() / self.channels
    }

    /// The memory its samples take.
    pub fn bytes(&self) -> u64 {
        self.samples.len() as u64 * 4
    }

    /// Left and right of frame `i` (a mono clip on both sides).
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

/// Frames `start..start + len` of the file at `path`, at `out_rate`. `budget`
/// = the bytes the clip may take; a longer one is refused before it is
/// converted.
pub fn load(
    path: &Path,
    start: u64,
    len: u64,
    out_rate: u32,
    budget: u64,
) -> Result<ClipAudio, String> {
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
    if needs(len, info.sample_rate, out_rate, u64::from(info.channels)) > budget {
        return Err(too_long(path, budget));
    }
    let samples = audio::read_range(path, &mut file, start, len)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let (samples, channels) = first_two(samples, usize::from(info.channels));
    let samples = if info.sample_rate == out_rate {
        samples
    } else {
        resample(&samples, channels, info.sample_rate, out_rate)?
    };
    Ok(ClipAudio { channels, samples })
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

    #[test]
    fn loads_a_range_at_the_same_rate() {
        let samples: Vec<f32> = (0..100).map(|i| i as f32 / 100.0).collect();
        let path = temp_wav("range", 48_000, 1, &samples);
        let clip = load(&path, 10, 5, 48_000, MAX_CLIP_BYTES).unwrap();
        assert_eq!(clip.channels, 1);
        assert_eq!(clip.samples, &samples[10..15]);
        assert_eq!(clip.frame(1), [0.11, 0.11]);
        // Past the end: what is there.
        assert_eq!(
            load(&path, 95, 50, 48_000, MAX_CLIP_BYTES)
                .unwrap()
                .frames(),
            5
        );
        assert!(load(&path, 100, 5, 48_000, MAX_CLIP_BYTES).is_err());
        assert!(load(&path, 0, 0, 48_000, MAX_CLIP_BYTES).is_err());
        assert!(load(&path, 0, 100, 48_000, 100).is_err(), "over the budget");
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
        let clip = load(&path, 0, 2, 48_000, MAX_CLIP_BYTES).unwrap();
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
        let clip = load(&path, 22_050, 22_050, 48_000, MAX_CLIP_BYTES).unwrap();
        let first = clip.samples.iter().position(|v| v.abs() > 0.3).unwrap();
        assert!(first <= 3, "starts at {first}");
        std::fs::remove_file(path).unwrap();
    }
}
