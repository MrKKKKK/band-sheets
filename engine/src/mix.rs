//! What runs on the audio thread: the transport, one bus per project summed
//! into the master bus, and the meters. Commands come in through a
//! lock-free ring buffer and the shared state goes out through atomics, so
//! the audio callback never locks or allocates.
//!
//! Sources: the metronome click on the master (every beat, accented on the
//! bar's first, only while the transport plays), a test tone per project
//! (while playing) and one on the master (`TestTone`, also while stopped,
//! for the audio settings), and the parts of each project's song (D5-2):
//! note events in ticks ([`TICKS_PER_QUARTER`]) played by [`crate::synth`],
//! each part with its own mute and gain into its project's bus, and the
//! project's audio clips (D6-2, [`crate::clip`]): each starts at a tick and
//! sounds in stereo with its own gain and mute.
//!
//! The transport can loop a range of bars: past its end it jumps back to
//! its start, inside the same buffer.
//!
//! Recording (D6-2, docs/recording-design.md §4): `Arm` waits for the
//! input's first data ([`Shared::input_flowing`]), then counts in one bar of
//! clicks with the transport still, then plays; the frame it starts on and
//! the moment it was rendered go out through [`Shared`] (`record_*`), which
//! the take's writer turns into the input frame heard there. While armed
//! the loop is off.
//!
//! A part's notes and a clip's samples come in a `Box` built off the audio
//! thread; the box it replaces goes back through the trash ring
//! ([`Controls::empty_trash`]) so the audio thread never frees memory
//! either.

use std::f64::consts::TAU;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Instant;

use crate::clip::{ClipAudio, MAX_CLIPS};
use crate::detect::CLICKS;
use crate::synth::{Instrument, MAX_PARTS, Synth};

/// Ticks per quarter note of the parts' events.
pub const TICKS_PER_QUARTER: u32 = 960;

/// Projects mixed at once (parent projects and SYNCROOM, D8, sum several
/// into one bus). Slots are fixed so the audio thread never allocates.
pub const MAX_PROJECTS: usize = 8;

/// The test tone of each project slot: different notes so two projects can
/// be told apart by ear (A4, C#5, E5, A5, …).
const TONES: [f64; MAX_PROJECTS] = [440.0, 554.37, 659.26, 880.0, 493.88, 587.33, 739.99, 987.77];
const TONE_LEVEL: f32 = 0.125; // −18 dBFS
const CLICK_LEVEL: f32 = 0.5;
const CLICK_SECONDS: f64 = 0.03;

/// One note of a part: start and length in ticks, MIDI key, velocity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Note {
    pub tick: u64,
    pub ticks: u32,
    pub key: u8,
    pub velocity: u8,
}

/// A part's sound and notes, sorted by `tick`.
#[derive(Debug, Clone, PartialEq)]
pub struct PartData {
    pub instrument: Instrument,
    pub notes: Vec<Note>,
}

/// A part's place in the mix.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PartMix {
    pub mute: bool,
    pub gain: f32,
}

impl Default for PartMix {
    fn default() -> Self {
        Self {
            mute: false,
            gain: 1.0,
        }
    }
}

/// Where and how a clip sounds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipPlace {
    /// Its first frame's place, in ticks from bar 1.
    pub tick: u64,
    /// Linear (the server turns the clip line's dB into this).
    pub gain: f32,
    pub mute: bool,
}

impl Default for ClipPlace {
    fn default() -> Self {
        Self {
            tick: 0,
            gain: 1.0,
            mute: false,
        }
    }
}

/// A change for the audio thread.
#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    /// Loop bars `start..end` (1-based, end not included), or stop looping.
    Loop(Option<(u32, u32)>),
    /// The metronome on the master.
    Click {
        on: bool,
        gain: f32,
    },
    /// The master's test tone (A4, −18 dBFS), heard even while stopped.
    TestTone(bool),
    Play,
    Stop,
    /// Move to this frame (sample position).
    Seek(u64),
    Tempo {
        bpm: f64,
        beats_per_bar: u32,
    },
    /// Turn a slot on with these settings, or change them.
    Project {
        slot: usize,
        bus: BusSettings,
    },
    /// Turn a slot off.
    Remove(usize),
    MasterGain(f32),
    /// Put a part's notes in a slot (None = empty it).
    Part {
        project: usize,
        part: usize,
        data: Option<Box<PartData>>,
    },
    /// Mutes and gains of a project's parts at once (a scene); `None` keeps
    /// that part as it is.
    Mix {
        project: usize,
        parts: [Option<PartMix>; MAX_PARTS],
    },
    /// Put a clip's samples (at the output's rate) in a slot, sounding at
    /// `place` (None = empty it).
    Clip {
        project: usize,
        clip: usize,
        audio: Option<Box<ClipAudio>>,
        place: ClipPlace,
    },
    /// Move a clip, or change its gain or mute, keeping its samples.
    ClipPlace {
        project: usize,
        clip: usize,
        place: ClipPlace,
    },
    /// Record from here: once the input flows, count in this many beats of
    /// clicks (the click on or off), then play. The loop is off until
    /// `Disarm`.
    Arm {
        count_in_beats: u32,
    },
    /// Recording ends: the transport stops (also during the count-in).
    Disarm,
    /// The loopback measurement (stopped only): once the input flows,
    /// [`CLICKS`] clicks on the master, one every `every_frames` (the first
    /// after one wait), each one's time in `Shared::probe_ns`, then
    /// `Shared::probe_done`.
    Probe {
        every_frames: u64,
    },
    /// The measurement ends early.
    ProbeStop,
}

/// What the audio thread gives back to free.
#[derive(Debug)]
pub enum Trash {
    Part(Box<PartData>),
    Clip(Box<ClipAudio>),
}

/// The ring to the audio thread was full.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Full;

/// The main thread's end of the link to a renderer.
pub struct Controls {
    commands: rtrb::Producer<Command>,
    trash: rtrb::Consumer<Trash>,
}

