//! MP3 and AAC files by the encoders Windows has (Media Foundation, #328,
//! docs/export-design.md §4): none of ours to ship. Without the feature
//! `media`, or off Windows, there is no encoder.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    Mp3,
    /// AAC-LC in an MP4 file (`.m4a`).
    Aac,
}

#[cfg(all(windows, feature = "media"))]
pub use windows_media::{Encoder, offers};

#[cfg(all(windows, feature = "media"))]
mod windows_media {
    use std::io;
    use std::path::Path;

    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    use windows::core::{HSTRING, Interface, Result};

    use super::Codec;

    /// Silence after an MP3's end (6 of its frames). The encoder ends without
    /// giving out what it still holds: up to 3 460 frames were missing
    /// (measured, 128–320 kbps), and the song sounds 1 201 late in the file.
    const MP3_TAIL: usize = 6 * 1_152;

    /// Media Foundation, started on this thread.
    struct Started {
        com: bool,
    }

    impl Started {
        fn new() -> Result<Self> {
            // SAFETY: undone by the drop, on the same thread (not `Send`:
            // what holds it holds COM objects). A thread that is another
            // kind of apartment already is left as it is.
            unsafe {
                let com = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
                let started = Self { com };
                MFStartup(MF_VERSION, MFSTARTUP_FULL)?;
                Ok(started)
            }
        }
    }

    impl Drop for Started {
        fn drop(&mut self) {
            // SAFETY: see `new`; shutting down what did not start only fails.
            unsafe {
                let _ = MFShutdown();
                if self.com {
                    CoUninitialize();
                }
            }
        }
    }

    /// The encoder's own description of stereo at `rate` and `kbps`.
    fn output_type(codec: Codec, kbps: u32, rate: u32) -> Result<Option<IMFMediaType>> {
        let subtype = match codec {
            Codec::Mp3 => MFAudioFormat_MP3,
            Codec::Aac => MFAudioFormat_AAC,
        };
        // SAFETY: Media Foundation runs (the callers hold a `Started`).
        unsafe {
            let flags = MFT_ENUM_FLAG_ALL.0 as u32;
            let types = MFTranscodeGetAudioOutputAvailableTypes(&subtype, flags, None)?;
            for i in 0..types.GetElementCount()? {
                let offered: IMFMediaType = types.GetElement(i)?.cast()?;
                let is = |key, value| offered.GetUINT32(key).is_ok_and(|v| v == value);
                if is(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)
                    && is(&MF_MT_AUDIO_NUM_CHANNELS, 2)
                    && is(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, kbps * 125)
                    // Raw packets, as an MP4 file has them (no ADTS).
                    && offered.GetUINT32(&MF_MT_AAC_PAYLOAD_TYPE).unwrap_or(0) == 0
                {
                    return Ok(Some(offered));
                }
            }
        }
        Ok(None)
    }

    /// Whether this PC can write it. Asked on a thread of its own: the
    /// caller's stays as it is for the plugins.
    pub fn offers(codec: Codec, kbps: u32, rate: u32) -> bool {
        let ask = move || {
            let _started = Started::new().ok()?;
            output_type(codec, kbps, rate).ok()?
        };
        std::thread::spawn(move || ask().is_some())
            .join()
            .unwrap_or(false)
    }

    /// One file being written: 16-bit stereo in.
    pub struct Encoder {
        // Let go of before Media Foundation is shut down.
        writer: IMFSinkWriter,
        stream: u32,
        codec: Codec,
        rate: u32,
        frames: u64,
        _started: Started,
    }

