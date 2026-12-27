//! Takes (D6-2, docs/recording-design.md §3–§4), platform-free: the input
//! callback's side ([`InputSink`]: one channel (D6-3c: the chosen one) into a ring of
//! [`RING_SECONDS`], each packet's place and time as a [`Mark`]) and the
//! writer thread ([`Recorder`]) that drains it into a 32-bit float WAV,
//! rewriting the header every second so a crash leaves a readable file.
//!
//! Where the recording starts in the file ([`frame_at`]): the renderer says
//! when the first transport frame went to the output (`record_start_ns`, on
//! [`Shared::epoch`]'s clock); each input packet says when it arrived on
//! the same clock: when its last frame was captured (the host's capture
//! time, when it agrees with the packets before it), else when its
//! callback ran. Each packet near the start gives an estimate of the frame
//! captured at that moment; the median of them is the take's `in`, before
//! the offset the loopback measured (`server::take_answer`).
//!
//! While somebody talks to the others on the recorded channel (D8-2,
//! docs/syncroom-design.md §5) the take is silent: [`Shared::cut_take`]'s
//! times are found in the packet captured then.
//!
//! The same ring feeds a [`Collector`] (into memory: the loopback
//! measurement; or nowhere: the input level on the settings page).

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::mix::Shared;
use crate::wav;

/// The input ring holds this long (the writer drains it every few ms).
pub const RING_SECONDS: usize = 2;
/// Marks in the ring at most (WASAPI calls back ~100 times a second).
pub const MARKS: usize = 1024;
/// A take stops by itself after this long (60 minutes).
pub const MAX_SECONDS: u64 = 60 * 60;
/// A cut (push to talk) goes down and comes up in this long.
const CUT_SECONDS: f64 = 0.02;
const HEADER_EVERY: Duration = Duration::from_secs(1);
const DRAIN_EVERY: Duration = Duration::from_millis(10);

/// One input packet: its first frame in the take, its length, and when its
/// last frame was captured (nanoseconds on [`Shared::epoch`]'s clock; see
/// [`stamp`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mark {
    pub frame: u64,
    pub frames: u32,
    pub ns: u64,
}

/// The input callback's end: never locks, allocates or does I/O.
pub struct InputSink {
    samples: rtrb::Producer<f32>,
    marks: rtrb::Producer<Mark>,
    /// Frames put in the ring so far (the take's frame count).
    written: u64,
    rate: u32,
    /// The last packet's capture time (its last frame), when it had one.
    last_capture: Option<u64>,
    shared: Arc<Shared>,
}

/// How far a capture time may stray from the packets before it (and lie
/// after its callback) and still be used.
pub const CAPTURE_SLACK_NS: u64 = 2_000_000;

/// When a packet's last frame was captured: the host's `capture` (already
/// moved to the packet's last frame), when the packet before it had one
/// and the two are as far apart as this packet is long, and it is not
/// after the callback; else the callback's time. (cpal's WASAPI capture
/// times drop the host's "discontinuity" and "timestamp error" flags,
/// docs/recording-design.md §5.)
pub fn stamp(
    previous: Option<u64>,
    capture: Option<u64>,
    callback: u64,
    frames: u32,
    rate: u32,
) -> u64 {
    let (Some(prev), Some(cap)) = (previous, capture) else {
        return callback;
    };
    let length = u64::from(frames) * 1_000_000_000 / u64::from(rate.max(1));
    let agrees = cap > prev
        && (cap - prev).abs_diff(length) <= CAPTURE_SLACK_NS
        && cap <= callback + CAPTURE_SLACK_NS;
    if agrees { cap } else { callback }
}

/// The writer's end.
pub struct InputSource {
    samples: rtrb::Consumer<f32>,
    marks: rtrb::Consumer<Mark>,
}

