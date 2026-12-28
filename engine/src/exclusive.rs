//! An input opened in WASAPI's exclusive mode (#257,
//! docs/multichannel-input-design.md §2): every channel of an interface
//! that shared mode shows as two (a ZOOM L-12: 14). cpal has no exclusive
//! mode, so this talks to WASAPI itself, for the input only.
//!
//! - [`Exclusive::open`] opens it on a thread of its own, which then reads
//!   it into the same [`Splitter`](crate::input::Splitter) a shared input
//!   uses. Opening may take a second (another app that has the input in
//!   shared mode is put out first), so the main loop asks
//!   [`Exclusive::answer`] and never waits.
//! - Dropped, it stops the thread and waits until the device is let go of,
//!   or opening it again would find it in use by ourselves.
//! - [`offer`] = the channels and rate a device gives this way, for the
//!   settings.
//!
//! Only on Windows with the `device` feature; elsewhere opening fails.

use std::sync::Arc;
use std::sync::mpsc;
use std::thread::JoinHandle;
use std::time::Duration;

use crate::input::{InputControls, InputFault, InputInfo};
use crate::mix::Shared;

#[cfg(all(feature = "device", windows))]
use wasapi as imp;

#[cfg(not(all(feature = "device", windows)))]
mod imp {
    use super::*;

    pub struct Stop;
    impl Stop {
        pub fn new() -> Self {
            Self
        }
        pub fn set(&self) {}
    }
    pub fn run(
        _: Option<String>,
        _: Duration,
        _: Arc<Shared>,
        _: Arc<Stop>,
        answer: mpsc::Sender<Opened>,
    ) {
        let _ = answer.send(Err(InputFault::Unsupported));
    }
}

/// What opening gave.
pub type Opened = Result<(InputInfo, InputControls), InputFault>;

/// An exclusive input: opening, then open.
pub struct Exclusive {
    stop: Arc<imp::Stop>,
    thread: Option<JoinHandle<()>>,
    answer: mpsc::Receiver<Opened>,
}

impl Exclusive {
    /// Opens the input with cpal's id `input` (none = the default one; one
    /// that is not there fails, another is never taken instead). While
    /// another app uses it, it is tried again for `patience`. `after` = an
    /// earlier one still letting go of its device.
    pub fn open(
        input: Option<String>,
        patience: Duration,
        shared: Arc<Shared>,
        after: Option<JoinHandle<()>>,
    ) -> Self {
        let (tx, answer) = mpsc::channel();
        let stop = Arc::new(imp::Stop::new());
        let theirs = stop.clone();
        let thread = std::thread::spawn(move || {
            if let Some(after) = after {
                let _ = after.join();
            }
            imp::run(input, patience, shared, theirs, tx);
        });
        Self {
            stop,
            thread: Some(thread),
            answer,
        }
    }

    /// What opening gave, once.
    pub fn answer(&self) -> Option<Opened> {
        match self.answer.try_recv() {
            Ok(opened) => Some(opened),
            Err(mpsc::TryRecvError::Empty) => None,
            Err(mpsc::TryRecvError::Disconnected) => {
                Some(Err(InputFault::Other("the input's thread ended".into())))
            }
        }
    }

    /// Stops it without waiting; the thread to give the next [`open`]
    /// (or to join).
    ///
    /// [`open`]: Exclusive::open
    pub fn leave(mut self) -> Option<JoinHandle<()>> {
        self.stop.set();
        self.thread.take()
    }
}

impl Drop for Exclusive {
    fn drop(&mut self) {
        self.stop.set();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// How samples lie in the device's packets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sample {
    /// 32 bits (also 24 valid ones at the top).
    I32,
    /// 24 bits in 3 bytes.
    I24,
    I16,
}

impl Sample {
    pub const fn bytes(self) -> usize {
        match self {
            Self::I32 => 4,
            Self::I24 => 3,
            Self::I16 => 2,
        }
    }

