//! WAV files: the blobs clips play (D6-2, docs/recording-design.md §2) and,
//! later, the takes the engine records.
//!
//! Read: RIFF/WAVE with PCM 16, 24 or 32 bit integers or 32 bit floats
//! (`WAVE_FORMAT_PCM`, `WAVE_FORMAT_IEEE_FLOAT`, or `WAVE_FORMAT_EXTENSIBLE`
//! naming one of them), any number of channels. Only the asked range of
//! frames is read. Never called on the audio thread.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

const PCM: u16 = 1;
const FLOAT: u16 = 3;
const EXTENSIBLE: u16 = 0xFFFE;

/// What a WAV file holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WavInfo {
    pub sample_rate: u32,
    pub channels: u16,
    /// Bits per sample (16, 24 or 32).
    pub bits: u16,
    pub float: bool,
    /// Frames in the file.
    pub frames: u64,
    /// Where the samples start.
    data_offset: u64,
}

impl WavInfo {
    fn frame_bytes(&self) -> u64 {
        u64::from(self.channels) * u64::from(self.bits / 8)
    }
}

fn bad(why: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why.into())
}

fn u16_at(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}

fn u32_at(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

/// Reads the header of `file`.
pub fn read_info(file: &mut (impl Read + Seek)) -> io::Result<WavInfo> {
    let len = file.seek(SeekFrom::End(0))?;
    file.seek(SeekFrom::Start(0))?;
    let mut head = [0u8; 12];
    file.read_exact(&mut head)?;
    if &head[0..4] != b"RIFF" || &head[8..12] != b"WAVE" {
        return Err(bad("not a WAV file"));
    }
    let mut format: Option<(u16, u16, u32, u16)> = None;
    let mut at = 12u64;
    while at + 8 <= len {
        file.seek(SeekFrom::Start(at))?;
        let mut chunk = [0u8; 8];
        file.read_exact(&mut chunk)?;
        let size = u64::from(u32_at(&chunk, 4));
        let body = at + 8;
        match &chunk[0..4] {
            b"fmt " => {
                if size < 16 {
                    return Err(bad("fmt chunk too short"));
                }
                let mut fmt = vec![0u8; size.min(40) as usize];
                file.read_exact(&mut fmt)?;
                let mut tag = u16_at(&fmt, 0);
                if tag == EXTENSIBLE {
                    if fmt.len() < 26 {
                        return Err(bad("extensible fmt chunk too short"));
                    }
                    // The sub-format GUID starts with the format tag.
                    tag = u16_at(&fmt, 24);
                }
                format = Some((tag, u16_at(&fmt, 2), u32_at(&fmt, 4), u16_at(&fmt, 14)));
            }
            b"data" => {
                let (tag, channels, sample_rate, bits) =
                    format.ok_or_else(|| bad("data before fmt"))?;
                let float = match (tag, bits) {
                    (PCM, 16 | 24 | 32) => false,
                    (FLOAT, 32) => true,
                    _ => return Err(bad(format!("unsupported format {tag} / {bits} bit"))),
                };
                if channels == 0 || sample_rate == 0 {
                    return Err(bad("no channels or no sample rate"));
                }
                let mut info = WavInfo {
                    sample_rate,
                    channels,
                    bits,
                    float,
                    frames: 0,
                    data_offset: body,
                };
                // A take cut short (the engine stopped mid-write) says more
                // than the file holds: count what is there.
                let present = size.min(len.saturating_sub(body));
                info.frames = present / info.frame_bytes();
                return Ok(info);
            }
            _ => {}
        }
        // Chunks are padded to an even size.
        at = body + size + (size & 1);
    }
    Err(bad("no data chunk"))
}

/// Frames `start..start + frames` of `file` (cut at its end), interleaved
/// f32 in −1…1.
pub fn read_frames(
    file: &mut (impl Read + Seek),
    info: &WavInfo,
    start: u64,
    frames: u64,
) -> io::Result<Vec<f32>> {
    let start = start.min(info.frames);
    let frames = frames.min(info.frames - start);
    let bytes_per = usize::from(info.bits / 8);
    let channels = usize::from(info.channels);
    file.seek(SeekFrom::Start(
        info.data_offset + start * info.frame_bytes(),
    ))?;
    let total = frames as usize * channels;
    let mut out = Vec::with_capacity(total);
    // Read in pieces: a long take is never held twice over in memory.
    let mut buf = vec![0u8; 65_536 * bytes_per];
    let mut left = total;
    while left > 0 {
        let n = left.min(buf.len() / bytes_per);
        let piece = &mut buf[..n * bytes_per];
        file.read_exact(piece)?;
        for s in piece.chunks_exact(bytes_per) {
            out.push(match (info.float, bytes_per) {
                (true, _) => f32::from_le_bytes([s[0], s[1], s[2], s[3]]),
                (false, 2) => f32::from(i16::from_le_bytes([s[0], s[1]])) / 32_768.0,
                (false, 3) => {
                    let v = i32::from_le_bytes([0, s[0], s[1], s[2]]) >> 8;
                    v as f32 / 8_388_608.0
                }
                (false, _) => i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f32 / 2_147_483_648.0,
            });
        }
        left -= n;
    }
    Ok(out)
}

/// Opens `path` and reads its header.
pub fn open(path: &Path) -> io::Result<(File, WavInfo)> {
    let mut file = File::open(path)?;
    let info = read_info(&mut file)?;
    Ok((file, info))
}

/// A whole WAV of 32 bit floats (tests; the recorder writes its own way).
pub fn write_f32(
    out: &mut impl Write,
    sample_rate: u32,
    channels: u16,
    samples: &[f32],
) -> io::Result<()> {
    out.write_all(&header_f32(
        sample_rate,
        channels,
        samples.len() as u64 / u64::from(channels.max(1)),
    ))?;
    for s in samples {
        out.write_all(&s.to_le_bytes())?;
    }
    Ok(())
}

/// Bytes of a header written here.
pub const HEADER: usize = 44;
/// Bytes of a 24-bit sample.
pub const PCM24: usize = 3;

/// The header of a 32-bit float WAV of `frames` frames (the data follows
/// it).
pub fn header_f32(sample_rate: u32, channels: u16, frames: u64) -> [u8; HEADER] {
    header(FLOAT, 32, sample_rate, channels, frames)
}

/// The header of a 24-bit WAV (#303); a take rewrites it as it grows
/// (D6-2).
pub fn header_pcm24(sample_rate: u32, channels: u16, frames: u64) -> [u8; HEADER] {
    header(PCM, 24, sample_rate, channels, frames)
}

/// The header of a 16-bit WAV (#328).
pub fn header_pcm16(sample_rate: u32, channels: u16, frames: u64) -> [u8; HEADER] {
    header(PCM, 16, sample_rate, channels, frames)
}

/// Sizes past 4 GiB are kept at the most a header can say. A data chunk of
/// an odd length is followed by one zero byte, which only `RIFF` counts.
fn header(tag: u16, bits: u16, sample_rate: u32, channels: u16, frames: u64) -> [u8; HEADER] {
    let frame = channels * (bits / 8);
    let data = (frames * u64::from(frame)).min(u64::from(u32::MAX - 37)) as u32;
    let mut head = Vec::with_capacity(HEADER);
    head.extend_from_slice(b"RIFF");
    head.extend_from_slice(&(36 + data + data % 2).to_le_bytes());
    head.extend_from_slice(b"WAVEfmt ");
    head.extend_from_slice(&16u32.to_le_bytes());
    head.extend_from_slice(&tag.to_le_bytes());
    head.extend_from_slice(&channels.to_le_bytes());
    head.extend_from_slice(&sample_rate.to_le_bytes());
    head.extend_from_slice(&(sample_rate * u32::from(frame)).to_le_bytes());
    head.extend_from_slice(&frame.to_le_bytes());
    head.extend_from_slice(&bits.to_le_bytes());
    head.extend_from_slice(b"data");
    head.extend_from_slice(&data.to_le_bytes());
    head.try_into().expect("44 bytes")
}

/// A sample as 24-bit little endian: what is out of range stops at its end,
/// a NaN is silence.
pub fn pcm24(v: f32) -> [u8; PCM24] {
    let b = int24(v).to_le_bytes();
    [b[0], b[1], b[2]]
}

/// A sample as a 24-bit whole number.
pub fn int24(v: f32) -> i32 {
    // Clamped as f64: f32 has no 8 388 607 / 8 388 608 to clamp to.
    let v = (f64::from(v) * 8_388_608.0).round();
    v.clamp(-8_388_608.0, 8_388_607.0) as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// A WAV with `format` tag, `bits`, and the raw sample bytes, plus an
    /// extra chunk before the data.
    fn wav(tag: u16, channels: u16, bits: u16, data: &[u8], extensible: bool) -> Vec<u8> {
        let mut fmt = Vec::new();
        fmt.extend_from_slice(&(if extensible { EXTENSIBLE } else { tag }).to_le_bytes());
        fmt.extend_from_slice(&channels.to_le_bytes());
        fmt.extend_from_slice(&44_100u32.to_le_bytes());
        fmt.extend_from_slice(&(44_100 * u32::from(channels) * u32::from(bits / 8)).to_le_bytes());
        fmt.extend_from_slice(&(channels * bits / 8).to_le_bytes());
        fmt.extend_from_slice(&bits.to_le_bytes());
        if extensible {
            fmt.extend_from_slice(&22u16.to_le_bytes());
            fmt.extend_from_slice(&bits.to_le_bytes());
            fmt.extend_from_slice(&3u32.to_le_bytes());
            fmt.extend_from_slice(&tag.to_le_bytes());
            fmt.extend_from_slice(&[0u8; 14]);
        }
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF\0\0\0\0WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&(fmt.len() as u32).to_le_bytes());
        out.extend_from_slice(&fmt);
        // An odd-sized chunk to skip (padded to even).
        out.extend_from_slice(b"LIST\x03\0\0\0abc\0");
        out.extend_from_slice(b"data");
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(data);
        out
    }

    fn read_all(bytes: Vec<u8>) -> (WavInfo, Vec<f32>) {
        let mut c = Cursor::new(bytes);
        let info = read_info(&mut c).unwrap();
        let frames = read_frames(&mut c, &info, 0, u64::MAX).unwrap();
        (info, frames)
    }

    #[test]
    fn reads_every_sample_format() {
        let (info, s) = read_all(wav(PCM, 1, 16, &[0, 0x40, 0, 0xC0], false));
        assert_eq!(
            (info.channels, info.frames, info.sample_rate),
            (1, 2, 44_100)
        );
        assert_eq!(s, [0.5, -0.5]);

        let (_, s) = read_all(wav(PCM, 1, 24, &[0, 0, 0x40, 0, 0, 0xC0], false));
        assert_eq!(s, [0.5, -0.5]);

        let (_, s) = read_all(wav(PCM, 1, 32, &[0, 0, 0, 0x40], false));
        assert_eq!(s, [0.5]);

        let mut f = Vec::new();
        for v in [0.25f32, -1.0] {
            f.extend_from_slice(&v.to_le_bytes());
        }
        let (info, s) = read_all(wav(FLOAT, 2, 32, &f, true));
        assert!(info.float);
        assert_eq!((info.channels, info.frames), (2, 1));
        assert_eq!(s, [0.25, -1.0]);
    }

    #[test]
    fn reads_a_range_and_a_file_cut_short() {
        let mut data = Vec::new();
        for v in 0i16..10 {
            data.extend_from_slice(&(v * 1000).to_le_bytes());
        }
        let mut bytes = wav(PCM, 1, 16, &data, false);
        let mut c = Cursor::new(bytes.clone());
        let info = read_info(&mut c).unwrap();
        let s = read_frames(&mut c, &info, 3, 2).unwrap();
        assert_eq!(s, [3000.0 / 32_768.0, 4000.0 / 32_768.0]);
        assert_eq!(read_frames(&mut c, &info, 8, 99).unwrap().len(), 2);
        assert!(read_frames(&mut c, &info, 50, 5).unwrap().is_empty());

        // Cut in the middle of the last frame: only whole frames count.
        bytes.truncate(bytes.len() - 5);
        let (info, s) = read_all(bytes);
        assert_eq!(info.frames, 7);
        assert_eq!(s.len(), 7);
    }

    #[test]
    fn refuses_what_it_cannot_read() {
        for bytes in [
            b"RIFX....WAVE".to_vec(),
            b"RIFF\0\0\0\0WAVE".to_vec(),
            wav(PCM, 1, 8, &[0, 0], false),
            wav(FLOAT, 1, 64, &[0; 8], false),
            wav(2, 1, 16, &[0, 0], false),
            wav(PCM, 0, 16, &[0, 0], false),
        ] {
            assert!(read_info(&mut Cursor::new(bytes)).is_err());
        }
    }

    #[test]
    fn writes_what_it_reads() {
        let mut out = Vec::new();
        write_f32(&mut out, 48_000, 2, &[0.1, -0.2, 0.3, -0.4]).unwrap();
        let (info, s) = read_all(out);
        assert_eq!(
            (info.sample_rate, info.channels, info.frames),
            (48_000, 2, 2)
        );
        assert_eq!(s, [0.1, -0.2, 0.3, -0.4]);
    }

    #[test]
    fn writes_24_bits_and_stops_at_their_ends() {
        let samples = [0.5, -0.25, 1.0, -1.0, 3.0, -3.0, f32::NAN];
        let mut out = header_pcm24(44_100, 1, 7).to_vec();
        out.extend(samples.iter().flat_map(|&v| pcm24(v)));
        // 21 bytes of data and the byte that makes them even.
        assert_eq!(out[4..8], (36u32 + 22).to_le_bytes());
        assert_eq!(out[40..44], 21u32.to_le_bytes());
        let (info, s) = read_all(out);
        assert_eq!(
            (info.sample_rate, info.channels, info.frames),
            (44_100, 1, 7)
        );
        let top = 8_388_607.0 / 8_388_608.0;
        assert_eq!(s, [0.5, -0.25, top, -1.0, top, -1.0, 0.0]);
    }
}
