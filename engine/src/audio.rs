//! The audio files the clips play (D10, #308): a WAV, or the FLAC a take
//! is kept as ([`compress`]). Told by content, not by name. Never called on
//! the audio thread.

use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Seek};
use std::path::Path;

use flac_codec::decode::{FlacSampleReader, Metadata};
use flac_codec::encode::{FlacSampleWriter, Options};

use crate::wav::{self, WavInfo};

/// A longer range of a FLAC is decoded in pieces side by side.
const SPLIT_FRAMES: u64 = 1 << 20;
const SPLIT: u64 = 4;

/// Frames taken at a time when a whole file is gone through.
const PIECE: u64 = 1 << 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AudioInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub frames: u64,
}

/// An open file.
pub struct Audio {
    pub info: AudioInfo,
    file: Kind,
}

enum Kind {
    Wav(File, WavInfo),
    Flac(Box<Flac>),
}

struct Flac {
    reader: FlacSampleReader<BufReader<File>>,
    /// The frame it gives next; none = it must be told.
    at: Option<u64>,
    /// Full scale.
    scale: f32,
}

pub(crate) fn flac_error(e: flac_codec::Error) -> io::Error {
    match e {
        flac_codec::Error::Io(e) => e,
        other => io::Error::new(io::ErrorKind::InvalidData, other.to_string()),
    }
}

pub fn open(path: &Path) -> io::Result<Audio> {
    let mut file = File::open(path)?;
    let mut magic = [0; 4];
    let flac = file.read_exact(&mut magic).is_ok() && &magic == b"fLaC";
    file.rewind()?;
    if !flac {
        let info = wav::read_info(&mut file)?;
        return Ok(Audio {
            info: AudioInfo {
                sample_rate: info.sample_rate,
                channels: info.channels,
                frames: info.frames,
            },
            file: Kind::Wav(file, info),
        });
    }
    let reader = FlacSampleReader::new_seekable(BufReader::new(file)).map_err(flac_error)?;
    let info = AudioInfo {
        sample_rate: reader.sample_rate(),
        channels: reader.channel_count().into(),
        frames: reader
            .total_samples()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "a FLAC of no length"))?,
    };
    let scale = (1u64 << (reader.bits_per_sample() - 1)) as f32;
    Ok(Audio {
        info,
        file: Kind::Flac(Box::new(Flac {
            reader,
            at: Some(0),
            scale,
        })),
    })
}

impl Audio {
    /// Frames `start..start + frames` (cut at the file's end), interleaved
    /// in −1…1. One range after the other is read without looking for it.
    pub fn read(&mut self, start: u64, frames: u64) -> io::Result<Vec<f32>> {
        let start = start.min(self.info.frames);
        let frames = frames.min(self.info.frames - start);
        match &mut self.file {
            Kind::Wav(file, info) => wav::read_frames(file, info, start, frames),
            Kind::Flac(flac) => {
                let mut out = vec![0.0; frames as usize * usize::from(self.info.channels)];
                flac.read(start, self.info.channels, &mut out)?;
                Ok(out)
            }
        }
    }
}