/// A ring for an input at `rate` Hz.
pub fn input_ring(rate: u32, shared: Arc<Shared>) -> (InputSink, InputSource) {
    let (samples_tx, samples_rx) = rtrb::RingBuffer::new(rate as usize * RING_SECONDS);
    let (marks_tx, marks_rx) = rtrb::RingBuffer::new(MARKS);
    (
        InputSink {
            samples: samples_tx,
            marks: marks_tx,
            written: 0,
            rate,
            last_capture: None,
            shared,
        },
        InputSource {
            samples: samples_rx,
            marks: marks_rx,
        },
    )
}

impl InputSink {
    /// One packet of the recorded channel, which arrived at `ns`. Frames the
    /// ring has no room for are dropped and counted (`input_dropped`).
    pub fn packet(&mut self, mono: impl Iterator<Item = f32>, ns: u64) {
        self.packet_captured(mono, ns, None);
    }

    /// [`packet`](Self::packet) with the host's time of the packet's last
    /// frame (`capture`), used when it agrees with the packets before it.
    pub fn packet_captured(
        &mut self,
        mono: impl Iterator<Item = f32>,
        callback: u64,
        capture: Option<u64>,
    ) {
        let first = self.written;
        let mut peak = 0.0f32;
        let mut dropped = 0u64;
        for v in mono {
            peak = peak.max(v.abs());
            if self.samples.push(v).is_ok() {
                self.written += 1;
            } else {
                dropped += 1;
            }
        }
        let frames = (self.written - first) as u32;
        let ns = stamp(self.last_capture, capture, callback, frames, self.rate);
        self.last_capture = capture;
        if frames > 0 {
            // A lost mark only makes the start's estimate use fewer packets.
            let _ = self.marks.push(Mark {
                frame: first,
                frames,
                ns,
            });
        }
        let s = &self.shared;
        if dropped > 0 {
            s.input_dropped.fetch_add(dropped, Ordering::Relaxed);
        }
        s.hold_input(peak);
        s.input_flowing.store(true, Ordering::Relaxed);
    }
}

/// The input channel a take records (D6-3c, docs/arrange-design.md §6):
/// `chosen` counts from 1; one the device does not have (or 0) gives its
/// first. Returns the channel's index in a frame, the channel used (from 1),
/// and whether that is not the one chosen.
pub fn input_channel(chosen: u16, channels: u16) -> (usize, u16, bool) {
    if chosen >= 1 && chosen <= channels {
        (usize::from(chosen - 1), chosen, false)
    } else {
        (0, 1, chosen != 1)
    }
}

/// The input frame captured at `at_ns`: the median of what the packets
/// within a second of it say (all packets when none are that near). None
/// without packets.
pub fn frame_at(marks: &[Mark], rate: u32, at_ns: u64) -> Option<u64> {
    let near: Vec<&Mark> = marks
        .iter()
        .filter(|m| m.ns.abs_diff(at_ns) <= 1_000_000_000)
        .collect();
    let used: Vec<&Mark> = if near.is_empty() {
        marks.iter().collect()
    } else {
        near
    };
    let per_ns = f64::from(rate) / 1e9;
    let mut estimates: Vec<f64> = used
        .iter()
        .map(|m| (m.frame + u64::from(m.frames)) as f64 - (m.ns as f64 - at_ns as f64) * per_ns)
        .collect();
    if estimates.is_empty() {
        return None;
    }
    estimates.sort_by(f64::total_cmp);
    let mid = estimates.len() / 2;
    let median = if estimates.len() % 2 == 1 {
        estimates[mid]
    } else {
        0.5 * (estimates[mid - 1] + estimates[mid])
    };
    Some(median.round().max(0.0) as u64)
}

/// What a [`Collector`] kept.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Collected {
    pub rate: u32,
    pub samples: Vec<f32>,
    pub marks: Vec<Mark>,
}

/// A thread draining an input ring into memory (at most `keep_seconds`;
/// later frames are dropped) — or nowhere with 0 (the level only).
pub struct Collector {
    stop: Arc<AtomicBool>,
    thread: JoinHandle<Collected>,
}