impl Controls {
    /// Sends a command; [`Full`] when the audio thread has not taken the
    /// earlier ones yet (the command is dropped here).
    pub fn push(&mut self, command: Command) -> Result<(), Full> {
        self.commands.push(command).map_err(|_| Full)
    }

    /// Frees the parts and clips the audio thread is done with.
    pub fn empty_trash(&mut self) {
        while self.trash.pop().is_ok() {}
    }
}

/// The audio thread's end.
pub struct Feed {
    commands: rtrb::Consumer<Command>,
    trash: rtrb::Producer<Trash>,
}

/// A link between the main thread and a new renderer.
pub fn channel(capacity: usize) -> (Controls, Feed) {
    let (tx, rx) = rtrb::RingBuffer::new(capacity);
    let (trash_tx, trash_rx) = rtrb::RingBuffer::new(capacity);
    (
        Controls {
            commands: tx,
            trash: trash_rx,
        },
        Feed {
            commands: rx,
            trash: trash_tx,
        },
    )
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BusSettings {
    pub gain: f32,
    pub mute: bool,
    pub tone: bool,
}

impl Default for BusSettings {
    fn default() -> Self {
        Self {
            gain: 1.0,
            mute: false,
            tone: false,
        }
    }
}

/// What the audio thread tells the rest: written there, read anywhere.
#[derive(Debug)]
pub struct Shared {
    pub frame: AtomicU64,
    pub playing: AtomicBool,
    /// Callbacks run, and the frames of the last one (the buffer size).
    pub callbacks: AtomicU64,
    pub last_frames: AtomicU32,
    /// From the output's error callback: underruns (a glitch) and the
    /// output gone (unplugged, or the default device changed).
    pub underruns: AtomicU64,
    pub lost: AtomicBool,
    /// Peaks since the last [`Shared::take_peaks`]: the master's L/R, then
    /// each slot's L/R. f32 bits.
    peaks: [AtomicU32; 2 * (MAX_PROJECTS + 1)],
    /// Each project's parts' peaks (mono), f32 bits.
    part_peaks: [[AtomicU32; MAX_PARTS]; MAX_PROJECTS],
    /// The clock both the output and the input stamp their callbacks with
    /// (nanoseconds since this, [`Shared::now_ns`]).
    pub epoch: Instant,
    /// The input has delivered data since it was opened (the count-in waits
    /// for it). Set by the input, cleared by whoever opens it.
    pub input_flowing: AtomicBool,
    /// The input's peak since the last [`Shared::take_input_peak`] (f32
    /// bits), and whether it reached full scale.
    input_peak: AtomicU32,
    input_clipped: AtomicBool,
    /// Input frames the take's ring had no room for.
    pub input_dropped: AtomicU64,
    /// Armed and counting in (no transport yet).
    pub counting_in: AtomicBool,
    /// The recording's first transport frame was rendered: at
    /// `record_start_frame`, handed to the output at `record_start_ns`.
    pub record_started: AtomicBool,
    pub record_start_frame: AtomicU64,
    pub record_start_ns: AtomicU64,
    /// When each loopback click went to the output (set before
    /// `probe_done`, Release).
    pub probe_ns: [AtomicU64; CLICKS],
    pub probe_done: AtomicBool,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            frame: AtomicU64::new(0),
            playing: AtomicBool::new(false),
            callbacks: AtomicU64::new(0),
            last_frames: AtomicU32::new(0),
            underruns: AtomicU64::new(0),
            lost: AtomicBool::new(false),
            peaks: std::array::from_fn(|_| AtomicU32::new(0)),
            part_peaks: std::array::from_fn(|_| std::array::from_fn(|_| AtomicU32::new(0))),
            epoch: Instant::now(),
            input_flowing: AtomicBool::new(false),
            input_peak: AtomicU32::new(0),
            input_clipped: AtomicBool::new(false),
            input_dropped: AtomicU64::new(0),
            counting_in: AtomicBool::new(false),
            record_started: AtomicBool::new(false),
            record_start_frame: AtomicU64::new(0),
            record_start_ns: AtomicU64::new(0),
            probe_ns: std::array::from_fn(|_| AtomicU64::new(0)),
            probe_done: AtomicBool::new(false),
        }
    }
}

fn hold_peak(cell: &AtomicU32, value: f32) {
    let mut seen = cell.load(Ordering::Relaxed);
    while value > f32::from_bits(seen) {
        match cell.compare_exchange_weak(
            seen,
            value.to_bits(),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            Ok(_) => break,
            Err(now) => seen = now,
        }
    }
}

impl Shared {
    fn hold(&self, index: usize, value: f32) {
        hold_peak(&self.peaks[index], value);
    }

    /// Nanoseconds since [`Shared::epoch`].
    pub fn now_ns(&self) -> u64 {
        self.epoch.elapsed().as_nanos() as u64
    }

    /// Called by the input with each packet's peak.
    pub fn hold_input(&self, peak: f32) {
        hold_peak(&self.input_peak, peak);
        if peak >= 0.999 {
            self.input_clipped.store(true, Ordering::Relaxed);
        }
    }

    /// The input's peak since the last call and whether it clipped.
    pub fn take_input_peak(&self) -> (f32, bool) {
        (
            f32::from_bits(self.input_peak.swap(0, Ordering::Relaxed)),
            self.input_clipped.swap(false, Ordering::Relaxed),
        )
    }

    /// Before a recording: nothing started, nothing dropped, the input not
    /// flowing yet.
    pub fn reset_recording(&self) {
        self.input_flowing.store(false, Ordering::Relaxed);
        self.input_dropped.store(0, Ordering::Relaxed);
        self.counting_in.store(false, Ordering::Relaxed);
        self.record_started.store(false, Ordering::Relaxed);
        self.probe_done.store(false, Ordering::Relaxed);
    }

    /// Each project's parts' peaks since the last call, and starts again.
    pub fn take_part_peaks(&self) -> [[f32; MAX_PARTS]; MAX_PROJECTS] {
        let mut out = [[0.0; MAX_PARTS]; MAX_PROJECTS];
        for (p, row) in out.iter_mut().enumerate() {
            for (i, v) in row.iter_mut().enumerate() {
                *v = f32::from_bits(self.part_peaks[p][i].swap(0, Ordering::Relaxed));
            }
        }
        out
    }