    /// The `i`-th sample of a packet's bytes (0 past its end).
    pub fn read(self, packet: &[u8], i: usize) -> f32 {
        let n = self.bytes();
        let Some(b) = packet.get(i * n..(i + 1) * n) else {
            return 0.0;
        };
        // At the top of 32 bits, whatever the width.
        let v = match self {
            Self::I32 => i32::from_le_bytes([b[0], b[1], b[2], b[3]]),
            Self::I24 => i32::from_le_bytes([0, b[0], b[1], b[2]]),
            Self::I16 => i32::from_le_bytes([0, 0, b[0], b[1]]),
        };
        v as f32 / 2_147_483_648.0
    }
}

/// When a packet's last frame was captured, on the clock that says `now_ns`
/// now: `first_100ns` = when its first one was, `counter_100ns` = the
/// performance counter now. None when that would be before the clock began.
#[cfg_attr(not(all(feature = "device", windows)), allow(dead_code))]
fn captured_ns(
    first_100ns: u64,
    counter_100ns: u64,
    now_ns: u64,
    frames: usize,
    rate: u32,
) -> Option<u64> {
    let before = counter_100ns.checked_sub(first_100ns)?.checked_mul(100)?;
    let first = now_ns.checked_sub(before)?;
    Some(first + frames as u64 * 1_000_000_000 / u64::from(rate.max(1)))
}

/// `{channels, sampleRate}` in exclusive mode of the input with cpal's id
/// `input`, whose shared rate is `rate`; none when it has no such mode.
/// Asked once per device and rate (it is asked for often, also while the
/// device is in use).
#[cfg(all(feature = "device", windows))]
pub fn offer(input: &str, rate: u32) -> Option<(u16, u32)> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    type Known = HashMap<(String, u32), Option<(u16, u32)>>;
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let key = (input.to_string(), rate);
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let known = known.get_or_insert_default();
    if let Some(offer) = known.get(&key) {
        return *offer;
    }
    // A device that could not be asked is asked again next time.
    let offer = wasapi::offer(input).ok()?;
    known.insert(key, offer);
    offer
}

#[cfg(not(all(feature = "device", windows)))]
pub fn offer(_input: &str, _rate: u32) -> Option<(u16, u32)> {
    None
}

#[cfg(all(feature = "device", windows))]
mod wasapi {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Foundation::{
        CloseHandle, HANDLE, S_OK, WAIT_EVENT, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Media::Audio::{
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR,
        AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED, AUDCLNT_E_DEVICE_IN_USE, AUDCLNT_E_DEVICE_INVALIDATED,
        AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED, AUDCLNT_SHAREMODE_EXCLUSIVE,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK, IAudioCaptureClient, IAudioClient, IMMDevice,
        IMMDeviceEnumerator, MMDeviceEnumerator, WAVE_FORMAT_PCM, WAVEFORMATEX,
        WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0, eCapture, eConsole,
    };
    use windows::Win32::Media::KernelStreaming::WAVE_FORMAT_EXTENSIBLE;
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize, STGM_READ,
    };
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    use windows::Win32::System::Threading::{
        AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW, SetEvent,
        WaitForMultipleObjects, WaitForSingleObject,
    };
    use windows::core::{GUID, HSTRING, w};

    use super::{Opened, Sample, captured_ns};
    use crate::input::{InputFault, InputInfo, Splitter, splitter};
    use crate::mix::Shared;

    /// Channels asked for at most.
    const MAX_CHANNELS: u16 = 32;
    /// The buffer asked for (100 ns): 10 ms, as shared mode's.
    const PERIOD: i64 = 100_000;
    /// Between two tries while another app has the input.
    const TRY_EVERY_MS: u32 = 50;
    /// An open input that gives nothing for this long went away.
    const SILENT_MS: u32 = 1_000;

    const PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    impl From<windows::core::Error> for InputFault {
        fn from(e: windows::core::Error) -> Self {
            match e.code() {
                AUDCLNT_E_DEVICE_IN_USE => Self::InUse,
                AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED => Self::NotAllowed,
                AUDCLNT_E_DEVICE_INVALIDATED => Self::Absent,
                _ => Self::Other(e.to_string()),
            }
        }
    }

    /// An event, closed with it.
    struct Event(HANDLE);

    // SAFETY: an event's handle may be used from any thread.
    unsafe impl Send for Event {}
    unsafe impl Sync for Event {}

    impl Drop for Event {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: nobody else has the handle now.
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    /// An event the main thread stops the input's thread with.
    pub struct Stop(Event);

    impl Stop {
        /// Without an event (Windows gave none) the thread never opens.
        pub fn new() -> Self {
            // SAFETY: a plain call; stays signalled once set.
            Self(Event(
                unsafe { CreateEventW(None, true, false, None) }.unwrap_or_default(),
            ))
        }

        pub fn set(&self) {
            if !self.0.0.is_invalid() {
                // SAFETY: the handle lives as long as self.
                let _ = unsafe { SetEvent(self.0.0) };
            }
        }

        /// Waits; true once stopped.
        fn within(&self, ms: u32) -> bool {
            // SAFETY: as above.
            unsafe { WaitForSingleObject(self.0.0, ms) != WAIT_TIMEOUT }
        }
    }

