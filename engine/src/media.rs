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

    use windows::Win32::Foundation::{E_INVALIDARG, E_POINTER};
    use windows::Win32::Media::MediaFoundation::*;
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    use windows::core::{HSTRING, Interface, Result};

    use super::Codec;

    /// Silence after an MP3's end (6 of its frames). The encoder ends without
    /// giving out what it still holds: up to 3 460 frames were missing
    /// (measured, 128–320 kbps), and the song sounds 1 201 late in the file.
    const MP3_TAIL: usize = 6 * 1_152;

    /// A COM apartment on this thread, if it was given one here.
    struct Apartment(bool);

    impl Apartment {
        fn new() -> Self {
            // SAFETY: undone by the drop, on the same thread. A thread that
            // is another kind of apartment already is left as it is.
            Self(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok())
        }
    }

    impl Drop for Apartment {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: see `new`.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// Media Foundation, started on this thread. Dropped after everything
    /// made with it, and never sent to another (what holds it holds COM
    /// objects).
    struct Started {
        _apartment: Apartment,
    }

    impl Started {
        fn new() -> Result<Self> {
            let apartment = Apartment::new();
            // SAFETY: once it started, undone by the drop.
            unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL)? };
            Ok(Self {
                _apartment: apartment,
            })
        }
    }

    impl Drop for Started {
        fn drop(&mut self) {
            // SAFETY: it was started; the apartment is left after this.
            unsafe {
                let _ = MFShutdown();
            }
        }
    }

    /// With the system's own number, so that a full disk is known as one.
    fn io_error(e: windows::core::Error) -> io::Error {
        let code = e.code().0 as u32;
        // HRESULT_FROM_WIN32.
        if code >> 16 == 0x8007 {
            io::Error::from_raw_os_error((code & 0xFFFF) as i32)
        } else {
            io::Error::other(e.to_string())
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
            let _started = Started::new()?;
            // Let go of before Media Foundation is shut down.
            let offered = output_type(codec, kbps, rate)?.is_some();
            Ok::<_, windows::core::Error>(offered)
        };
        std::thread::spawn(move || ask().unwrap_or(false))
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

    /// The file, ready for 16-bit stereo.
    fn open(
        path: &Path,
        codec: Codec,
        output: &IMFMediaType,
        rate: u32,
    ) -> Result<(IMFSinkWriter, u32)> {
        let container = match codec {
            Codec::Mp3 => MFTranscodeContainerType_MP3,
            Codec::Aac => MFTranscodeContainerType_MPEG4,
        };
        // SAFETY: Media Foundation runs (the caller holds a `Started`, and
        // lets go of it after everything made here).
        unsafe {
            let mut attributes = None;
            MFCreateAttributes(&mut attributes, 1)?;
            let attributes = attributes.ok_or(E_POINTER)?;
            attributes.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &container)?;
            // Opened as a file: a URL would read `#` and `%` its own way.
            let file = MFCreateFile(
                MF_ACCESSMODE_READWRITE,
                MF_OPENMODE_DELETE_IF_EXIST,
                MF_FILEFLAGS_NONE,
                &HSTRING::from(path),
            )?;
            let writer = MFCreateSinkWriterFromURL(None, &file, &attributes)?;
            let stream = writer.AddStream(output)?;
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
            Ok((writer, stream))
        }
    }

    impl Encoder {
        /// Writes over `path`, whatever its extension.
        pub fn create(path: &Path, codec: Codec, kbps: u32, rate: u32) -> io::Result<Self> {
            let started = Started::new().map_err(io_error)?;
            let output = output_type(codec, kbps, rate).map_err(io_error)?;
            let output = output.ok_or(io::ErrorKind::Unsupported)?;
            let (writer, stream) = open(path, codec, &output, rate).map_err(io_error)?;
            Ok(Self {
                writer,
                stream,
                codec,
                rate,
                frames: 0,
                _started: started,
            })
        }

        /// In 100 ns.
        fn time(&self, frames: u64) -> i64 {
            (u128::from(frames) * 10_000_000 / u128::from(self.rate)) as i64
        }

        /// Left, right, left, …
        pub fn write(&mut self, samples: &[i16]) -> io::Result<()> {
            if samples.is_empty() {
                return Ok(());
            }
            self.put(samples).map_err(io_error)
        }

        fn put(&mut self, samples: &[i16]) -> Result<()> {
            let bytes = size_of_val(samples);
            let size = u32::try_from(bytes).map_err(|_| E_INVALIDARG)?;
            let end = self.frames + samples.len() as u64 / 2;
            // SAFETY: the buffer holds `bytes`, and is written between its
            // lock and unlock only.
            unsafe {
                let buffer = MFCreateMemoryBuffer(size)?;
                let mut to = std::ptr::null_mut();
                buffer.Lock(&mut to, None, None)?;
                std::ptr::copy_nonoverlapping(samples.as_ptr().cast(), to, bytes);
                buffer.Unlock()?;
                buffer.SetCurrentLength(size)?;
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
            unsafe { self.writer.Finalize() }.map_err(io_error)
        }
    }

    #[test]
    fn a_full_disk_is_known_as_one() {
        use windows::core::HRESULT;
        let of = |code: u32| io_error(HRESULT(code as i32).into()).kind();
        // ERROR_DISK_FULL, then a fault of Media Foundation's own.
        assert_eq!(of(0x8007_0070), io::ErrorKind::StorageFull);
        assert_eq!(of(0xC00D_36B4), io::ErrorKind::Other);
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