    impl Encoder {
        /// Writes over `path`, whatever its extension.
        pub fn create(path: &Path, codec: Codec, kbps: u32, rate: u32) -> io::Result<Self> {
            let started = Started::new()?;
            let output = output_type(codec, kbps, rate)?
                .ok_or_else(|| io::Error::from(io::ErrorKind::Unsupported))?;
            let container = match codec {
                Codec::Mp3 => MFTranscodeContainerType_MP3,
                Codec::Aac => MFTranscodeContainerType_MPEG4,
            };
            // SAFETY: Media Foundation runs until `started` is dropped,
            // after everything made here.
            unsafe {
                let mut attributes = None;
                MFCreateAttributes(&mut attributes, 1)?;
                let attributes = attributes.ok_or(io::ErrorKind::Other)?;
                attributes.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &container)?;
                // Opened as a file: a URL would read `#` and `%` its own way.
                let file = MFCreateFile(
                    MF_ACCESSMODE_READWRITE,
                    MF_OPENMODE_DELETE_IF_EXIST,
                    MF_FILEFLAGS_NONE,
                    &HSTRING::from(path),
                )?;
                let writer = MFCreateSinkWriterFromURL(None, &file, &attributes)?;
                let stream = writer.AddStream(&output)?;
                let input = MFCreateMediaType()?;
                input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
                input.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
                for (key, value) in [
                    (MF_MT_AUDIO_BITS_PER_SAMPLE, 16),
                    (MF_MT_AUDIO_SAMPLES_PER_SECOND, rate),
                    (MF_MT_AUDIO_NUM_CHANNELS, 2),
                    (MF_MT_AUDIO_BLOCK_ALIGNMENT, 4),
                    (MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * 4),
                ] {
                    input.SetUINT32(&key, value)?;
                }
                writer.SetInputMediaType(stream, &input, None)?;
                writer.BeginWriting()?;
                Ok(Self {
                    writer,
                    stream,
                    codec,
                    rate,
                    frames: 0,
                    _started: started,
                })
            }
        }

        /// In 100 ns.
        fn time(&self, frames: u64) -> i64 {
            (u128::from(frames) * 10_000_000 / u128::from(self.rate)) as i64
        }

        /// Left, right, left, …
        pub fn write(&mut self, samples: &[i16]) -> io::Result<()> {
            let bytes = size_of_val(samples);
            let end = self.frames + samples.len() as u64 / 2;
            // SAFETY: the buffer holds `bytes`, and is written between its
            // lock and unlock only.
            unsafe {
                let buffer = MFCreateMemoryBuffer(bytes as u32)?;
                let mut to = std::ptr::null_mut();
                buffer.Lock(&mut to, None, None)?;
                std::ptr::copy_nonoverlapping(samples.as_ptr().cast(), to, bytes);
                buffer.Unlock()?;
                buffer.SetCurrentLength(bytes as u32)?;
                let sample = MFCreateSample()?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(self.time(self.frames))?;
                sample.SetSampleDuration(self.time(end) - self.time(self.frames))?;
                self.writer.WriteSample(self.stream, &sample)?;
            }
            self.frames = end;
            Ok(())
        }

        /// Without it the file is not whole.
        pub fn finish(mut self) -> io::Result<()> {
            if self.codec == Codec::Mp3 {
                self.write(&[0; MP3_TAIL * 2])?;
            }
            // SAFETY: as in `create`.
            unsafe { self.writer.Finalize()? };
            Ok(())
        }
    }
}

#[cfg(not(all(windows, feature = "media")))]
mod none {
    use std::io;
    use std::path::Path;

    use super::Codec;

    pub fn offers(_: Codec, _kbps: u32, _rate: u32) -> bool {
        false
    }

    /// Never made.
    pub enum Encoder {}

    impl Encoder {
        pub fn create(_: &Path, _: Codec, _kbps: u32, _rate: u32) -> io::Result<Self> {
            Err(io::ErrorKind::Unsupported.into())
        }

        pub fn write(&mut self, _: &[i16]) -> io::Result<()> {
            match *self {}
        }

        pub fn finish(self) -> io::Result<()> {
            match self {}
        }
    }
}

#[cfg(not(all(windows, feature = "media")))]
pub use none::{Encoder, offers};
