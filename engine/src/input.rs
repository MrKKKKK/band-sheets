//! The one input stream (D8-1, docs/syncroom-design.md §2), platform-free:
//! the device is opened once with every channel, and its callback's
//! [`Splitter`] shares each packet out to
//!
//! - the capture: the takes or the loopback measurement ([`InputSink`], the
//!   chosen channels at the input's rate, `record`),
//! - live input ([`LiveSink`], up to three channels, `live`),
//! - the level of the captured channels (the loudest), else the device's first
//!   ([`Shared::hold_input`]), and each channel's own
//!   ([`Shared::hold_input_channel`]).
//!
//! The main thread puts them in and takes them out through
//! [`InputControls`] while the stream runs; what leaves comes back through
//! a second ring, so the callback never locks, allocates or frees.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use crate::live::{LIVE_CHANNELS, LiveSink};
use crate::mix::{INPUT_PEAKS, Shared};
use crate::record::InputSink;

/// The input that was opened.
#[derive(Debug, Clone, PartialEq)]
pub struct InputInfo {
    pub device: String,
    pub input_id: Option<String>,
    pub sample_rate: u32,
    pub channels: u16,
    /// The chosen input was not found: the default one is used (never in
    /// exclusive mode).
    pub fallback: bool,
    /// Opened in exclusive mode ([`crate::exclusive`]).
    pub exclusive: bool,
}

/// Why the input cannot be used (#257).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputFault {
    /// Another app has it.
    InUse,
    /// Windows' settings of the device forbid the exclusive mode.
    NotAllowed,
    /// The chosen one is not connected (or there is none).
    Absent,
    /// It has no exclusive mode this engine can read.
    Unsupported,
    /// It has no such channels (from 1).
    NoChannel(Vec<u16>),
    /// `record.stop` came before it was open.
    Cancelled,
    Other(String),
}

impl InputFault {
    /// The word for the app (`data.reason`).
    pub fn reason(&self) -> &'static str {
        match self {
            Self::InUse => "inUse",
            Self::NotAllowed => "notAllowed",
            Self::Absent => "absent",
            Self::Unsupported => "unsupported",
            Self::NoChannel(_) => "noChannel",
            Self::Cancelled => "cancelled",
            Self::Other(_) => "other",
        }
    }
}

impl std::fmt::Display for InputFault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InUse => write!(f, "another app is using the input"),
            Self::NotAllowed => write!(f, "Windows does not allow the exclusive mode here"),
            Self::Absent => write!(f, "the chosen input is not connected"),
            Self::Unsupported => write!(f, "the input has no exclusive mode"),
            Self::NoChannel(channels) => {
                let list: Vec<String> = channels.iter().map(u16::to_string).collect();
                write!(f, "the input has no channel {}", list.join(", "))
            }
            Self::Cancelled => write!(f, "stopped before the input was open"),
            Self::Other(why) => write!(f, "{why}"),
        }
    }
}

/// Changes waiting for the callback at most (one packet takes them all).
const RING: usize = 8;

struct Capture {
    sink: InputSink,
    /// The channels' indexes in the device's frame, in the sink's order.
    indexes: Box<[usize]>,
}

enum Change {
    Capture(Option<Capture>),
    Live(Option<LiveSink>),
}

/// What left the callback, held only to be dropped by the main thread.
#[allow(dead_code)]
enum Left {
    Capture(Capture),
    Live(LiveSink),
}

/// The input's callback side.
pub struct Splitter {
    changes: rtrb::Consumer<Change>,
    left: rtrb::Producer<Left>,
    capture: Option<Capture>,
    live: Option<LiveSink>,
    channels: usize,
    shared: Arc<Shared>,
}

/// The main thread's side.
pub struct InputControls {
    changes: rtrb::Producer<Change>,
    left: rtrb::Consumer<Left>,
}

/// Both sides, for a device giving `channels` samples a frame.
pub fn splitter(channels: u16, shared: Arc<Shared>) -> (InputControls, Splitter) {
    let (changes_tx, changes_rx) = rtrb::RingBuffer::new(RING);
    // A change takes out one at most, and `push` empties this ring first:
    // it holds what a full ring of changes takes out twice over.
    let (left_tx, left_rx) = rtrb::RingBuffer::new(2 * RING);
    shared
        .input_channel_count
        .store(u32::from(channels.max(1)), Ordering::Relaxed);
    (
        InputControls {
            changes: changes_tx,
            left: left_rx,
        },
        Splitter {
            changes: changes_rx,
            left: left_tx,
            capture: None,
            live: None,
            channels: usize::from(channels.max(1)),
            shared,
        },
    )
}

impl InputControls {
    fn push(&mut self, change: Change) -> bool {
        while self.left.pop().is_ok() {}
        self.changes.push(change).is_ok()
    }

    /// Captures the channels at `indexes` into `sink` (made for as many) from
    /// the next packet on. False when the callback has stopped taking changes.
    pub fn capture(&mut self, sink: InputSink, indexes: Box<[usize]>) -> bool {
        self.push(Change::Capture(Some(Capture { sink, indexes })))
    }

