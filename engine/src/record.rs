//! Takes (D6-2, docs/recording-design.md §3–§4; several at once: #303,
//! docs/multitrack-recording-design.md §2), platform-free: the input
//! callback's side ([`InputSink`]: the recorded channels, whole frames, into
//! ONE ring of [`RING_SECONDS`], each packet's place and time as a [`Mark`])
//! and the writer thread ([`Recorder`]) that drains it into one 24-bit WAV
//! per take, rewriting the headers every second so a crash leaves readable
//! files. One ring and one thread for all: what is dropped and where the
//! recording starts are the same in every file.
//!
//! When a file cannot be written (a full disk), the recording ends there:
//! every file is cut to the frames all of them have, and [`Ended::Failed`]
//! is said at once.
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
//! While somebody talks to the others on a recorded channel (D8-2,
//! docs/syncroom-design.md §5) that channel is silent in its take: [`Shared::cut_take`]'s
//! times are found in the packet captured then.
//!
//! The same ring feeds a [`Collector`] (into memory: the loopback
//! measurement; or nowhere: the input level on the settings page).

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::mix::{Cut, Shared};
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
/// A file is written in pieces of about this much.
const WRITE_BYTES: usize = 1 << 16;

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
    /// `channels` samples a frame; a frame goes in whole or not at all.
    samples: rtrb::Producer<f32>,
    channels: usize,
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
    channels: usize,
    marks: rtrb::Consumer<Mark>,
}

/// A ring for `channels` channels of an input at `rate` Hz.
pub fn input_ring(rate: u32, channels: usize, shared: Arc<Shared>) -> (InputSink, InputSource) {
    let channels = channels.max(1);
    let (samples_tx, samples_rx) = rtrb::RingBuffer::new(rate as usize * RING_SECONDS * channels);
    let (marks_tx, marks_rx) = rtrb::RingBuffer::new(MARKS);
    (
        InputSink {
            samples: samples_tx,
            channels,
            marks: marks_tx,
            written: 0,
            rate,
            last_capture: None,
            shared,
        },
        InputSource {
            samples: samples_rx,
            channels,
            marks: marks_rx,
        },
    )
}

impl InputSink {
    /// One packet of a single channel, which arrived at `ns`.
    #[cfg(test)]
    pub fn packet(&mut self, mono: impl Iterator<Item = f32>, ns: u64) {
        let mono: Vec<f32> = mono.collect();
        self.packet_captured(mono.len(), |f, _| mono[f], ns, None);
    }