    /// COM on this thread for as long as it lives (when it was not already
    /// there in another way, which works as well).
    struct Com(bool);

    impl Com {
        fn new() -> Self {
            // SAFETY: paired with the CoUninitialize below on this thread.
            Self(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok())
        }
    }

    impl Drop for Com {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: this thread's CoInitializeEx succeeded.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// How a device is opened.
    #[derive(Clone, Copy)]
    struct Shape {
        format: WAVEFORMATEXTENSIBLE,
        channels: u16,
        rate: u32,
        sample: Sample,
    }

    impl Shape {
        /// The whole format as WASAPI takes it (it reads on after the first
        /// part of an extensible one).
        fn format(&self) -> *const WAVEFORMATEX {
            (&raw const self.format).cast()
        }
    }

    fn shape(
        channels: u16,
        rate: u32,
        (bits, valid, sample): (u16, u16, Sample),
        mask: u32,
        extensible: bool,
    ) -> Shape {
        let align = channels * bits / 8;
        Shape {
            format: WAVEFORMATEXTENSIBLE {
                Format: WAVEFORMATEX {
                    wFormatTag: if extensible {
                        WAVE_FORMAT_EXTENSIBLE as u16
                    } else {
                        WAVE_FORMAT_PCM as u16
                    },
                    nChannels: channels,
                    nSamplesPerSec: rate,
                    nAvgBytesPerSec: rate * u32::from(align),
                    nBlockAlign: align,
                    wBitsPerSample: bits,
                    cbSize: if extensible { 22 } else { 0 },
                },
                Samples: WAVEFORMATEXTENSIBLE_0 {
                    wValidBitsPerSample: valid,
                },
                dwChannelMask: mask,
                SubFormat: PCM,
            },
            channels,
            rate,
            sample,
        }
    }

    /// The widths tried, the best first: (bits, valid ones, how to read).
    const WIDTHS: [(u16, u16, Sample); 4] = [
        (32, 32, Sample::I32),
        (32, 24, Sample::I32),
        (24, 24, Sample::I24),
        (16, 16, Sample::I16),
    ];

    /// The shape with the most channels at the mixer's rate, else at a
    /// usual one; none = the device has no exclusive mode we can read.
    fn find(client: &IAudioClient) -> Result<Option<Shape>, InputFault> {
        // SAFETY: the format is the host's until CoTaskMemFree, copied here.
        let mixer = unsafe {
            let format = client.GetMixFormat()?;
            let rate = (*format).nSamplesPerSec;
            CoTaskMemFree(Some(format.cast()));
            rate
        };
        let mut rates = vec![mixer];
        rates.extend([48_000, 44_100, 96_000].iter().filter(|r| **r != mixer));
        for rate in rates {
            for channels in (1..=MAX_CHANNELS).rev() {
                // No places named (the L-12 takes only this), then the
                // usual ones; plain PCM for one or two channels.
                let masks: &[(u32, bool)] = match channels {
                    1 => &[(0, true), (4, true), (0, false)],
                    2 => &[(0, true), (3, true), (0, false)],
                    _ => &[(0, true), (u32::MAX, true)],
                };
                for width in WIDTHS {
                    for &(mask, extensible) in masks {
                        let mask = if mask == u32::MAX {
                            u32::MAX >> (32 - u32::from(channels))
                        } else {
                            mask
                        };
                        let s = shape(channels, rate, width, mask, extensible);
                        // SAFETY: the format lives through the call.
                        let answer = unsafe {
                            client.IsFormatSupported(AUDCLNT_SHAREMODE_EXCLUSIVE, s.format(), None)
                        };
                        if answer == S_OK {
                            return Ok(Some(s));
                        }
                        // Not about this format: the others need no asking.
                        if [
                            AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED,
                            AUDCLNT_E_DEVICE_INVALIDATED,
                            AUDCLNT_E_DEVICE_IN_USE,
                        ]
                        .contains(&answer)
                        {
                            return Err(windows::core::Error::from(answer).into());
                        }
                    }
                }
            }
        }
        Ok(None)
    }

    /// The input with cpal's id, or the default one.
    fn device(input: Option<&str>) -> Result<IMMDevice, InputFault> {
        // SAFETY: COM is there (`Com`); plain calls.
        unsafe {
            let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let device = match input {
                Some(id) => all.GetDevice(&HSTRING::from(id.strip_prefix("wasapi:").unwrap_or(id))),
                None => all.GetDefaultAudioEndpoint(eCapture, eConsole),
            };
            device.map_err(|_| InputFault::Absent)
        }
    }