impl Collector {
    pub fn start(mut source: InputSource, rate: u32, keep_seconds: u64) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let room = (keep_seconds * u64::from(rate)) as usize;
        let thread = std::thread::spawn(move || {
            let mut kept = Collected {
                rate,
                samples: Vec::with_capacity(room),
                marks: Vec::new(),
            };
            loop {
                let done = stopping.load(Ordering::Acquire);
                while let Ok(mark) = source.marks.pop() {
                    if room > 0 {
                        kept.marks.push(mark);
                    }
                }
                let ready = source.samples.slots();
                if let Ok(chunk) = source.samples.read_chunk(ready) {
                    let (a, b) = chunk.as_slices();
                    let free = room - kept.samples.len();
                    kept.samples
                        .extend(a.iter().chain(b.iter()).take(free).copied());
                    chunk.commit_all();
                }
                if done {
                    return kept;
                }
                std::thread::sleep(DRAIN_EVERY);
            }
        });
        Self { stop, thread }
    }

    /// Takes what is left and gives what was kept.
    pub fn finish(self) -> Collected {
        self.stop.store(true, Ordering::Release);
        self.thread.join().unwrap_or_default()
    }
}

/// A finished take.
#[derive(Debug, Clone, PartialEq)]
pub struct Take {
    pub path: PathBuf,
    pub rate: u32,
    /// Frames in the file (the count-in included).
    pub frames: u64,
    /// The frame where the recording's first beat was heard; None when it
    /// was stopped during the count-in (nothing to keep).
    pub start: Option<u64>,
    /// Frames lost because the writer fell behind (the take's times are off).
    pub dropped: u64,
    /// It reached [`MAX_SECONDS`] and stopped by itself.
    pub limited: bool,
}

/// The writer thread of one take.
pub struct Recorder {
    stop: Arc<AtomicBool>,
    thread: JoinHandle<Result<Take, String>>,
}

struct Writer {
    path: PathBuf,
    file: BufWriter<File>,
    rate: u32,
    frames: u64,
    max_frames: u64,
    marks: Vec<Mark>,
    source: InputSource,
    limited: bool,
    shared: Arc<Shared>,
    /// Frames taken from the ring (also those over the limit).
    taken: u64,
    /// When the take falls silent (true) or sounds again, until a packet
    /// captured after it says at which frame.
    waiting: VecDeque<(u64, bool)>,
    cuts: VecDeque<(u64, bool)>,
    cut: bool,
    gain: f32,
}

impl Writer {
    /// The frame captured at `ns`: in the first packet that ends after it.
    /// None while there is no such packet.
    fn frame_of(&self, ns: u64) -> Option<u64> {
        let after = self.marks.iter().rev().take_while(|m| m.ns >= ns);
        let mark = after.last()?;
        let before_end = (mark.ns - ns) as f64 * f64::from(self.rate) / 1e9;
        let back = (before_end.round() as u64).min(u64::from(mark.frames));
        Some(mark.frame + u64::from(mark.frames) - back)
    }

    /// Moves what the ring holds into the file (dropped after the limit):
    /// the packets whose times are known, all of it when `last`.
    fn drain(&mut self, last: bool) -> io::Result<()> {
        let mut ready = self.source.samples.slots();
        while let Ok(mark) = self.source.marks.pop() {
            self.marks.push(mark);
        }
        if !last {
            let known = self
                .marks
                .last()
                .map_or(0, |m| m.frame + u64::from(m.frames));
            ready = ready.min(known.saturating_sub(self.taken) as usize);
        }
        // After the packets: a cut that is not here yet is later than them.
        self.waiting.extend(self.shared.take_cuts());
        while let Some(&(ns, on)) = self.waiting.front()
            && let Some(at) = self.frame_of(ns)
        {
            self.cuts.push_back((at, on));
            self.waiting.pop_front();
        }
        if ready == 0 {
            return Ok(());
        }
        let chunk = self
            .source
            .samples
            .read_chunk(ready)
            .expect("as many as there are");
        let room = self.max_frames.saturating_sub(self.frames) as usize;
        let (a, b) = chunk.as_slices();
        let mut kept = 0;
        let step = (1.0 / (CUT_SECONDS * f64::from(self.rate))) as f32;
        for v in a.iter().chain(b.iter()).take(room) {
            while let Some(&(at, on)) = self.cuts.front()
                && at <= self.frames + kept as u64
            {
                self.cut = on;
                self.cuts.pop_front();
            }
            self.gain = if self.cut {
                (self.gain - step).max(0.0)
            } else {
                (self.gain + step).min(1.0)
            };
            let v = v * self.gain;
            self.file.write_all(&v.to_le_bytes())?;
            kept += 1;
        }
        chunk.commit_all();
        self.taken += ready as u64;
        self.frames += kept as u64;
        if self.frames >= self.max_frames {
            self.limited = true;
        }
        Ok(())
    }

