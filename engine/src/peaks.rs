//! Waveform peaks of an audio blob for the arrange view (D6-3,
//! docs/arrange-design.md §2): the web app never reads blobs, so the engine
//! sums each one up as the largest swing of every [`STEP_MS`] of the whole
//! file (the first two channels, like a clip), one byte each (0…255), and
//! the view draws a clip's range from them. Read on the loader thread,
//! never the audio thread.

use std::path::Path;

use crate::audio;

/// Milliseconds a peak covers (1 minute = 6000 bytes).
pub const STEP_MS: u32 = 10;

/// Peaks read per piece of the file.
const PIECE: u64 = 1024;

/// A file's peaks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peaks {
    /// The file's sample rate.
    pub rate: u32,
    /// Frames in the file.
    pub frames: u64,
    /// Frames each peak covers (the last one may cover fewer).
    pub every: u64,
    /// One byte per `every` frames: the largest |sample| × 255, rounded.
    pub data: Vec<u8>,
}

/// Reads `path` whole, a piece at a time, and sums it up.
pub fn compute(path: &Path) -> Result<Peaks, String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let mut file = audio::open(path).map_err(fail)?;
    let info = file.info;
    let every = (u64::from(info.sample_rate) * u64::from(STEP_MS) / 1000).max(1);
    let channels = usize::from(info.channels);
    let used = channels.min(2);
    let mut data = Vec::with_capacity(info.frames.div_ceil(every) as usize);
    let mut at = 0;
    while at < info.frames {
        let frames = file.read(at, every * PIECE).map_err(fail)?;
        if frames.is_empty() {
            break;
        }
        for bucket in frames.chunks(every as usize * channels) {
            let top = bucket
                .chunks(channels)
                .flat_map(|frame| &frame[..used])
                .fold(0f32, |top, s| top.max(s.abs()));
            data.push((top.min(1.0) * 255.0).round() as u8);
        }
        at += (frames.len() / channels) as u64;
    }
    Ok(Peaks {
        rate: info.sample_rate,
        frames: info.frames,
        every,
        data,
    })
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding (how peaks travel in JSON).
pub fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let n = (u32::from(group[0]) << 16)
            | (u32::from(*group.get(1).unwrap_or(&0)) << 8)
            | u32::from(*group.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= group.len() {
                out.push(char::from(ALPHABET[(n >> (18 - 6 * i)) as usize & 63]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wav;

    fn write(
        dir: &Path,
        name: &str,
        rate: u32,
        channels: u16,
        samples: &[f32],
    ) -> std::path::PathBuf {
        let path = dir.join(name);
        let mut file = std::fs::File::create(&path).unwrap();
        wav::write_f32(&mut file, rate, channels, samples).unwrap();
        path
    }

    fn temp() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ice-peaks-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64(&[255, 0, 128]), "/wCA");
    }

    #[test]
    fn peaks_cover_the_whole_file_every_ten_ms() {
        let dir = temp();
        // 1000 Hz: 10 frames a peak. 25 frames = 3 peaks, the last short.
        let mut samples = vec![0.0f32; 25];
        samples[3] = -0.5;
        samples[12] = 1.5; // clipped to 255
        samples[24] = 0.2;
        let path = write(&dir, "mono.wav", 1000, 1, &samples);
        let peaks = compute(&path).unwrap();
        assert_eq!(peaks.rate, 1000);
        assert_eq!(peaks.frames, 25);
        assert_eq!(peaks.every, 10);
        assert_eq!(peaks.data, vec![128, 255, 51]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn peaks_read_the_first_two_channels_across_pieces() {
        let dir = temp();
        // 100 Hz: 1 frame a peak; more frames than one piece.
        let frames = PIECE as usize + 5;
        let mut samples = vec![0.0f32; frames * 3];
        samples[0] = 0.1; // frame 0, channel 1
        samples[4] = 0.3; // frame 1, channel 2
        samples[8] = 0.9; // frame 2, channel 3: not read
        let last = (frames - 1) * 3;
        samples[last + 1] = -1.0;
        let path = write(&dir, "three.wav", 100, 3, &samples);
        let peaks = compute(&path).unwrap();
        assert_eq!(peaks.every, 1);
        assert_eq!(peaks.data.len(), frames);
        assert_eq!(&peaks.data[..3], &[26, 77, 0]);
        assert_eq!(peaks.data[frames - 1], 255);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unreadable_file_says_which() {
        let dir = temp();
        let path = dir.join("missing.wav");
        assert!(compute(&path).unwrap_err().contains("missing.wav"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