    fn client(device: &IMMDevice) -> Result<IAudioClient, InputFault> {
        // An unplugged one is still known by its id but cannot be activated.
        // SAFETY: a plain COM call.
        unsafe { device.Activate(CLSCTX_ALL, None) }.map_err(|_| InputFault::Absent)
    }

    /// See [`super::offer`].
    pub fn offer(input: &str) -> Result<Option<(u16, u32)>, InputFault> {
        let _com = Com::new();
        match find(&client(&device(Some(input))?)?) {
            Ok(shape) => Ok(shape.map(|s| (s.channels, s.rate))),
            Err(InputFault::NotAllowed) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The device open and started, its event said with every packet.
    /// Dropped in this order: the event last, after the client that sets it.
    struct Line {
        capture: IAudioCaptureClient,
        client: IAudioClient,
        shape: Shape,
        ready: Event,
    }

    impl Drop for Line {
        fn drop(&mut self) {
            // SAFETY: the client is ours.
            unsafe {
                let _ = self.client.Stop();
                let _ = self.client.Reset();
            }
        }
    }

    /// One try.
    fn open(device: &IMMDevice) -> Result<Line, InputFault> {
        let mut client = self::client(device)?;
        let shape = find(&client)?.ok_or(InputFault::Unsupported)?;
        let format = shape.format();
        let initialize = |client: &IAudioClient, period: i64| {
            // SAFETY: the format lives until the end of `open`.
            unsafe {
                client.Initialize(
                    AUDCLNT_SHAREMODE_EXCLUSIVE,
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    period,
                    period,
                    format,
                    None,
                )
            }
        };
        let mut shortest = 0;
        // SAFETY: writes one integer. Unknown = 10 ms is tried.
        let _ = unsafe { client.GetDevicePeriod(None, Some(&mut shortest)) };
        if let Err(e) = initialize(&client, PERIOD.max(shortest)) {
            if e.code() != AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED {
                return Err(e.into());
            }
            // It says the length it wants: asked again with that one.
            // SAFETY: allowed after this very failure.
            let frames = unsafe { client.GetBufferSize() }?;
            let period = (f64::from(frames) * 1e7 / f64::from(shape.rate) + 0.5) as i64;
            // The device is let go of before it is asked for again.
            drop(client);
            client = self::client(device)?;
            initialize(&client, period)?;
        }
        // SAFETY: the client is initialized; the event outlives its use
        // (closed with Line, or here when a call fails).
        unsafe {
            let capture: IAudioCaptureClient = client.GetService()?;
            let ready = Event(CreateEventW(None, false, false, None)?);
            let line = Line {
                capture,
                client,
                shape,
                ready,
            };
            line.client.SetEventHandle(line.ready.0)?;
            line.client.Start()?;
            Ok(line)
        }
    }

    /// The performance counter in 100 ns, as WASAPI counts.
    fn counter_100ns() -> Option<u64> {
        let (mut count, mut frequency) = (0i64, 0i64);
        // SAFETY: both write one integer.
        unsafe {
            QueryPerformanceCounter(&mut count).ok()?;
            QueryPerformanceFrequency(&mut frequency).ok()?;
        }
        (frequency > 0).then(|| (count as i128 * 10_000_000 / i128::from(frequency)) as u64)
    }

    /// Takes the packet the event said: exactly one per event, as WASAPI
    /// asks here (asked again, it gives the same frames twice). False when
    /// there was none; an error = the device went away.
    fn read(line: &Line, split: &mut Splitter, shared: &Shared) -> windows::core::Result<bool> {
        let (channels, rate) = (usize::from(line.shape.channels), line.shape.rate);
        let sample = line.shape.sample;
        let (mut data, mut frames, mut flags, mut first) = (std::ptr::null_mut(), 0, 0, 0u64);
        // SAFETY: each writes one value; the packet stays ours until
        // ReleaseBuffer.
        unsafe {
            line.capture
                .GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut first))?;
        }
        // Nothing: not released.
        if frames == 0 {
            return Ok(false);
        }
        let now = shared.now_ns();
        let count = frames as usize;
        let flag = |f: i32| flags & f as u32 != 0;
        let captured = if flag(AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0) {
            None
        } else {
            counter_100ns().and_then(|counter| captured_ns(first, counter, now, count, rate))
        };
        let bytes = if data.is_null() || flag(AUDCLNT_BUFFERFLAGS_SILENT.0) {
            &[]
        } else {
            // SAFETY: the packet is `frames` frames of the format it was
            // opened with.
            unsafe { std::slice::from_raw_parts(data, count * channels * sample.bytes()) }
        };
        split.packet(count, |i| sample.read(bytes, i), now, captured);
        // SAFETY: the packet read above; `bytes` is not used after.
        unsafe { line.capture.ReleaseBuffer(frames)? };
        Ok(true)
    }