    /// The header for the frames written so far (the file stays at its end).
    fn header(&mut self) -> io::Result<()> {
        self.file.flush()?;
        let file = self.file.get_mut();
        file.seek(SeekFrom::Start(0))?;
        file.write_all(&wav::header_f32(self.rate, 1, self.frames))?;
        file.seek(SeekFrom::End(0))?;
        Ok(())
    }
}

impl Recorder {
    /// Starts writing `source` (an input at `rate` Hz) to a new file at
    /// `path`. `on_limit` runs once if the take reaches `max_seconds`
    /// (the writer stops taking frames then, and waits for [`finish`]).
    ///
    /// [`finish`]: Recorder::finish
    pub fn start(
        path: &Path,
        rate: u32,
        source: InputSource,
        shared: Arc<Shared>,
        max_seconds: u64,
        on_limit: impl FnOnce() + Send + 'static,
    ) -> Result<Self, String> {
        let mut file = File::create(path).map_err(|e| format!("{}: {e}", path.display()))?;
        file.write_all(&wav::header_f32(rate, 1, 0))
            .map_err(|e| format!("{}: {e}", path.display()))?;
        let mut writer = Writer {
            path: path.to_path_buf(),
            file: BufWriter::with_capacity(1 << 16, file),
            rate,
            frames: 0,
            max_frames: max_seconds * u64::from(rate),
            marks: Vec::new(),
            source,
            limited: false,
            shared: shared.clone(),
            taken: 0,
            waiting: VecDeque::new(),
            cuts: VecDeque::new(),
            cut: false,
            gain: 1.0,
        };
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::spawn(move || {
            let shown = writer.path.display().to_string();
            let failed = |e: io::Error| format!("{shown}: {e}");
            let mut on_limit = Some(on_limit);
            let mut last_header = Instant::now();
            loop {
                let done = stopping.load(Ordering::Acquire);
                writer.drain(done).map_err(failed)?;
                if writer.limited
                    && let Some(f) = on_limit.take()
                {
                    f();
                }
                if done {
                    break;
                }
                if last_header.elapsed() >= HEADER_EVERY {
                    writer.header().map_err(failed)?;
                    last_header = Instant::now();
                }
                std::thread::sleep(DRAIN_EVERY);
            }
            writer.header().map_err(failed)?;
            writer.file.get_ref().sync_all().map_err(failed)?;
            let start = shared
                .record_started
                .load(Ordering::Acquire)
                .then(|| {
                    let at = shared.record_start_ns.load(Ordering::Relaxed);
                    frame_at(&writer.marks, writer.rate, at)
                })
                .flatten()
                // Nothing after the first beat (stopped right after the
                // count-in) is no take either.
                .filter(|&f| f < writer.frames);
            Ok(Take {
                path: writer.path.clone(),
                rate: writer.rate,
                frames: writer.frames,
                start,
                dropped: shared.input_dropped.load(Ordering::Relaxed),
                limited: writer.limited,
            })
        });
        Ok(Self { stop, thread })
    }