    /// The peaks since the last call (0 … 1), and starts again from 0:
    /// `[master, slot 0, slot 1, …]`, each `[left, right]`.
    pub fn take_peaks(&self) -> [[f32; 2]; MAX_PROJECTS + 1] {
        let mut out = [[0.0; 2]; MAX_PROJECTS + 1];
        for (i, pair) in out.iter_mut().enumerate() {
            for (c, v) in pair.iter_mut().enumerate() {
                *v = f32::from_bits(self.peaks[2 * i + c].swap(0, Ordering::Relaxed));
            }
        }
        out
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct Bus {
    on: bool,
    settings: BusSettings,
}

/// A part slot: its notes, the next one to start, and its mix.
#[derive(Debug, Default)]
struct Part {
    data: Option<Box<PartData>>,
    next: usize,
    mix: PartMix,
}

impl Part {
    /// The first note at or after `tick`.
    fn find(&mut self, tick: f64) {
        self.next = self.data.as_ref().map_or(0, |d| {
            d.notes.partition_point(|n| (n.tick as f64) < tick - 1e-6)
        });
    }
}

/// A clip slot: its samples, where it sounds, and its first frame at the
/// tempo (found again after a tempo change).
#[derive(Debug, Default)]
struct Clip {
    audio: Option<Box<ClipAudio>>,
    place: ClipPlace,
    start: u64,
}

/// A recording's count-in: `None` while the input has not flowed yet.
#[derive(Debug, Clone, Copy)]
struct Arm {
    beats: u32,
    /// Frames of the count-in rendered so far.
    counted: Option<u64>,
}

/// The loopback measurement's clicks: `None` while the input has not
/// flowed yet.
#[derive(Debug, Clone, Copy)]
struct Probe {
    every: u64,
    counted: Option<u64>,
}

/// The click's sound (peak 1) `t` seconds after its start: a 1 kHz sine
/// (1.5 kHz on the bar's first beat) dying away in [`CLICK_SECONDS`].
pub fn click_wave(t: f64, first: bool) -> f32 {
    if !(0.0..CLICK_SECONDS).contains(&t) {
        return 0.0;
    }
    let freq = if first { 1500.0 } else { 1000.0 };
    ((-t / 0.008).exp() * (TAU * freq * t).sin()) as f32
}

/// The audio thread's state. [`Renderer::render`] fills one buffer.
pub struct Renderer {
    sample_rate: f64,
    channels: usize,
    playing: bool,
    frame: u64,
    bpm: f64,
    beats_per_bar: u32,
    master_gain: f32,
    buses: [Bus; MAX_PROJECTS],
    loop_bars: Option<(u32, u32)>,
    click: Option<f32>,
    test_tone: bool,
    /// Frames the test tone has sounded (it runs while stopped too).
    tone_frame: u64,
    parts: [[Part; MAX_PARTS]; MAX_PROJECTS],
    clips: [[Clip; MAX_CLIPS]; MAX_PROJECTS],
    /// Each project's clip slots with samples, one bit each (so a buffer
    /// looks only at those).
    clips_in: [u64; MAX_PROJECTS],
    /// Armed to record (`Some` until `Disarm`, also after the count-in).
    arm: Option<Arm>,
    probe: Option<Probe>,
    synth: Synth,
    feed: Feed,
    shared: Arc<Shared>,
}

impl Renderer {
    pub fn new(sample_rate: u32, channels: u16, feed: Feed, shared: Arc<Shared>) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            channels: usize::from(channels.max(1)),
            playing: false,
            frame: 0,
            bpm: 120.0,
            beats_per_bar: 4,
            master_gain: 1.0,
            buses: [Bus::default(); MAX_PROJECTS],
            loop_bars: None,
            click: None,
            test_tone: false,
            tone_frame: 0,
            parts: std::array::from_fn(|_| std::array::from_fn(|_| Part::default())),
            clips: std::array::from_fn(|_| std::array::from_fn(|_| Clip::default())),
            clips_in: [0; MAX_PROJECTS],
            arm: None,
            probe: None,
            synth: Synth::new(f64::from(sample_rate)),
            feed,
            shared,
        }
    }

    /// Frames per tick at the tempo (`bpm` counts quarter notes).
    fn tick_frames(&self) -> f64 {
        self.sample_rate * 60.0 / (self.bpm * f64::from(TICKS_PER_QUARTER))
    }

    /// Every part's next note from the transport's position, and the
    /// pitched notes let go (after a jump or a tempo change).
    fn resync(&mut self) {
        let tick_frames = self.tick_frames();
        let tick = self.frame as f64 / tick_frames;
        for part in self.parts.iter_mut().flatten() {
            part.find(tick);
        }
        for clip in self.clips.iter_mut().flatten() {
            clip.start = (clip.place.tick as f64 * tick_frames).round() as u64;
        }
        self.synth.release_all();
    }

    /// Gives a box back to the main thread to free (leaked if the trash is
    /// full, rather than freed here).
    fn discard(&mut self, trash: Trash) {
        if let Err(rtrb::PushError::Full(trash)) = self.feed.trash.push(trash) {
            std::mem::forget(trash);
        }
    }

    /// Empties a clip slot.
    fn clear_clip(&mut self, project: usize, clip: usize) {
        self.clips_in[project] &= !(1 << clip);
        let slot = &mut self.clips[project][clip];
        slot.place = ClipPlace::default();
        if let Some(old) = slot.audio.take() {
            self.discard(Trash::Clip(old));
        }
    }