    /// Ends the capture and waits until the callback let go of its sink
    /// (nothing more comes into its ring then). False when it did not
    /// within `wait`: the device is gone, close the stream.
    pub fn end_capture(&mut self, wait: Duration) -> bool {
        if !self.push(Change::Capture(None)) {
            return false;
        }
        let until = Instant::now() + wait;
        loop {
            while let Ok(left) = self.left.pop() {
                if matches!(left, Left::Capture(_)) {
                    return true;
                }
            }
            if Instant::now() >= until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Live input from the next packet on (None = off).
    pub fn live(&mut self, sink: Option<LiveSink>) -> bool {
        self.push(Change::Live(sink))
    }
}

impl Splitter {
    fn take_changes(&mut self) {
        while let Ok(change) = self.changes.pop() {
            let left = match change {
                Change::Capture(new) => {
                    std::mem::replace(&mut self.capture, new).map(Left::Capture)
                }
                Change::Live(new) => std::mem::replace(&mut self.live, new).map(Left::Live),
            };
            if let Some(left) = left {
                let _ = self.left.push(left);
            }
        }
    }

    /// One packet of `frames` frames; `sample(i)` = its i-th sample
    /// (interleaved). `callback` and `capture` are its times
    /// ([`InputSink::packet_captured`]).
    pub fn packet(
        &mut self,
        frames: usize,
        sample: impl Fn(usize) -> f32,
        callback: u64,
        capture: Option<u64>,
    ) {
        self.take_changes();
        let channels = self.channels;
        let peak_of =
            |c: usize| (0..frames).fold(0.0f32, |m, f| m.max(sample(f * channels + c).abs()));
        for c in 0..channels.min(INPUT_PEAKS) {
            self.shared.hold_input_channel(c, peak_of(c));
        }
        if let Some(live) = &mut self.live {
            let from = live.channels;
            for f in 0..frames {
                let mut frame = [0.0; LIVE_CHANNELS];
                for (v, c) in frame.iter_mut().zip(from) {
                    if let Some(c) = c.filter(|&c| c < channels) {
                        *v = sample(f * channels + c);
                    }
                }
                live.push(frame);
            }
        }
        match &mut self.capture {
            // The sink tells the level too.
            Some(Capture { sink, indexes }) if indexes.iter().all(|&c| c < channels) => sink
                .packet_captured(
                    frames,
                    |f, c| sample(f * channels + indexes[c]),
                    callback,
                    capture,
                ),
            _ => self.shared.hold_input(peak_of(0)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::live_ring;
    use crate::record::{Collector, input_ring};

    /// A stereo packet: 0.1 left, 0.2 right.
    fn packet(s: &mut Splitter, frames: usize) {
        s.packet(
            frames,
            |i| if i.is_multiple_of(2) { 0.1 } else { 0.2 },
            1,
            None,
        );
    }

    #[test]
    fn a_capture_live_input_and_the_level_share_one_stream() {
        let shared = Arc::new(Shared::default());
        let (mut controls, mut input) = splitter(2, shared.clone());
        // Nobody captures: the first channel's level only.
        packet(&mut input, 480);
        assert_eq!(shared.take_input_peak().0, 0.1);
        assert_eq!(shared.take_input_channels(), [0.1, 0.2]);
        assert_eq!(shared.take_input_channels(), [0.0, 0.0]);
        assert!(!shared.input_flowing.load(Ordering::Relaxed));

        let (live, mut reader) = live_ring(48_000, 48_000, [Some(1), Some(7), None]);
        assert!(controls.live(Some(live)));
        let (sink, source) = input_ring(48_000, 1, shared.clone());
        assert!(controls.capture(sink, Box::new([1])));
        let collector = Collector::start(source, 48_000, 1);
        for _ in 0..10 {
            packet(&mut input, 480);
        }
        assert!(shared.input_flowing.load(Ordering::Relaxed));
        assert_eq!(shared.take_input_peak().0, 0.2, "the captured channel's");
        // The device lacks channel 8: silent.
        let mut out = [[0.0; 3]; 960];
        reader.read(&mut out);
        assert!((out[959][0] - 0.2).abs() < 1e-3 && out[959][1] == 0.0);

        // The capture ends while the live input goes on.
        std::thread::scope(|s| {
            let ending = s.spawn(|| controls.end_capture(Duration::from_secs(5)));
            while !ending.is_finished() {
                packet(&mut input, 48);
                std::thread::sleep(Duration::from_millis(1));
            }
            assert!(ending.join().unwrap());
        });
        packet(&mut input, 480);
        let kept = collector.finish();
        assert!(kept.samples.len() >= 4_800);
        assert!(kept.samples.iter().all(|v| *v == 0.2));
        assert!(reader.held_seconds() > 0.0);
    }

    #[test]
    fn a_callback_that_stopped_is_noticed() {
        let (mut controls, mut input) = splitter(1, Arc::new(Shared::default()));
        let (sink, _source) = input_ring(1_000, 1, Arc::new(Shared::default()));
        assert!(controls.capture(sink, Box::new([0])));
        input.packet(1, |_| 0.0, 1, None);
        assert!(!controls.end_capture(Duration::from_millis(5)));
        // Changes nobody takes: refused once the ring is full.
        let taken = (0..2 * RING).filter(|_| controls.live(None)).count();
        assert_eq!(taken, RING - 1);
    }
}