    /// Takes what is left, closes the file and gives the take. Call after
    /// the input stopped (or nothing more comes).
    pub fn finish(self) -> Result<Take, String> {
        self.stop.store(true, Ordering::Release);
        self.thread
            .join()
            .map_err(|_| "the take's writer failed".to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_is_the_frame_heard_when_the_first_beat_went_out() {
        // 48 kHz, packets of 480 frames every 10 ms, each arriving when its
        // last frame was captured: frame f was captured at f / 48 µs·1000.
        let marks: Vec<Mark> = (0..300)
            .map(|i| Mark {
                frame: i * 480,
                frames: 480,
                ns: (i + 1) * 10_000_000 + if i % 7 == 0 { 2_000_000 } else { 0 },
            })
            .collect();
        // At 1.5 s: frame 72 000 (a late packet now and then changes nothing).
        assert_eq!(frame_at(&marks, 48_000, 1_500_000_000), Some(72_000));
        assert_eq!(frame_at(&[], 48_000, 0), None);
        // Before the first packet: never below 0.
        assert_eq!(frame_at(&marks[..1], 48_000, 0), Some(0));
    }

    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("ice-engine-take-{name}-{}.wav", std::process::id()))
    }

    #[test]
    fn a_take_is_written_as_it_comes_and_says_where_it_starts() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, shared.clone());
        let path = temp("write");
        let recorder = Recorder::start(&path, 1_000, source, shared.clone(), 60, || {}).unwrap();
        // 3 s at 1 kHz in packets of 10 frames, every 10 ms of the clock.
        for i in 0..300u64 {
            let values = (0..10).map(move |j| ((i * 10 + j) % 100) as f32 / 100.0);
            sink.packet(values, (i + 1) * 10_000_000);
            if i % 50 == 0 {
                std::thread::sleep(Duration::from_millis(15));
            }
        }
        assert!(shared.input_flowing.load(Ordering::Relaxed));
        shared
            .record_start_ns
            .store(1_000_000_000, Ordering::Relaxed);
        shared.record_started.store(true, Ordering::Relaxed);
        let take = recorder.finish().unwrap();
        assert_eq!(take.frames, 3_000);
        assert_eq!(take.start, Some(1_000));
        assert_eq!((take.dropped, take.limited), (0, false));
        let (mut file, info) = wav::open(&path).unwrap();
        assert_eq!(
            (info.sample_rate, info.channels, info.frames),
            (1_000, 1, 3_000)
        );
        let samples = wav::read_frames(&mut file, &info, 1_234, 2).unwrap();
        assert_eq!(samples, [0.34, 0.35]);
        let (peak, clipped) = shared.take_input_peak();
        assert!((peak - 0.99).abs() < 1e-6 && !clipped);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn talking_on_the_recorded_channel_leaves_the_take_silent() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, shared.clone());
        let path = temp("talk");
        let recorder = Recorder::start(&path, 1_000, source, shared.clone(), 60, || {}).unwrap();
        // Packets of 10 frames, talking from the 31st to the 60th; the
        // input stands still for a while just after it began, and loses
        // nothing of the cut.
        for i in 0..100u64 {
            std::thread::sleep(Duration::from_millis(1));
            if i == 30 || i == 60 {
                shared.cut_take(i == 30);
                std::thread::sleep(Duration::from_millis(if i == 30 { 60 } else { 0 }));
            }
            sink.packet((0..10).map(|_| 0.5), shared.now_ns());
        }
        let take = recorder.finish().unwrap();
        assert_eq!(take.frames, 1_000, "its length stays");
        let (mut file, info) = wav::open(&path).unwrap();
        let x = wav::read_frames(&mut file, &info, 0, 1_000).unwrap();
        assert!(x[..300].iter().all(|v| *v == 0.5));
        assert!(x[330..600].iter().all(|v| *v == 0.0));
        assert!(x[630..].iter().all(|v| *v == 0.5));
        assert!(x.windows(2).all(|w| (w[1] - w[0]).abs() < 0.03));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_capture_time_is_used_only_when_it_agrees_with_the_one_before() {
        // 480 frames at 48 kHz = 10 ms.
        let ms = 1_000_000;
        assert_eq!(stamp(None, Some(95 * ms), 100 * ms, 480, 48_000), 100 * ms);
        assert_eq!(
            stamp(Some(85 * ms), Some(95 * ms), 100 * ms, 480, 48_000),
            95 * ms
        );
        // A jump, a step back or a time after the callback: the callback's.
        assert_eq!(
            stamp(Some(80 * ms), Some(95 * ms), 100 * ms, 480, 48_000),
            100 * ms
        );
        assert_eq!(
            stamp(Some(96 * ms), Some(95 * ms), 100 * ms, 480, 48_000),
            100 * ms
        );
        assert_eq!(
            stamp(Some(100 * ms), Some(110 * ms), 100 * ms, 480, 48_000),
            100 * ms
        );
        assert_eq!(stamp(Some(85 * ms), None, 100 * ms, 480, 48_000), 100 * ms);

        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(48_000, shared);
        let collector = Collector::start(source, 48_000, 1);
        sink.packet_captured((0..480).map(|_| 0.1), 10 * ms, Some(9 * ms));
        sink.packet_captured((0..480).map(|_| 0.2), 21 * ms, Some(19 * ms));
        // More than the collector keeps (1 s) is dropped there.
        for i in 0..110u64 {
            sink.packet((0..480).map(|_| 0.3), (30 + i * 10) * ms);
            std::thread::sleep(Duration::from_micros(200));
        }
        let kept = collector.finish();
        assert_eq!(kept.samples.len(), 48_000);
        assert_eq!((kept.samples[0], kept.samples[480]), (0.1, 0.2));
        assert_eq!(
            kept.marks[..2],
            [
                Mark {
                    frame: 0,
                    frames: 480,
                    ns: 10 * ms
                },
                Mark {
                    frame: 480,
                    frames: 480,
                    ns: 19 * ms
                },
            ]
        );
        // The level only keeps nothing.
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, shared);
        let level = Collector::start(source, 1_000, 0);
        sink.packet((0..10).map(|_| 0.5), 1);
        let kept = level.finish();
        assert!(kept.samples.is_empty() && kept.marks.is_empty());
    }

    #[test]
    fn a_take_stopped_right_after_the_count_in_is_no_take() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, shared.clone());
        let path = temp("empty");
        let recorder = Recorder::start(&path, 1_000, source, shared.clone(), 60, || {}).unwrap();
        for i in 0..100u64 {
            sink.packet((0..10).map(|_| 0.1), (i + 1) * 10_000_000);
        }
        // The first beat went out when the last frame came in.
        shared
            .record_start_ns
            .store(1_000_000_000, Ordering::Relaxed);
        shared.record_started.store(true, Ordering::Release);
        let take = recorder.finish().unwrap();
        assert_eq!((take.frames, take.start), (1_000, None));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_full_ring_drops_and_counts_and_a_long_take_stops_itself() {
        let shared = Arc::new(Shared::default());
        // A ring of 2 s at 10 Hz = 20 frames; nobody drains it yet.
        let (mut sink, source) = input_ring(10, shared.clone());
        sink.packet((0..25).map(|_| 0.5), 1);
        assert_eq!(shared.input_dropped.load(Ordering::Relaxed), 5);

        let path = temp("limit");
        let limited = Arc::new(AtomicBool::new(false));
        let told = limited.clone();
        // At most 1 s = 10 frames.
        let recorder = Recorder::start(&path, 10, source, shared.clone(), 1, move || {
            told.store(true, Ordering::Relaxed)
        })
        .unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        while !limited.load(Ordering::Relaxed) {
            assert!(Instant::now() < until, "never told");
            std::thread::sleep(Duration::from_millis(5));
        }
        let take = recorder.finish().unwrap();
        assert_eq!((take.frames, take.limited, take.dropped), (10, true, 5));
        assert_eq!(take.start, None, "the count-in never ended");
        assert_eq!(wav::open(&path).unwrap().1.frames, 10);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_take_records_the_chosen_channel_or_else_the_first() {
        assert_eq!(input_channel(1, 2), (0, 1, false));
        assert_eq!(input_channel(2, 2), (1, 2, false));
        assert_eq!(input_channel(3, 2), (0, 1, true));
        assert_eq!(input_channel(0, 2), (0, 1, true));
        assert_eq!(input_channel(1, 0), (0, 1, false));
    }
}