    fn apply(&mut self, command: Command) {
        match command {
            Command::Play => {
                self.playing = true;
                self.resync();
            }
            Command::Stop => {
                self.playing = false;
                self.synth.release_all();
            }
            Command::Arm { count_in_beats } => {
                self.playing = false;
                self.arm = Some(Arm {
                    beats: count_in_beats.max(1),
                    counted: None,
                });
            }
            Command::Probe { every_frames } => {
                self.playing = false;
                self.synth.release_all();
                self.probe = Some(Probe {
                    every: every_frames.max(1),
                    counted: None,
                });
            }
            Command::ProbeStop => self.probe = None,
            Command::Disarm => {
                self.arm = None;
                self.playing = false;
                self.synth.release_all();
                self.shared.counting_in.store(false, Ordering::Relaxed);
            }
            Command::Seek(frame) => {
                self.frame = frame;
                self.resync();
            }
            Command::Tempo { bpm, beats_per_bar } => {
                self.bpm = bpm;
                self.beats_per_bar = beats_per_bar.max(1);
                self.resync();
            }
            Command::Part {
                project,
                part,
                data,
            } => {
                if project < MAX_PROJECTS && part < MAX_PARTS {
                    self.synth.cut(project, part);
                    let tick = self.frame as f64 / self.tick_frames();
                    let slot = &mut self.parts[project][part];
                    let emptied = data.is_none();
                    let old = std::mem::replace(&mut slot.data, data);
                    slot.find(tick);
                    if emptied {
                        slot.mix = PartMix::default();
                    }
                    if let Some(old) = old {
                        self.discard(Trash::Part(old));
                    }
                } else if let Some(data) = data {
                    self.discard(Trash::Part(data));
                }
            }
            Command::Clip {
                project,
                clip,
                audio,
                place,
            } => {
                if project < MAX_PROJECTS && clip < MAX_CLIPS {
                    self.clear_clip(project, clip);
                    if audio.is_some() {
                        self.clips_in[project] |= 1 << clip;
                    }
                    let tick_frames = self.tick_frames();
                    let slot = &mut self.clips[project][clip];
                    slot.audio = audio;
                    slot.place = place;
                    slot.start = (place.tick as f64 * tick_frames).round() as u64;
                } else if let Some(audio) = audio {
                    self.discard(Trash::Clip(audio));
                }
            }
            Command::ClipPlace {
                project,
                clip,
                place,
            } => {
                if project < MAX_PROJECTS && clip < MAX_CLIPS {
                    let start = (place.tick as f64 * self.tick_frames()).round() as u64;
                    let slot = &mut self.clips[project][clip];
                    slot.place = place;
                    slot.start = start;
                }
            }
            Command::Mix { project, parts } => {
                if let Some(row) = self.parts.get_mut(project) {
                    for (slot, mix) in row.iter_mut().zip(parts) {
                        if let Some(mix) = mix {
                            slot.mix = mix;
                        }
                    }
                }
            }
            Command::Project { slot, bus } => {
                if let Some(b) = self.buses.get_mut(slot) {
                    *b = Bus {
                        on: true,
                        settings: bus,
                    };
                }
            }
            Command::Remove(slot) => {
                if let Some(b) = self.buses.get_mut(slot) {
                    b.on = false;
                    self.synth.cut_project(slot);
                    for i in 0..MAX_PARTS {
                        let part = &mut self.parts[slot][i];
                        part.mix = PartMix::default();
                        if let Some(old) = part.data.take() {
                            self.discard(Trash::Part(old));
                        }
                    }
                    for clip in 0..MAX_CLIPS {
                        self.clear_clip(slot, clip);
                    }
                }
            }
            Command::MasterGain(gain) => self.master_gain = gain,
            Command::Loop(bars) => self.loop_bars = bars.filter(|(a, b)| *a >= 1 && b > a),
            Command::Click { on, gain } => self.click = on.then_some(gain),
            Command::TestTone(on) => self.test_tone = on,
        }
    }

    fn bar_frames(&self) -> f64 {
        self.sample_rate * 60.0 / self.bpm * f64::from(self.beats_per_bar)
    }

    /// The loop's frames, `start..end`, when one is set.
    fn loop_frames(&self) -> Option<(u64, u64)> {
        let (a, b) = self.loop_bars?;
        let bar = self.bar_frames();
        let start = (f64::from(a - 1) * bar).round() as u64;
        let end = (f64::from(b - 1) * bar).round() as u64;
        (end > start).then_some((start, end))
    }

    /// The click at `frame`: a short decaying sine on every beat.
    fn click(&self, frame: u64) -> f32 {
        let beat_frames = self.sample_rate * 60.0 / self.bpm;
        let beat = (frame as f64 / beat_frames).floor();
        let t = (frame as f64 - beat * beat_frames) / self.sample_rate;
        let first = (beat as u64).is_multiple_of(u64::from(self.beats_per_bar));
        CLICK_LEVEL * click_wave(t, first)
    }

    /// One frame of the loopback measurement (see [`Command::Probe`]).
    fn probe(&mut self, index: usize) -> f32 {
        let Some(mut probe) = self.probe else {
            return 0.0;
        };
        let s = &self.shared;
        let Some(counted) = probe.counted else {
            if s.input_flowing.load(Ordering::Relaxed) {
                probe.counted = Some(0);
                self.probe = Some(probe);
            }
            return 0.0;
        };
        let every = probe.every;
        let click = (counted / every) as usize;
        if click > CLICKS {
            s.probe_done.store(true, Ordering::Release);
            self.probe = None;
            return 0.0;
        }
        probe.counted = Some(counted + 1);
        self.probe = Some(probe);
        // Click k sounds from (k + 1) × every.
        if click == 0 {
            return 0.0;
        }
        let offset = counted - click as u64 * every;
        if offset == 0 {
            let at = s.now_ns() + (index as f64 * 1e9 / self.sample_rate) as u64;
            s.probe_ns[click - 1].store(at, Ordering::Relaxed);
        }
        CLICK_LEVEL * click_wave(offset as f64 / self.sample_rate, false)
    }