impl Flac {
    /// Fills `out` from frame `start` on.
    fn read(&mut self, start: u64, channels: u16, out: &mut [f32]) -> io::Result<()> {
        if out.is_empty() {
            return Ok(());
        }
        if self.at.take() != Some(start) {
            self.reader.seek(start).map_err(flac_error)?;
        }
        let mut done = 0;
        while done < out.len() {
            let got = self.reader.fill_buf().map_err(flac_error)?;
            if got.is_empty() {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let n = got.len().min(out.len() - done);
            for (to, v) in out[done..done + n].iter_mut().zip(got) {
                *to = *v as f32 / self.scale;
            }
            self.reader.consume(n);
            done += n;
        }
        self.at = Some(start + (out.len() / usize::from(channels)) as u64);
        Ok(())
    }
}

/// [`Audio::read`] of one range of the file at `path`, which `audio` is; a
/// long one of a FLAC on several threads, as it takes five times a WAV's
/// time.
pub fn read_range(path: &Path, audio: &mut Audio, start: u64, len: u64) -> io::Result<Vec<f32>> {
    let info = audio.info;
    let AudioInfo {
        frames, channels, ..
    } = info;
    let start = start.min(frames);
    let len = len.min(frames - start);
    if matches!(audio.file, Kind::Wav(..)) || len < SPLIT_FRAMES {
        return audio.read(start, len);
    }
    let mut out = vec![0.0; len as usize * usize::from(channels)];
    let each = len.div_ceil(SPLIT);
    std::thread::scope(|scope| {
        let pieces: Vec<_> = out
            .chunks_mut(each as usize * usize::from(channels))
            .zip((start..).step_by(each as usize))
            .map(|(piece, at)| {
                scope.spawn(move || match open(path)? {
                    Audio {
                        info: now,
                        file: Kind::Flac(mut flac),
                    } if now == info => flac.read(at, channels, piece),
                    _ => Err(io::Error::other("the file changed")),
                })
            })
            .collect();
        // Every one is joined: a panic of one left alone would go on here.
        let ends: Vec<_> = pieces.into_iter().map(|piece| piece.join()).collect();
        ends.into_iter().try_for_each(|end| {
            end.unwrap_or_else(|_| Err(io::Error::other("the FLAC decoder failed")))
        })
    })?;
    Ok(out)
}

/// Writes the WAV `from` (16 or 24 bits) as the FLAC `to`, and reads it
/// back: every sample is the same, or it fails and `to` is gone.
pub fn compress(from: &Path, to: &Path) -> io::Result<()> {
    if from == to {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let done = write_flac(from, to).and_then(|()| same(from, to));
    if done.is_err() {
        let _ = std::fs::remove_file(to);
    }
    done
}

fn write_flac(from: &Path, to: &Path) -> io::Result<()> {
    let (mut file, info) = wav::open(from)?;
    let channels = u8::try_from(info.channels).unwrap_or(u8::MAX);
    if info.float || info.bits > 24 || info.frames == 0 {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let scale = (1u32 << (info.bits - 1)) as f32;
    let mut out = FlacSampleWriter::new(
        BufWriter::with_capacity(1 << 20, File::create(to)?),
        Options::default(),
        info.sample_rate,
        info.bits.into(),
        channels,
        // Of all channels together.
        Some(info.frames * u64::from(channels)),
    )
    .map_err(flac_error)?;
    let mut whole = Vec::new();
    for at in (0..info.frames).step_by(PIECE as usize) {
        let samples = wav::read_frames(&mut file, &info, at, PIECE)?;
        whole.clear();
        // Exact: an f32 holds 24 bits and the sign.
        whole.extend(samples.iter().map(|v| (v * scale) as i32));
        out.write(&whole).map_err(flac_error)?;
    }
    out.finalize().map_err(flac_error)
}

/// Whether two files hold the same sound; an error says they do not.
fn same(a: &Path, b: &Path) -> io::Result<()> {
    let (mut a, mut b) = (open(a)?, open(b)?);
    let differs = || io::Error::new(io::ErrorKind::InvalidData, "the FLAC is not the WAV");
    if a.info != b.info {
        return Err(differs());
    }
    for at in (0..a.info.frames).step_by(PIECE as usize) {
        if a.read(at, PIECE)? != b.read(at, PIECE)? {
            return Err(differs());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Dir(PathBuf);

    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ice-audio-{name}-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        /// A 24-bit WAV that goes over its whole range.
        fn wav(&self, channels: u16, frames: u64) -> PathBuf {
            let path = self.0.join(format!("{channels}-{frames}.wav"));
            let mut out = wav::header_pcm24(48_000, channels, frames).to_vec();
            let mut noise = 1u32;
            for i in 0..frames * u64::from(channels) {
                noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let v = match i {
                    0 => -1.0,
                    1 => 1.0,
                    _ => (i as f32 / 40.0).sin() * 0.5 + (noise >> 20) as f32 / 65_536.0,
                };
                out.extend(wav::pcm24(v));
            }
            std::fs::write(&path, out).unwrap();
            path
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_flac_gives_every_sample_of_its_wav() {
        let dir = Dir::new("same");
        for channels in [1, 2] {
            // Long enough to be read in pieces.
            let frames = SPLIT_FRAMES + 12_345;
            let from = dir.wav(channels, frames);
            let to = from.with_extension("flac");
            compress(&from, &to).unwrap();
            let len = |p| std::fs::metadata(p).unwrap().len();
            assert!(len(&to) < len(&from));
            let (mut a, mut b) = (open(&from).unwrap(), open(&to).unwrap());
            assert_eq!(a.info, b.info);
            // Anywhere, one after the other, and past the end.
            for (at, n) in [
                (700_001, 5_000),
                (705_001, 5_000),
                (3, 1),
                (frames - 7, 100),
            ] {
                assert_eq!(a.read(at, n).unwrap(), b.read(at, n).unwrap(), "{at}");
            }
            assert!(b.read(frames, 10).unwrap().is_empty());
            for (at, n) in [(0, frames), (5, frames), (99, 10)] {
                let want = a.read(at, n).unwrap();
                assert!(read_range(&to, &mut b, at, n).unwrap() == want, "{at}+{n}");
            }
        }
    }

    #[test]
    fn what_a_flac_cannot_hold_stays_a_wav() {
        let dir = Dir::new("not");
        let to = dir.0.join("out.flac");
        let float = dir.0.join("float.wav");
        let mut file = File::create(&float).unwrap();
        wav::write_f32(&mut file, 48_000, 1, &[0.5; 100]).unwrap();
        assert!(compress(&float, &to).is_err());
        assert!(compress(&dir.wav(1, 0), &to).is_err());
        assert!(compress(&dir.0.join("gone.wav"), &to).is_err());
        assert!(!to.exists());
    }

    #[test]
    fn a_damaged_flac_is_an_error() {
        let dir = Dir::new("cut");
        let from = dir.wav(1, 200_000);
        let to = from.with_extension("flac");
        compress(&from, &to).unwrap();
        let bytes = std::fs::read(&to).unwrap();
        std::fs::write(&to, &bytes[..bytes.len() / 2]).unwrap();
        assert!(open(&to).unwrap().read(0, 200_000).is_err());
        assert!(same(&from, &to).is_err());
        let mut hurt = bytes.clone();
        let middle = bytes.len() / 2;
        hurt[middle..middle + 40].fill(0x55);
        std::fs::write(&to, hurt).unwrap();
        assert!(open(&to).unwrap().read(0, 200_000).is_err());
    }
}