    /// The input's thread: opens it, answers, reads until stopped or the
    /// device goes away.
    pub fn run(
        input: Option<String>,
        patience: Duration,
        shared: Arc<Shared>,
        stop: Arc<Stop>,
        answer: mpsc::Sender<Opened>,
    ) {
        if stop.0.0.is_invalid() {
            let _ = answer.send(Err(InputFault::Other("no event to stop with".into())));
            return;
        }
        let _com = Com::new();
        let since = Instant::now();
        let opened = loop {
            if stop.within(0) {
                return;
            }
            match device(input.as_deref()).and_then(|d| Ok((open(&d)?, d))) {
                Err(InputFault::InUse) if since.elapsed() < patience => {
                    if stop.within(TRY_EVERY_MS) {
                        return;
                    }
                }
                done => break done,
            }
        };
        let (line, device) = match opened {
            Ok(opened) => opened,
            Err(why) => {
                let _ = answer.send(Err(why));
                return;
            }
        };
        // SAFETY: plain COM calls; the id is freed after it was copied.
        let (name, id) = unsafe {
            let name = device
                .OpenPropertyStore(STGM_READ)
                .and_then(|p| p.GetValue(&PKEY_Device_FriendlyName))
                .map(|v| v.to_string())
                .unwrap_or_else(|_| "?".into());
            let id = device.GetId().ok().map(|id| {
                let text = id.to_string().unwrap_or_default();
                CoTaskMemFree(Some(id.0.cast()));
                format!("wasapi:{text}")
            });
            (name, id)
        };
        // Given up meanwhile: another input may be the one now.
        if stop.within(0) {
            return;
        }
        shared.input_lost.store(false, Ordering::Relaxed);
        let (controls, mut split) = splitter(line.shape.channels, shared.clone());
        let info = InputInfo {
            device: name,
            input_id: id,
            sample_rate: line.shape.rate,
            channels: line.shape.channels,
            fallback: false,
            exclusive: true,
        };
        if answer.send(Ok((info, controls))).is_err() {
            return;
        }
        let mut task = 0;
        // SAFETY: the name and the index live through the call.
        let priority = unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task) };
        let waits = [stop.0.0, line.ready.0];
        const PACKET: WAIT_EVENT = WAIT_EVENT(WAIT_OBJECT_0.0 + 1);
        let mut heard = Instant::now();
        loop {
            // SAFETY: both events live here.
            let woken = unsafe { WaitForMultipleObjects(&waits, false, SILENT_MS) };
            if woken == WAIT_OBJECT_0 {
                break;
            }
            let packet = match woken {
                PACKET => read(&line, &mut split, &shared),
                WAIT_TIMEOUT => Ok(false),
                _ => Err(windows::core::Error::from_thread()),
            };
            match packet {
                Ok(true) => heard = Instant::now(),
                Ok(false) if heard.elapsed() < Duration::from_millis(u64::from(SILENT_MS)) => {}
                gone => {
                    if let Err(e) = gone {
                        eprintln!("ice-engine: input: {e}");
                    }
                    shared.input_lost.store(true, Ordering::Relaxed);
                    break;
                }
            }
        }
        if let Ok(priority) = priority {
            // SAFETY: this thread's own.
            let _ = unsafe { AvRevertMmThreadCharacteristics(priority) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_of_every_width_are_read() {
        let half = 0.5f32;
        assert_eq!(Sample::I32.read(&[0, 0, 0, 0x40], 0), half);
        assert_eq!(Sample::I24.read(&[9, 9, 9, 0, 0, 0xC0], 1), -half);
        assert_eq!(Sample::I16.read(&[0, 0x40, 0, 0x80], 0), half);
        assert_eq!(Sample::I16.read(&[0, 0x40, 0, 0x80], 1), -1.0);
        // A silent packet has no bytes.
        assert_eq!(Sample::I32.read(&[], 3), 0.0);
    }

    #[test]
    fn a_packet_is_stamped_at_its_last_frame() {
        // Its first frame 12 ms ago, 10 ms long: the last one 2 ms ago.
        let now = 5_000_000_000;
        assert_eq!(
            captured_ns(1_000_000, 1_120_000, now, 480, 48_000),
            Some(now - 2_000_000)
        );
        // A time in the future or before the clock began is none.
        assert_eq!(captured_ns(2, 1, now, 480, 48_000), None);
        assert_eq!(captured_ns(0, 1_000_000, 5, 480, 48_000), None);
    }
}