    /// Starts every note whose tick the transport has reached.
    fn start_notes(&mut self, tick_frames: f64) {
        let now = self.frame as f64 / tick_frames;
        for (project, bus) in self.buses.iter().enumerate() {
            if !bus.on {
                continue;
            }
            for (i, part) in self.parts[project].iter_mut().enumerate() {
                let Some(data) = part.data.as_ref() else {
                    continue;
                };
                while let Some(n) = data.notes.get(part.next) {
                    if n.tick as f64 > now {
                        break;
                    }
                    let hold = (f64::from(n.ticks) * tick_frames) as u64;
                    self.synth
                        .note_on(project, i, data.instrument, n.key, n.velocity, hold);
                    part.next += 1;
                }
            }
        }
    }

    /// The project's clips at the transport's frame (stereo).
    fn clips(&self, project: usize) -> [f32; 2] {
        let mut v = [0.0f32; 2];
        let mut left = self.clips_in[project];
        while left != 0 {
            let i = left.trailing_zeros() as usize;
            left &= left - 1;
            let clip = &self.clips[project][i];
            let Some(audio) = clip.audio.as_ref() else {
                continue;
            };
            if clip.place.mute || self.frame < clip.start {
                continue;
            }
            let at = (self.frame - clip.start) as usize;
            if at < audio.frames() {
                let [l, r] = audio.frame(at);
                v[0] += l * clip.place.gain;
                v[1] += r * clip.place.gain;
            }
        }
        v
    }

    /// One frame of an armed recording before the transport moves: waits
    /// for the input, then counts in (clicks whether the click is on or
    /// not), then starts playing and says where and when. `index` = the
    /// frame's place in this buffer.
    fn count_in(&mut self, index: usize, beat_frames: f64) -> f32 {
        let Some(mut arm) = self.arm else {
            return 0.0;
        };
        let mut v = 0.0;
        match arm.counted {
            None => {
                if self.shared.input_flowing.load(Ordering::Relaxed) {
                    arm.counted = Some(0);
                    self.shared.counting_in.store(true, Ordering::Relaxed);
                }
            }
            Some(counted) => {
                let total = (f64::from(arm.beats) * beat_frames).round() as u64;
                if counted < total {
                    v = self.click(counted) * self.click.unwrap_or(1.0);
                    arm.counted = Some(counted + 1);
                } else {
                    self.playing = true;
                    self.resync();
                    let s = &self.shared;
                    let at = s.now_ns() + (index as f64 * 1e9 / self.sample_rate) as u64;
                    s.record_start_frame.store(self.frame, Ordering::Relaxed);
                    s.record_start_ns.store(at, Ordering::Relaxed);
                    // Playing before started: a reader that sees started
                    // (Acquire) sees the transport moving and the place.
                    s.playing.store(true, Ordering::Relaxed);
                    s.counting_in.store(false, Ordering::Relaxed);
                    s.record_started.store(true, Ordering::Release);
                }
            }
        }
        self.arm = Some(arm);
        v
    }

    fn tone(&self, slot: usize, frame: u64) -> f32 {
        let t = frame as f64 / self.sample_rate;
        TONE_LEVEL * (TAU * TONES[slot] * t).sin() as f32
    }

    /// Fills `out` (interleaved, `channels` per frame).
    pub fn render(&mut self, out: &mut [f32]) {
        while let Ok(command) = self.feed.commands.pop() {
            self.apply(command);
        }
        let frames = out.len() / self.channels;
        let mut peaks = [[0.0f32; 2]; MAX_PROJECTS + 1];
        let mut part_peaks = [[0.0f32; MAX_PARTS]; MAX_PROJECTS];
        let looping = if self.arm.is_some() {
            None
        } else {
            self.loop_frames()
        };
        let beat_frames = self.sample_rate * 60.0 / self.bpm;
        let tone_step = TAU * TONES[0] / self.sample_rate;
        let tick_frames = self.tick_frames();
        for (index, chunk) in out.chunks_exact_mut(self.channels).enumerate() {
            let mut mix = [0.0f32; 2];
            if self.arm.is_some() && !self.playing {
                let v = self.count_in(index, beat_frames);
                mix[0] += v;
                mix[1] += v;
            }
            if self.probe.is_some() && !self.playing {
                let v = self.probe(index);
                mix[0] += v;
                mix[1] += v;
            }
            // The test tone would bury the loopback's clicks.
            if self.test_tone && self.probe.is_none() {
                let v = TONE_LEVEL * (tone_step * self.tone_frame as f64).sin() as f32;
                mix[0] += v;
                mix[1] += v;
                self.tone_frame += 1;
            }
            if self.playing {
                self.start_notes(tick_frames);
            }
            // Parts ring on after a stop (their release), so the synth runs
            // whether the transport plays or not.
            let mut voices = [[0.0f32; MAX_PARTS]; MAX_PROJECTS];
            self.synth.render(&mut voices);
            if self.playing
                && let Some(gain) = self.click
            {
                let v = self.click(self.frame) * gain;
                mix[0] += v;
                mix[1] += v;
            }
            {
                for (slot, bus) in self.buses.iter().enumerate() {
                    if !bus.on {
                        continue;
                    }
                    let s = &bus.settings;
                    let mut v = 0.0;
                    if s.tone && self.playing {
                        v += self.tone(slot, self.frame);
                    }
                    let clips = if self.playing {
                        self.clips(slot)
                    } else {
                        [0.0; 2]
                    };
                    for (i, part) in self.parts[slot].iter().enumerate() {
                        let p = if part.mix.mute {
                            0.0
                        } else {
                            voices[slot][i] * part.mix.gain
                        };
                        part_peaks[slot][i] = part_peaks[slot][i].max(p.abs());
                        v += p;
                    }
                    let gain = if s.mute { 0.0 } else { s.gain };
                    let p = &mut peaks[slot + 1];
                    for c in 0..2 {
                        let out = (v + clips[c]) * gain;
                        p[c] = p[c].max(out.abs());
                        mix[c] += out;
                    }
                }
            }
            if self.playing {
                self.frame += 1;
                if let Some((start, end)) = looping
                    && self.frame >= end
                {
                    self.frame = start;
                    self.resync();
                }
            }
            for (c, m) in mix.iter_mut().enumerate() {
                *m = (*m * self.master_gain).clamp(-1.0, 1.0);
                peaks[0][c] = peaks[0][c].max(m.abs());
            }
            match chunk {
                [mono] => *mono = 0.5 * (mix[0] + mix[1]),
                [left, right, rest @ ..] => {
                    *left = mix[0];
                    *right = mix[1];
                    rest.fill(0.0);
                }
                [] => {}
            }
        }
        for (i, pair) in peaks.iter().enumerate() {
            self.shared.hold(2 * i, pair[0]);
            self.shared.hold(2 * i + 1, pair[1]);
        }
        for (p, row) in part_peaks.iter().enumerate() {
            for (i, v) in row.iter().enumerate() {
                hold_peak(&self.shared.part_peaks[p][i], *v);
            }
        }
        let s = &self.shared;
        s.frame.store(self.frame, Ordering::Relaxed);
        s.playing.store(self.playing, Ordering::Relaxed);
        s.callbacks.fetch_add(1, Ordering::Relaxed);
        s.last_frames.store(frames as u32, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn renderer(channels: u16) -> (Renderer, Controls, Arc<Shared>) {
        let (tx, rx) = channel(64);
        let shared = Arc::new(Shared::default());
        (
            Renderer::new(48_000, channels, rx, shared.clone()),
            tx,
            shared,
        )
    }

    #[test]
    fn silent_and_still_until_played() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        let mut out = vec![1.0; 960];
        r.render(&mut out);
        assert!(out.iter().all(|&v| v == 0.0));
        assert_eq!(shared.frame.load(Ordering::Relaxed), 0);
        assert_eq!(shared.last_frames.load(Ordering::Relaxed), 480);

        tx.push(Command::Play).unwrap();
        r.render(&mut out);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 480);
        assert!(shared.playing.load(Ordering::Relaxed));
        assert!(out.iter().any(|&v| v != 0.0), "the click on beat 1");
    }