    /// One packet of `frames` frames, whose callback ran at `callback`;
    /// `sample(f, c)` = frame `f` of the c-th recorded channel. Frames the
    /// ring has no room for are dropped (all their channels) and counted
    /// (`input_dropped`). `capture` = the host's time of the packet's last
    /// frame, used when it agrees with the packets before it.
    pub fn packet_captured(
        &mut self,
        frames: usize,
        sample: impl Fn(usize, usize) -> f32,
        callback: u64,
        capture: Option<u64>,
    ) {
        let first = self.written;
        let channels = self.channels;
        let all = (0..frames).flat_map(|f| (0..channels).map(move |c| (f, c)));
        let peak = all
            .clone()
            .fold(0.0f32, |m, (f, c)| m.max(sample(f, c).abs()));
        let kept = frames.min(self.samples.slots() / channels);
        if let Ok(chunk) = self.samples.write_chunk_uninit(kept * channels) {
            chunk.fill_from_iter(all.map(|(f, c)| sample(f, c)));
        }
        let dropped = (frames - kept) as u64;
        self.written += kept as u64;
        let frames = kept as u32;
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

/// The channels an input with `channels` of them records for the `takes`
/// asked for (each one or two, from 1), and whether that is not what was
/// asked: ONE mono take of a `shared` input falls back to its first channel
/// (D6-3c). Otherwise the channels it lacks.
pub fn input_channels(
    takes: &[Vec<u16>],
    channels: u16,
    shared: bool,
) -> Result<(Vec<Vec<u16>>, bool), Vec<u16>> {
    let missing: Vec<u16> = (takes.iter().flatten().copied())
        .filter(|c| !(1..=channels.max(1)).contains(c))
        .collect();
    if missing.is_empty() {
        Ok((takes.to_vec(), false))
    } else if shared && takes.len() == 1 && takes[0].len() == 1 {
        Ok((vec![vec![1]], true))
    } else {
        Err(missing)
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
/// later frames are dropped) — or nowhere with 0 (the level only). Of one
/// channel.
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

/// One file of a recording: where it goes and the input's channels (from 1)
/// it holds, one or two.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakeFile {
    pub path: PathBuf,
    pub channels: Vec<u16>,
}

/// A finished recording: its files are equally long and start together.
#[derive(Debug, Clone, PartialEq)]
pub struct Take {
    pub files: Vec<TakeFile>,
    pub rate: u32,
    /// Frames in each file (the count-in included).
    pub frames: u64,
    /// The frame where the recording's first beat was heard; None when it
    /// was stopped during the count-in (nothing to keep).
    pub start: Option<u64>,
    /// Frames lost because the writer fell behind (the take's times are off).
    pub dropped: u64,
    /// It reached [`MAX_SECONDS`] and stopped by itself.
    pub limited: bool,
    /// Why a file could not be written on: `frames` is what all of them have.
    pub error: Option<String>,
}

/// Why a recording takes nothing more before it is stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// It reached its limit.
    Limit,
    /// A file could not be written.
    Failed,
}

/// The writer thread of one recording.
pub struct Recorder {
    stop: Arc<AtomicBool>,
    ended: Arc<OnceLock<Ended>>,
    thread: JoinHandle<Take>,
}

/// A recorded channel, and when it is silent (push to talk).
struct Channel {
    /// The input's, from 1.
    number: u16,
    /// From which frame on it is silent (true) or sounds again.
    cuts: VecDeque<(u64, bool)>,
    cut: bool,
    gain: f32,
}

/// A file being written.
struct Track {
    file: File,
    path: PathBuf,
    /// Its channels' places in a frame of the ring, one after another.
    channels: std::ops::Range<usize>,
    /// Bytes not written yet.
    pending: Vec<u8>,
    /// The disk is full after this many bytes.
    #[cfg(test)]
    room: Option<u64>,
}

impl Track {
    fn create(wanted: &TakeFile, first: usize, rate: u32) -> io::Result<Self> {
        let mut file = File::create(&wanted.path)?;
        let header = wav::header_pcm24(rate, wanted.channels.len() as u16, 0);
        if let Err(e) = file.write_all(&header) {
            drop(file);
            let _ = std::fs::remove_file(&wanted.path);
            return Err(e);
        }
        Ok(Self {
            file,
            path: wanted.path.clone(),
            channels: first..first + wanted.channels.len(),
            pending: Vec::with_capacity(2 * WRITE_BYTES),
            #[cfg(test)]
            room: None,
        })
    }

    fn frame_bytes(&self) -> u64 {
        (self.channels.len() * wav::PCM24) as u64
    }

    /// Writes what is pending. After an error nothing is: part of it may be
    /// in the file already, and must not be written twice.
    fn flush(&mut self) -> io::Result<()> {
        let written = self.write_pending();
        self.pending.clear();
        written
    }

    fn write_pending(&mut self) -> io::Result<()> {
        #[cfg(test)]
        if let Some(room) = self.room {
            let left = room.saturating_sub(self.file.metadata()?.len()) as usize;
            if left < self.pending.len() {
                self.file.write_all(&self.pending[..left])?;
                return Err(io::Error::other("the disk is full"));
            }
        }
        self.file.write_all(&self.pending)
    }

    /// The header for `frames` frames (the file stays at its end).
    fn header(&mut self, rate: u32, frames: u64) -> io::Result<()> {
        self.file.seek(SeekFrom::Start(0))?;
        let channels = self.channels.len() as u16;
        self.file
            .write_all(&wav::header_pcm24(rate, channels, frames))?;
        self.file.seek(SeekFrom::End(0))?;
        Ok(())
    }

    /// Whole frames in the file now.
    fn frames(&self) -> u64 {
        let bytes = self.file.metadata().map_or(0, |m| m.len());
        bytes.saturating_sub(wav::HEADER as u64) / self.frame_bytes()
    }

    /// Ends the file after `frames` frames, whatever it holds.
    fn cut(&mut self, rate: u32, frames: u64) -> io::Result<()> {
        self.pending.clear();
        self.file
            .set_len(wav::HEADER as u64 + frames * self.frame_bytes())?;
        self.header(rate, frames)
    }

    /// The byte that makes the data's length even, and all of it on the
    /// disk.
    fn close(&mut self, frames: u64) -> io::Result<()> {
        if !(frames * self.frame_bytes()).is_multiple_of(2) {
            self.file.write_all(&[0])?;
        }
        self.file.sync_all()
    }
}

struct Writer {
    tracks: Vec<Track>,
    channels: Vec<Channel>,
    rate: u32,
    frames: u64,
    max_frames: u64,
    marks: Vec<Mark>,
    source: InputSource,
    limited: bool,
    /// Why nothing is written any more (the files are cut already).
    failed: Option<String>,
    shared: Arc<Shared>,
    /// Frames taken from the ring (also those over the limit).
    taken: u64,
    /// The cuts whose packet has not come yet.
    waiting: VecDeque<Cut>,
}

impl Writer {
    fn create(
        files: &[TakeFile],
        rate: u32,
        source: InputSource,
        shared: Arc<Shared>,
        max_seconds: u64,
    ) -> Result<Self, String> {
        let numbers: Vec<u16> = files.iter().flat_map(|f| f.channels.clone()).collect();
        assert_eq!(numbers.len(), source.channels, "the ring holds the takes");
        let mut tracks: Vec<Track> = Vec::with_capacity(files.len());
        let mut first = 0;
        for file in files {
            match Track::create(file, first, rate) {
                Ok(track) => tracks.push(track),
                Err(e) => {
                    let made = tracks.len();
                    drop(tracks);
                    for file in &files[..made] {
                        let _ = std::fs::remove_file(&file.path);
                    }
                    return Err(format!("{}: {e}", file.path.display()));
                }
            }
            first += file.channels.len();
        }
        Ok(Self {
            tracks,
            channels: numbers
                .into_iter()
                .map(|number| Channel {
                    number,
                    cuts: VecDeque::new(),
                    cut: false,
                    gain: 1.0,
                })
                .collect(),
            rate,
            frames: 0,
            max_frames: max_seconds * u64::from(rate),
            marks: Vec::new(),
            source,
            limited: false,
            failed: None,
            shared,
            taken: 0,
            waiting: VecDeque::new(),
        })
    }

    /// The frame captured at `ns`: in the first packet that ends after it.
    /// None while there is no such packet.
    fn frame_of(&self, ns: u64) -> Option<u64> {
        let after = self.marks.iter().rev().take_while(|m| m.ns >= ns);
        let mark = after.last()?;
        let before_end = (mark.ns - ns) as f64 * f64::from(self.rate) / 1e9;
        let back = (before_end.round() as u64).min(u64::from(mark.frames));
        Some(mark.frame + u64::from(mark.frames) - back)
    }

    /// Moves what the ring holds into the files (dropped after the limit or
    /// a failure): the packets whose times are known, all of it when `last`.
    fn drain(&mut self, last: bool) {
        let channels = self.source.channels;
        let mut ready = self.source.samples.slots() / channels;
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
        while let Some(&cut) = self.waiting.front()
            && let Some(at) = self.frame_of(cut.ns)
        {
            for channel in &mut self.channels {
                if channel.number == cut.channel {
                    channel.cuts.push_back((at, cut.on));
                }
            }
            self.waiting.pop_front();
        }
        if ready == 0 {
            return;
        }
        let chunk = self
            .source
            .samples
            .read_chunk(ready * channels)
            .expect("as many as there are");
        let kept = if self.failed.is_some() {
            0
        } else {
            ready.min(self.max_frames.saturating_sub(self.frames) as usize)
        };
        let (a, b) = chunk.as_slices();
        let sample = |i: usize| a.get(i).copied().unwrap_or_else(|| b[i - a.len()]);
        let step = (1.0 / (CUT_SECONDS * f64::from(self.rate))) as f32;
        for track in &mut self.tracks {
            for f in 0..kept {
                for c in track.channels.clone() {
                    let gain = self.channels[c].next(self.frames + f as u64, step);
                    let v = sample(f * channels + c) * gain;
                    track.pending.extend_from_slice(&wav::pcm24(v));
                }
            }
        }
        chunk.commit_all();
        self.taken += ready as u64;
        self.frames += kept as u64;
        self.limited |= self.frames >= self.max_frames;
        if self.tracks.iter().any(|t| t.pending.len() >= WRITE_BYTES) {
            self.attempt(Track::flush);
        }
    }

    /// Does `write` to every file; the first that fails ends the recording.
    fn attempt(&mut self, mut write: impl FnMut(&mut Track) -> io::Result<()>) {
        if self.failed.is_some() {
            return;
        }
        for track in &mut self.tracks {
            if let Err(e) = write(track) {
                self.failed = Some(format!("{}: {e}", track.path.display()));
                break;
            }
        }
        if self.failed.is_some() {
            self.settle();
        }
    }

    /// After a failure: every file is cut to the frames all of them have (an
    /// even number: no byte more for an even length, the disk may be full).
    /// A file that cannot be cut either stays as it is: longer than its
    /// header says, but what the header says can be read.
    fn settle(&mut self) {
        for track in &mut self.tracks {
            // What still fits; the one that failed keeps what it has.
            let _ = track.flush();
        }
        self.frames = (self.tracks.iter().map(Track::frames).min())
            .unwrap_or(0)
            .min(self.frames)
            & !1;
        for track in &mut self.tracks {
            let cut = track.cut(self.rate, self.frames);
            if let Err(e) = cut.and_then(|()| track.file.sync_all()) {
                eprintln!("ice-engine: {}: {e}", track.path.display());
            }
        }
    }

    /// Writes what is pending and the headers for it.
    fn write_headers(&mut self) {
        let (rate, frames) = (self.rate, self.frames);
        self.attempt(|t| {
            t.flush()?;
            t.header(rate, frames)
        });
    }

    /// The end: all of it on the disk, and what was recorded.
    fn finish(mut self) -> Take {
        self.write_headers();
        let frames = self.frames;
        self.attempt(|t| t.close(frames));
        let shared = &self.shared;
        let start = shared
            .record_started
            .load(Ordering::Acquire)
            .then(|| {
                let at = shared.record_start_ns.load(Ordering::Relaxed);
                frame_at(&self.marks, self.rate, at)
            })
            .flatten()
            // Nothing after the first beat (stopped right after the
            // count-in) is no take either.
            .filter(|&f| f < self.frames);
        Take {
            files: (self.tracks.iter())
                .map(|t| TakeFile {
                    path: t.path.clone(),
                    channels: (self.channels[t.channels.clone()].iter())
                        .map(|c| c.number)
                        .collect(),
                })
                .collect(),
            rate: self.rate,
            frames: self.frames,
            start,
            dropped: shared.input_dropped.load(Ordering::Relaxed),
            limited: self.limited,
            error: self.failed,
        }
    }
}

impl Channel {
    /// Its gain at the recording's frame `at` (asked frame by frame).
    fn next(&mut self, at: u64, step: f32) -> f32 {
        while let Some(&(from, on)) = self.cuts.front()
            && from <= at
        {
            self.cut = on;
            self.cuts.pop_front();
        }
        self.gain = if self.cut {
            (self.gain - step).max(0.0)
        } else {
            (self.gain + step).min(1.0)
        };
        self.gain
    }
}

impl Recorder {
    /// Starts writing `source` (an input at `rate` Hz, its channels those of
    /// `files` one after another) to new files. `on_end` runs once if the
    /// recording ends by itself: at `max_seconds`, or when a file cannot be
    /// written (the writer keeps no frame then, and waits for [`finish`]).
    ///
    /// [`finish`]: Recorder::finish
    pub fn start(
        files: &[TakeFile],
        rate: u32,
        source: InputSource,
        shared: Arc<Shared>,
        max_seconds: u64,
        on_end: impl FnOnce(Ended) + Send + 'static,
    ) -> Result<Self, String> {
        let writer = Writer::create(files, rate, source, shared, max_seconds)?;
        Ok(Self::run(writer, on_end))
    }

    fn run(mut writer: Writer, on_end: impl FnOnce(Ended) + Send + 'static) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let ended = Arc::new(OnceLock::new());
        let (stopping, said) = (stop.clone(), ended.clone());
        let thread = std::thread::spawn(move || {
            let mut on_end = Some(on_end);
            let mut last_header = Instant::now();
            loop {
                let done = stopping.load(Ordering::Acquire);
                writer.drain(done);
                if done {
                    return writer.finish();
                }
                if last_header.elapsed() >= HEADER_EVERY {
                    writer.write_headers();
                    last_header = Instant::now();
                }
                let end = if writer.failed.is_some() {
                    Some(Ended::Failed)
                } else {
                    writer.limited.then_some(Ended::Limit)
                };
                if let Some(end) = end
                    && let Some(f) = on_end.take()
                {
                    let _ = said.set(end);
                    f(end);
                }
                std::thread::sleep(DRAIN_EVERY);
            }
        });
        Self {
            stop,
            ended,
            thread,
        }
    }

    /// How it ended by itself, if it did.
    pub fn ended(&self) -> Option<Ended> {
        self.ended.get().copied()
    }

    /// Takes what is left, closes the files and gives the recording. Call
    /// after the input stopped (or nothing more comes).
    pub fn finish(self) -> Result<Take, String> {
        self.stop.store(true, Ordering::Release);
        self.thread
            .join()
            .map_err(|_| "the take's writer failed".to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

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

    fn mono(path: &Path) -> Vec<TakeFile> {
        vec![file(path, &[1])]
    }

    fn file(path: &Path, channels: &[u16]) -> TakeFile {
        TakeFile {
            path: path.to_path_buf(),
            channels: channels.to_vec(),
        }
    }

    /// The whole file, and what its header says.
    fn read(path: &Path) -> (wav::WavInfo, Vec<f32>) {
        let (mut file, info) = wav::open(path).unwrap();
        let x = wav::read_frames(&mut file, &info, 0, info.frames).unwrap();
        (info, x)
    }

    #[test]
    fn a_take_is_written_as_it_comes_and_says_where_it_starts() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, 1, shared.clone());
        let path = temp("write");
        let recorder =
            Recorder::start(&mono(&path), 1_000, source, shared.clone(), 60, |_| {}).unwrap();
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
        assert!((samples[0] - 0.34).abs() < 1e-6 && (samples[1] - 0.35).abs() < 1e-6);
        let (peak, clipped) = shared.take_input_peak();
        assert!((peak - 0.99).abs() < 1e-6 && !clipped);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn talking_on_the_recorded_channel_leaves_the_take_silent() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, 1, shared.clone());
        let path = temp("talk");
        let recorder =
            Recorder::start(&mono(&path), 1_000, source, shared.clone(), 60, |_| {}).unwrap();
        // Packets of 10 frames, talking from the 31st to the 60th; the
        // input stands still for a while just after it began, and loses
        // nothing of the cut.
        for i in 0..100u64 {
            std::thread::sleep(Duration::from_millis(1));
            if i == 30 || i == 60 {
                shared.cut_take(1, i == 30);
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
        let (mut sink, source) = input_ring(48_000, 1, shared);
        let collector = Collector::start(source, 48_000, 1);
        sink.packet_captured(480, |_, _| 0.1, 10 * ms, Some(9 * ms));
        sink.packet_captured(480, |_, _| 0.2, 21 * ms, Some(19 * ms));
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
        let (mut sink, source) = input_ring(1_000, 1, shared);
        let level = Collector::start(source, 1_000, 0);
        sink.packet((0..10).map(|_| 0.5), 1);
        let kept = level.finish();
        assert!(kept.samples.is_empty() && kept.marks.is_empty());
    }

    #[test]
    fn a_take_stopped_right_after_the_count_in_is_no_take() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(1_000, 1, shared.clone());
        let path = temp("empty");
        let recorder =
            Recorder::start(&mono(&path), 1_000, source, shared.clone(), 60, |_| {}).unwrap();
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
        let (mut sink, source) = input_ring(10, 1, shared.clone());
        sink.packet((0..25).map(|_| 0.5), 1);
        assert_eq!(shared.input_dropped.load(Ordering::Relaxed), 5);

        let path = temp("limit");
        let limited = Arc::new(AtomicBool::new(false));
        let told = limited.clone();
        // At most 1 s = 10 frames.
        let recorder = Recorder::start(&mono(&path), 10, source, shared.clone(), 1, move |_| {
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
    fn several_takes_are_equally_long_and_start_together() {
        let shared = Arc::new(Shared::default());
        // Channel 5 alone, 3 and 4 as one stereo take.
        let (mut sink, source) = input_ring(1_000, 3, shared.clone());
        let paths = [temp("many-a"), temp("many-b")];
        let files = [file(&paths[0], &[5]), file(&paths[1], &[3, 4])];
        let recorder = Recorder::start(&files, 1_000, source, shared.clone(), 60, |_| {}).unwrap();
        // Talking on channel 4 from the 31st packet on.
        for i in 0..99u64 {
            std::thread::sleep(Duration::from_millis(1));
            if i == 30 {
                shared.cut_take(4, true);
            }
            let ns = shared.now_ns();
            sink.packet_captured(9, |_, c| [0.5, 0.25, -0.25][c], ns, None);
        }
        assert_eq!(shared.take_input_peak().0, 0.5);
        shared
            .record_start_ns
            .store(shared.now_ns() / 2, Ordering::Relaxed);
        shared.record_started.store(true, Ordering::Release);
        let take = recorder.finish().unwrap();
        assert_eq!(take.files, files);
        assert_eq!((take.frames, take.error), (891, None));
        assert!(take.start.is_some());
        let (one, x) = read(&paths[0]);
        assert_eq!((one.channels, one.frames), (1, 891));
        assert!(x.iter().all(|v| *v == 0.5), "nobody talks on it");
        let (two, x) = read(&paths[1]);
        assert_eq!((two.channels, two.frames), (2, 891));
        assert!(x.iter().step_by(2).all(|v| *v == 0.25));
        assert!(x[1] == -0.25 && x[2 * 890 + 1] == 0.0, "only its side");
        // An odd number of bytes gets one more.
        assert_eq!(std::fs::metadata(&paths[0]).unwrap().len(), 44 + 2_674);
        for path in paths {
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn a_full_ring_drops_whole_frames() {
        let shared = Arc::new(Shared::default());
        // 20 frames of three channels.
        let (mut sink, mut source) = input_ring(10, 3, shared.clone());
        sink.packet_captured(15, |f, c| (10 * f + c) as f32, 1, None);
        sink.packet_captured(15, |f, c| (10 * f + c) as f32, 2, None);
        assert_eq!(shared.input_dropped.load(Ordering::Relaxed), 10);
        let first = source.samples.read_chunk(45).unwrap();
        first.commit_all();
        sink.packet_captured(1, |_, c| 100.0 + c as f32, 3, None);
        let rest: Vec<f32> = std::iter::from_fn(|| source.samples.pop().ok()).collect();
        assert_eq!(rest[12..], [40.0, 41.0, 42.0, 100.0, 101.0, 102.0]);
    }

    #[test]
    fn a_file_that_cannot_be_written_ends_them_all_alike() {
        let shared = Arc::new(Shared::default());
        let (mut sink, source) = input_ring(48_000, 3, shared.clone());
        let paths = [temp("full-a"), temp("full-b")];
        let files = [file(&paths[0], &[1]), file(&paths[1], &[2, 3])];
        let mut writer = Writer::create(&files, 48_000, source, shared.clone(), 60).unwrap();
        // Room for 1 001 stereo frames and a bit: an even number is kept.
        writer.tracks[1].room = Some(44 + 6_010);
        let (tell, told) = std::sync::mpsc::channel();
        let recorder = Recorder::run(writer, move |end| tell.send(end).unwrap());
        for i in 0..100u64 {
            sink.packet_captured(480, |f, _| f as f32 / 480.0, (i + 1) * 10_000_000, None);
        }
        let end = told.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!((end, recorder.ended()), (Ended::Failed, Some(end)));
        // What still comes is not kept.
        sink.packet_captured(480, |_, _| 0.1, 1_010_000_000, None);
        shared.record_start_ns.store(10_000_000, Ordering::Relaxed);
        shared.record_started.store(true, Ordering::Release);
        let take = recorder.finish().unwrap();
        assert_eq!((take.frames, take.start), (1_000, Some(480)));
        assert!(take.error.unwrap().contains("the disk is full"));
        for path in &paths {
            let (info, x) = read(path);
            assert_eq!(info.frames, 1_000);
            assert!((x[usize::from(info.channels) * 999] - 39.0 / 480.0).abs() < 1e-6);
            assert_eq!(
                std::fs::metadata(path).unwrap().len(),
                44 + 1_000 * 3 * u64::from(info.channels)
            );
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn a_file_that_cannot_be_made_leaves_none() {
        let shared = Arc::new(Shared::default());
        let (_sink, source) = input_ring(1_000, 2, shared.clone());
        let made = temp("none");
        let files = [file(&made, &[1]), file(&made.join("no-folder.wav"), &[2])];
        assert!(Recorder::start(&files, 1_000, source, shared, 60, |_| {}).is_err());
        assert!(!made.exists());
    }

    #[test]
    fn channels_the_input_lacks_are_said_and_one_mono_take_falls_back() {
        let ask = |takes: &[&[u16]], channels, shared| {
            let takes: Vec<Vec<u16>> = takes.iter().map(|t| t.to_vec()).collect();
            input_channels(&takes, channels, shared)
        };
        assert_eq!(ask(&[&[2]], 2, true), Ok((vec![vec![2]], false)));
        assert_eq!(ask(&[&[3]], 2, true), Ok((vec![vec![1]], true)));
        assert_eq!(ask(&[&[3]], 2, false), Err(vec![3]));
        assert_eq!(ask(&[&[2, 3]], 2, true), Err(vec![3]));
        assert_eq!(ask(&[&[1], &[5], &[7, 8]], 4, true), Err(vec![5, 7, 8]));
        assert_eq!(
            ask(&[&[5], &[1, 2]], 14, false),
            Ok((vec![vec![5], vec![1, 2]], false))
        );
    }
}