    #[test]
    fn clicks_fall_on_the_beats() {
        let (mut r, mut tx, _) = renderer(1);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Tempo {
            bpm: 120.0,
            beats_per_bar: 4,
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        // One second at 120 bpm: beats at 0 and 0.5 s.
        let mut out = vec![0.0; 48_000];
        r.render(&mut out);
        let loud =
            |range: std::ops::Range<usize>| out[range].iter().fold(0.0f32, |m, v| m.max(v.abs()));
        assert!(loud(0..1440) > 0.1);
        assert!(loud(1440..24_000) < 1e-6, "silent between clicks");
        assert!(loud(24_000..25_440) > 0.1);
        assert!(loud(25_440..48_000) < 1e-6);
    }

    #[test]
    fn projects_sum_into_the_master_and_each_has_its_meter() {
        let (mut r, mut tx, shared) = renderer(2);
        let tone = BusSettings {
            tone: true,
            ..BusSettings::default()
        };
        tx.push(Command::Project { slot: 0, bus: tone }).unwrap();
        tx.push(Command::Project {
            slot: 1,
            bus: BusSettings { gain: 0.5, ..tone },
        })
        .unwrap();
        tx.push(Command::Project {
            slot: 2,
            bus: BusSettings { mute: true, ..tone },
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 9600];
        r.render(&mut out);
        let peaks = shared.take_peaks();
        assert!((peaks[1][0] - TONE_LEVEL).abs() < 0.01);
        assert!((peaks[2][0] - TONE_LEVEL / 2.0).abs() < 0.01);
        assert_eq!(peaks[3], [0.0, 0.0], "muted");
        assert_eq!(peaks[4], [0.0, 0.0], "off");
        assert!(peaks[0][0] > TONE_LEVEL, "both sound in the master");
        assert!(peaks[0][0] <= TONE_LEVEL * 1.5 + 0.01);
        assert_eq!(shared.take_peaks()[0], [0.0, 0.0], "taken");

        tx.push(Command::Remove(0)).unwrap();
        tx.push(Command::MasterGain(0.0)).unwrap();
        r.render(&mut out);
        let peaks = shared.take_peaks();
        assert_eq!(peaks[1], [0.0, 0.0]);
        assert_eq!(peaks[0], [0.0, 0.0], "master gain 0");
    }

    #[test]
    fn seek_and_stop_keep_the_position() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Seek(96_000)).unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 200];
        r.render(&mut out);
        tx.push(Command::Stop).unwrap();
        r.render(&mut out);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 96_100);
        assert!(!shared.playing.load(Ordering::Relaxed));
    }

    #[test]
    fn a_loop_goes_back_to_its_first_bar() {
        let (mut r, mut tx, shared) = renderer(1);
        // 4/4 at 120 bpm, 48 kHz: a bar is 2 s = 96 000 frames.
        tx.push(Command::Loop(Some((2, 3)))).unwrap();
        tx.push(Command::Seek(96_000 * 2 - 100)).unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 300];
        r.render(&mut out);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 96_000 + 200);

        // A loop that is no range is no loop.
        tx.push(Command::Loop(Some((3, 3)))).unwrap();
        r.render(&mut out);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 96_000 + 500);
        tx.push(Command::Loop(None)).unwrap();
        r.render(&mut out);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 96_000 + 800);
    }

    #[test]
    fn the_test_tone_sounds_while_stopped_and_the_click_only_while_playing() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        let mut out = vec![0.0; 9600];
        r.render(&mut out);
        assert!(out.iter().all(|&v| v == 0.0), "stopped: no click");

        tx.push(Command::TestTone(true)).unwrap();
        r.render(&mut out);
        assert!((shared.take_peaks()[0][0] - TONE_LEVEL).abs() < 0.01);
        assert_eq!(shared.frame.load(Ordering::Relaxed), 0, "still stopped");

        tx.push(Command::TestTone(false)).unwrap();
        tx.push(Command::Click {
            on: true,
            gain: 0.5,
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        r.render(&mut out);
        let peak = shared.take_peaks()[0][0];
        assert!(peak > 0.1 && peak <= CLICK_LEVEL * 0.5 + 1e-3, "{peak}");
        tx.push(Command::Click {
            on: false,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Seek(0)).unwrap();
        r.render(&mut out);
        assert_eq!(shared.take_peaks()[0], [0.0, 0.0], "click off");
    }

    fn part(instrument: Instrument, notes: &[(u64, u32, u8)]) -> Option<Box<PartData>> {
        Some(Box::new(PartData {
            instrument,
            notes: notes
                .iter()
                .map(|&(tick, ticks, key)| Note {
                    tick,
                    ticks,
                    key,
                    velocity: 100,
                })
                .collect(),
        }))
    }

    /// The loudest sample of each part of project 0 over `frames`.
    fn play(r: &mut Renderer, shared: &Shared, frames: usize) -> [f32; MAX_PARTS] {
        let mut out = vec![0.0; frames * 2];
        r.render(&mut out);
        shared.take_part_peaks()[0]
    }

    #[test]
    fn parts_play_their_notes_on_time() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        // 120 bpm at 48 kHz: a quarter (960 ticks) is 24 000 frames.
        tx.push(Command::Part {
            project: 0,
            part: 0,
            data: part(Instrument::Lead, &[(960, 480, 69)]),
        })
        .unwrap();
        tx.push(Command::Part {
            project: 0,
            part: 1,
            data: part(Instrument::Drums, &[(0, 240, 36)]),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let p = play(&mut r, &shared, 12_000);
        assert_eq!(p[0], 0.0, "the melody waits for beat 2");
        assert!(p[1] > 0.1, "the kick on beat 1");
        play(&mut r, &shared, 12_000);
        let p = play(&mut r, &shared, 6_000);
        assert!(p[0] > 0.05, "the melody on beat 2");
        // The eighth ends at 36 000 frames, then its 60 ms release.
        play(&mut r, &shared, 10_000);
        let p = play(&mut r, &shared, 10_000);
        assert!(p[0] < 1e-6, "its eighth is over");
    }

    #[test]
    fn a_scene_mutes_parts_at_once_and_a_seek_starts_from_there() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        let beats: Vec<(u64, u32, u8)> = (0..16).map(|b| (b * 960, 900, 40)).collect();
        for part in 0..2 {
            tx.push(Command::Part {
                project: 0,
                part,
                data: part_of(&beats),
            })
            .unwrap();
        }
        let mut parts = [None; MAX_PARTS];
        parts[0] = Some(PartMix {
            mute: true,
            gain: 1.0,
        });
        parts[1] = Some(PartMix {
            mute: false,
            gain: 0.5,
        });
        tx.push(Command::Mix { project: 0, parts }).unwrap();
        tx.push(Command::Seek(24_000 * 4)).unwrap();
        tx.push(Command::Play).unwrap();
        let p = play(&mut r, &shared, 4_800);
        assert_eq!(p[0], 0.0, "muted");
        assert!(p[1] > 0.02, "bar 2 sounds at once after the seek");
        assert_eq!(r.parts[0][1].next, 5, "beats before the seek are skipped");
    }

    fn part_of(notes: &[(u64, u32, u8)]) -> Option<Box<PartData>> {
        part(Instrument::Bass, notes)
    }

    #[test]
    fn a_loop_starts_its_notes_again_and_old_parts_go_to_the_trash() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Part {
            project: 0,
            part: 0,
            data: part(Instrument::Drums, &[(0, 100, 38)]),
        })
        .unwrap();
        tx.push(Command::Loop(Some((1, 2)))).unwrap();
        tx.push(Command::Play).unwrap();
        // One bar (96 000 frames) and a bit: the snare sounds again.
        play(&mut r, &shared, 90_000);
        let p = play(&mut r, &shared, 6_000 + 4_800);
        assert!(p[0] > 0.1, "the loop's first beat again");

        tx.push(Command::Part {
            project: 0,
            part: 0,
            data: part(Instrument::Drums, &[]),
        })
        .unwrap();
        tx.push(Command::Remove(0)).unwrap();
        play(&mut r, &shared, 10);
        let mut freed = 0;
        while tx.trash.pop().is_ok() {
            freed += 1;
        }
        assert_eq!(freed, 2, "the replaced part and the removed one");
        assert!(r.parts[0][0].data.is_none());
    }

    /// A clip of `frames` frames: left = 0.5, right = −0.25.
    fn clip_of(frames: usize) -> Option<Box<ClipAudio>> {
        Some(Box::new(ClipAudio {
            channels: 2,
            samples: [0.5, -0.25].repeat(frames),
        }))
    }

    /// The project's left and right peaks over `frames`.
    fn bus_peak(r: &mut Renderer, shared: &Shared, frames: usize) -> [f32; 2] {
        let mut out = vec![0.0; frames * 2];
        r.render(&mut out);
        shared.take_peaks()[1]
    }

    #[test]
    fn clips_sound_from_their_tick_and_follow_seeks_loops_and_tempo() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        // 120 bpm at 48 kHz: beat 2 (960 ticks) is frame 24 000; the clip
        // lasts 1 000 frames.
        let place = ClipPlace {
            tick: 960,
            ..ClipPlace::default()
        };
        tx.push(Command::Clip {
            project: 0,
            clip: 3,
            audio: clip_of(1_000),
            place,
        })
        .unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0], "stopped");
        tx.push(Command::Seek(0)).unwrap();
        tx.push(Command::Play).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 24_000), [0.0, 0.0], "before");
        assert_eq!(bus_peak(&mut r, &shared, 1_000), [0.5, 0.25], "stereo");
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0], "over");

        // A seek into the clip plays its middle.
        tx.push(Command::Seek(24_500)).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 500), [0.5, 0.25]);
        assert_eq!(bus_peak(&mut r, &shared, 10), [0.0, 0.0]);

        // At 60 bpm beat 2 is frame 48 000.
        tx.push(Command::Tempo {
            bpm: 60.0,
            beats_per_bar: 4,
        })
        .unwrap();
        tx.push(Command::Seek(47_000)).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 1_000), [0.0, 0.0]);
        assert_eq!(bus_peak(&mut r, &shared, 10), [0.5, 0.25]);

        // A loop of bar 1 (4 s) starts it again.
        tx.push(Command::Loop(Some((1, 2)))).unwrap();
        tx.push(Command::Seek(192_000 - 10)).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 47_000), [0.0, 0.0]);
        assert_eq!(bus_peak(&mut r, &shared, 1_100), [0.5, 0.25]);

        // Gain and mute without the samples changing.
        tx.push(Command::Loop(None)).unwrap();
        tx.push(Command::ClipPlace {
            project: 0,
            clip: 3,
            place: ClipPlace {
                tick: 0,
                gain: 0.5,
                mute: false,
            },
        })
        .unwrap();
        tx.push(Command::Seek(0)).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 10), [0.25, 0.125]);
        tx.push(Command::ClipPlace {
            project: 0,
            clip: 3,
            place: ClipPlace {
                mute: true,
                ..ClipPlace::default()
            },
        })
        .unwrap();
        tx.push(Command::Seek(0)).unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 10), [0.0, 0.0], "muted");

        // A replaced clip and a removed project's go to the trash.
        tx.push(Command::Clip {
            project: 0,
            clip: 3,
            audio: clip_of(10),
            place: ClipPlace::default(),
        })
        .unwrap();
        tx.push(Command::Remove(0)).unwrap();
        bus_peak(&mut r, &shared, 10);
        let mut freed = 0;
        while let Ok(Trash::Clip(_)) = tx.trash.pop() {
            freed += 1;
        }
        assert_eq!(freed, 2);
        assert_eq!(r.clips_in[0], 0);
    }

    #[test]
    fn a_recording_waits_for_the_input_counts_in_one_bar_then_plays() {
        let (mut r, mut tx, shared) = renderer(1);
        // 120 bpm, 4/4 at 48 kHz: a beat is 24 000 frames, a bar 96 000.
        tx.push(Command::Seek(96_000)).unwrap();
        tx.push(Command::Loop(Some((2, 3)))).unwrap();
        tx.push(Command::Arm { count_in_beats: 4 }).unwrap();
        let mut out = vec![0.0; 24_000];
        r.render(&mut out);
        assert!(out.iter().all(|&v| v == 0.0), "no input yet: silent");
        assert!(!shared.counting_in.load(Ordering::Relaxed));

        shared.input_flowing.store(true, Ordering::Relaxed);
        let mut bar = vec![0.0; 96_000];
        r.render(&mut bar);
        assert!(shared.counting_in.load(Ordering::Relaxed));
        let loud =
            |b: &[f32], at: usize| b[at..at + 1_000].iter().fold(0.0f32, |m, v| m.max(v.abs()));
        for beat in 0..4 {
            assert!(
                loud(&bar, beat * 24_000) > 0.1,
                "click {beat} (the click is off)"
            );
        }
        assert_eq!(shared.frame.load(Ordering::Relaxed), 96_000, "still");
        assert!(!shared.record_started.load(Ordering::Relaxed));

        let before = shared.now_ns();
        r.render(&mut out[..100]);
        assert!(shared.record_started.load(Ordering::Relaxed));
        assert!(!shared.counting_in.load(Ordering::Relaxed));
        assert_eq!(shared.record_start_frame.load(Ordering::Relaxed), 96_000);
        assert!(shared.record_start_ns.load(Ordering::Relaxed) >= before);
        assert!(shared.playing.load(Ordering::Relaxed));

        // The loop (bars 2–3) is off while armed: it goes straight on.
        let mut long = vec![0.0; 2 * 96_000];
        r.render(&mut long);
        assert!(shared.frame.load(Ordering::Relaxed) > 3 * 96_000);

        tx.push(Command::Disarm).unwrap();
        r.render(&mut out[..10]);
        assert!(!shared.playing.load(Ordering::Relaxed));
    }

    #[test]
    fn a_recording_stopped_during_the_count_in_never_starts() {
        let (mut r, mut tx, shared) = renderer(1);
        shared.input_flowing.store(true, Ordering::Relaxed);
        tx.push(Command::Arm { count_in_beats: 4 }).unwrap();
        let mut out = vec![0.0; 24_000];
        r.render(&mut out);
        tx.push(Command::Disarm).unwrap();
        let mut rest = vec![0.0; 96_000];
        r.render(&mut rest);
        assert!(rest.iter().all(|&v| v == 0.0));
        assert!(!shared.record_started.load(Ordering::Relaxed));
        assert!(!shared.counting_in.load(Ordering::Relaxed));
        assert_eq!(shared.frame.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn the_loopback_clicks_wait_for_the_input_then_sound_and_say_when() {
        let (mut r, mut tx, shared) = renderer(1);
        tx.push(Command::Probe {
            every_frames: 4_800,
        })
        .unwrap();
        let mut out = vec![0.0; 4_800];
        r.render(&mut out);
        assert!(out.iter().all(|&v| v == 0.0), "waits for the input");
        shared.input_flowing.store(true, Ordering::Relaxed);
        let before = shared.now_ns();
        // One wait, CLICKS clicks, then done.
        let mut out = vec![0.0; 4_800 * (CLICKS + 2)];
        r.render(&mut out);
        assert!(shared.probe_done.load(Ordering::Acquire));
        // The output's first frame here is the input's first frame: click k
        // starts at (k + 1) × 4 800 (+1 for the frame that saw the input).
        for (k, sent) in shared.probe_ns.iter().enumerate() {
            let start = (k + 1) * 4_800 + 1;
            assert_eq!(out[start - 1], 0.0, "{k}");
            let loud = out[start..start + 48].iter().any(|v| v.abs() > 0.1);
            assert!(loud, "click {k}");
            let ns = sent.load(Ordering::Relaxed);
            let late = ns - before;
            let want = start as f64 / 48_000.0 * 1e9;
            assert!((late as f64) >= want, "{k}: {late} < {want}");
        }
        assert!(out[(CLICKS + 1) * 4_800 + 1..].iter().all(|&v| v == 0.0));
        // The transport never moved.
        assert_eq!(shared.frame.load(Ordering::Relaxed), 0);
        assert!(!shared.playing.load(Ordering::Relaxed));
    }
}
