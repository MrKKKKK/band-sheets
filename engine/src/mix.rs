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
//! The mixer (D7-1, docs/mix-design.md §2): each project has fixed channel
//! slots, [`PART_CHANNELS`] for its parts (the same number as the part's
//! slot), [`TRACK_CHANNELS`] for its audio tracks (a clip sounds on its
//! track's channel, [`ClipPlace::channel`], or straight into the bus
//! without one) and [`RETURN_CHANNELS`] returns. A channel has a fader
//! gain, a pan, a mute and a post-fader send to each return; returns have
//! gain, pan and mute and go into the bus too. A part's own mute and gain
//! ([`PartMix`], the scene) come before its channel. The sources are
//! made frame by frame into blocks of at most [`BLOCK`] frames, then each
//! channel is mixed a block at a time, its gains and sends moving
//! smoothly across the block when they change.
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
//! Inserts (D7-3, docs/mix-design.md §3): each channel, and each
//! project's bus (the `master` channel, [`BUS_CHAIN`]), has up to
//! [`MAX_INSERTS`] effects ([`Effect`], a plugin loaded on the main thread)
//! run in order on its block before the fader (a part's mono channel turns
//! stereo when it has one). A channel with inserts runs every block, so a
//! reverb's tail goes on after its sound stops. An effect that gives NaN or
//! infinity is silenced for that block, then passed by until replaced
//! ([`Trash::Stopped`]).
//!
//! Decks (#240, docs/attacca-design.md §2): the song clocks. Each project
//! is on one of [`DECKS`] decks, each with its own place, tempo and time
//! signature; every project of a deck plays by its clock, and `now` is the
//! deck the transport commands, the loop, the click and the meters' place
//! are about. Each deck's clicks have a delay line of their own. All
//! projects are on deck 0 until one is moved ([`Command::Deck`]).
//!
//! The next song without a gap ([`Command::Next`]): a project on the other
//! deck waits, silent and not processed, until the song that plays reaches
//! its end; a block ends there, so the next one starts on that very frame
//! (earlier by `lead`, the difference of their latencies, so what is heard
//! meets). `now` then moves to it, and the last song rings on: no new
//! notes, its sources out in [`RING_SOURCES`], its buses (reverbs) silent
//! after [`RING_SECONDS`]; then it is not processed any more and waits to
//! be removed. A jump, a stop or a loop before the end takes back a next
//! song that has begun early; the reservation stays.
//!
//! Latency compensation (D7-3c, docs/mix-design.md §7): the server works
//! out how late each path is ([`crate::compensate`]) and gives the audio
//! thread a [`Delay`] for each place that must wait ([`DelayAt`]): a
//! channel after its inserts (so every channel is as late as the latest
//! one; a bypassed or stopped insert's latency is made up too), what goes
//! straight into a bus, the channels' sum before the returns come in, a
//! bus after its inserts (projects lined up), and the click (heard with
//! the song; the loopback's clicks and the test tone are not delayed). A
//! take's first beat is stamped when it is heard: the click's delay after
//! it was rendered.
//!
//! The send bus (D8-1, docs/syncroom-design.md, [`crate::send`]): while a
//! SYNCROOM bridge runs, the live input (and the song, when it is sent)
//! goes through it every block, and what it gives back is heard with the
//! song and the click, under the master gain but outside the song's
//! meters. The bridge's latency moves nothing else.
//!
//! A part's notes and a clip's samples come in a `Box` built off the audio
//! thread; the box it replaces goes back through the trash ring
//! ([`Controls::empty_trash`]) so the audio thread never frees memory
//! either.

use std::f64::consts::TAU;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Instant;

use crate::clip::{ClipAudio, Edge, Envelope, MAX_CLIPS};
use crate::detect::CLICKS;
use crate::live::LiveReader;
use crate::loudness::{ShortTerm, TruePeak};
use crate::send::{Bridge, SendBus, SendSettings};
use crate::synth::{HELD, Instrument, MAX_PARTS, Synth};
use crate::take_clock::Stamp;

/// Ticks per quarter note of the parts' events.
pub const TICKS_PER_QUARTER: u32 = 960;

/// Projects mixed at once (parent projects and SYNCROOM, D8, sum several
/// into one bus). Slots are fixed so the audio thread never allocates.
pub const MAX_PROJECTS: usize = 8;

/// The song clocks: the song that plays, and the one before or after it
/// (#240).
pub const DECKS: usize = 2;

/// How long an ended song's notes and clips fade, and when its buses are
/// silent (over the last [`RING_FADE`]), in seconds.
pub const RING_SOURCES: f64 = 1.0;
pub const RING_SECONDS: f64 = 4.0;
const RING_FADE: f64 = 0.5;

/// A project's channels: one per part slot, then its audio tracks, then
/// its returns.
pub const PART_CHANNELS: usize = MAX_PARTS;
pub const TRACK_CHANNELS: usize = 24;
pub const RETURN_CHANNELS: usize = 8;
pub const MAX_CHANNELS: usize = PART_CHANNELS + TRACK_CHANNELS + RETURN_CHANNELS;
/// The first track channel and the first return.
pub const FIRST_TRACK: usize = PART_CHANNELS;
pub const FIRST_RETURN: usize = PART_CHANNELS + TRACK_CHANNELS;
/// What plays notes in a project: its part slots, then a MIDI track (D11)
/// per track channel. A source's number is its channel's.
pub const SOURCES: usize = FIRST_RETURN;

/// The most frames mixed at once (a buffer is cut into blocks of this).
pub const BLOCK: usize = 512;

/// The most inserts on one channel (D7-3).
pub const MAX_INSERTS: usize = 8;
/// The chain index of a project's bus (`master`): after its channels'.
pub const BUS_CHAIN: usize = MAX_CHANNELS;

/// A delay line (D7-3c): stereo, `frames` long, built off the audio thread.
pub struct Delay {
    sides: [Vec<f32>; 2],
    pos: usize,
}

impl Delay {
    pub fn new(frames: usize) -> Box<Self> {
        let frames = frames.max(1);
        Box::new(Self {
            sides: [vec![0.0; frames], vec![0.0; frames]],
            pos: 0,
        })
    }

    pub fn frames(&self) -> usize {
        self.sides[0].len()
    }

    /// Delays `l` and `r` (the same length) in place.
    fn run(&mut self, l: &mut [f32], r: &mut [f32]) {
        let len = self.frames();
        let n = l.len();
        for (side, x) in [l, r].into_iter().enumerate() {
            let line = &mut self.sides[side];
            let mut p = self.pos;
            for v in x.iter_mut() {
                std::mem::swap(v, &mut line[p]);
                p += 1;
                if p == len {
                    p = 0;
                }
            }
        }
        self.pos = (self.pos + n) % len;
    }

    /// Nothing waits in it any more.
    fn clear(&mut self) {
        for side in &mut self.sides {
            side.fill(0.0);
        }
    }
}

impl std::fmt::Debug for Delay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Delay({})", self.frames())
    }
}

/// Where a [`Delay`] waits (D7-3c).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DelayAt {
    /// After a chain's inserts (`chain` ≤ [`BUS_CHAIN`]; the bus's also
    /// lines its project up with the others of its deck).
    Chain { project: usize, chain: usize },
    /// What goes straight into a project's bus (a clip without a track,
    /// the project's test tone), before the channels come in.
    Direct(usize),
    /// A project's channels summed, before its returns come in.
    Dry(usize),
    /// A deck's click (the count-in too).
    Click(usize),
}

/// An effect on the audio thread (a plugin's processing side, D7-3): one
/// stereo block of at most [`BLOCK`] frames from `input` into `output` (the
/// same length). Built and dropped off the audio thread.
pub trait Effect: Send {
    fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], playing: bool);
}

/// One insert of a [`Command::Chain`]: `effect` for a new one, none to keep
/// the one already running with this `serial`.
pub struct ChainSlot {
    pub serial: u64,
    pub bypass: bool,
    pub effect: Option<Box<dyn Effect>>,
}

impl std::fmt::Debug for ChainSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChainSlot")
            .field("serial", &self.serial)
            .field("bypass", &self.bypass)
            .field("effect", &self.effect.is_some())
            .finish()
    }
}

/// A running insert.
struct Insert {
    serial: u64,
    bypass: bool,
    /// Gave NaN or infinity: silent until replaced.
    stopped: bool,
    effect: Box<dyn Effect>,
}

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
    /// Its track's channel (0 … [`TRACK_CHANNELS`]), None = straight into
    /// the project's bus.
    pub channel: Option<u8>,
    /// What happens at its two ends (D14).
    pub start: Edge,
    pub end: Edge,
}

impl Default for ClipPlace {
    fn default() -> Self {
        Self {
            tick: 0,
            gain: 1.0,
            mute: false,
            channel: None,
            start: Edge::Plain,
            end: Edge::Plain,
        }
    }
}

/// A channel's fader: gain (linear), pan (−1 left … 1 right), mute and a
/// post-fader send to each return (linear; a return's own are ignored).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChannelSettings {
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
    pub sends: [f32; RETURN_CHANNELS],
}

impl Default for ChannelSettings {
    fn default() -> Self {
        Self {
            gain: 1.0,
            pan: 0.0,
            mute: false,
            sends: [0.0; RETURN_CHANNELS],
        }
    }
}

impl ChannelSettings {
    /// The left and right gains: the fader times the pan, 0 dB on both
    /// sides at the centre, the far side falling to silence (a cosine) as
    /// the pan moves away from it. The same for mono and stereo.
    pub fn gains(&self) -> [f32; 2] {
        if self.mute {
            return [0.0; 2];
        }
        let pan = self.pan.clamp(-1.0, 1.0);
        // cos(π/2) is −4e-8 in f32: never below silence.
        let fall = |p: f32| (p * std::f32::consts::FRAC_PI_2).cos().max(0.0);
        let (l, r) = if pan < 0.0 {
            (1.0, fall(-pan))
        } else {
            (fall(pan), 1.0)
        };
        [self.gain * l, self.gain * r]
    }

    /// The sends as heard: none while muted.
    fn heard_sends(&self) -> [f32; RETURN_CHANNELS] {
        if self.mute {
            [0.0; RETURN_CHANNELS]
        } else {
            self.sends
        }
    }
}

/// The song on the other deck starts where the one that plays ends (#240).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Next {
    /// The deck of the song that ends: once another one plays, this is late
    /// and means nothing.
    pub deck: usize,
    /// The end of the song that plays, in its ticks.
    pub end_tick: u64,
    /// Frames the next song starts before that (after it when negative):
    /// how much later it sounds.
    pub lead: i64,
}

/// A change for the audio thread.
#[derive(Debug)]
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
    /// Fades the song out over this many frames, then stops (moving to
    /// another song, D8-5). The live input and the bridge go on.
    FadeStop(u32),
    /// Move to this frame (sample position).
    Seek(u64),
    /// A deck's tempo.
    Tempo {
        deck: usize,
        bpm: f64,
        beats_per_bar: u32,
    },
    /// Turn a slot on with these settings, or change them.
    Project {
        slot: usize,
        bus: BusSettings,
    },
    /// Put a slot's project on a deck (< [`DECKS`]): it plays by that
    /// deck's clock from now on. A project that goes returns its slot to
    /// deck 0.
    Deck {
        slot: usize,
        deck: usize,
    },
    /// What follows the song that plays (none = nothing).
    Next(Option<Next>),
    /// Turn a slot off.
    Remove(usize),
    MasterGain(f32),
    /// Put a part's or a MIDI track's notes in a slot (`part` <
    /// [`SOURCES`]; None = empty it).
    Part {
        project: usize,
        part: usize,
        data: Option<Box<PartData>>,
    },
    /// Other notes for a part, while the ones that sound go on.
    PartNotes {
        project: usize,
        part: usize,
        data: Box<PartData>,
    },
    /// Mutes and gains of a project's parts (and MIDI tracks) at once (a
    /// scene); `None` keeps that one as it is.
    Mix {
        project: usize,
        parts: [Option<PartMix>; SOURCES],
    },
    /// A key played now on a part or MIDI track that has notes set (maybe
    /// none): it sounds until `velocity` 0 (D11).
    Note {
        project: usize,
        part: usize,
        key: u8,
        velocity: u8,
    },
    /// Put a clip's samples (at the output's rate) in a slot, sounding at
    /// `place` (None = empty it).
    Clip {
        project: usize,
        clip: usize,
        audio: Option<Arc<ClipAudio>>,
        place: ClipPlace,
    },
    /// A channel's fader (`channel` < [`MAX_CHANNELS`]).
    Channel {
        project: usize,
        channel: usize,
        settings: ChannelSettings,
    },
    /// Move a clip, or change its gain, mute or channel, keeping its
    /// samples.
    ClipPlace {
        project: usize,
        clip: usize,
        place: ClipPlace,
    },
    /// Plays after this many beats of clicks (the click on or off) with the
    /// transport still (#240); `Stop` ends the count too.
    CountIn {
        beats: u32,
    },
    /// Record from here: once the input flows, count in this many beats of
    /// clicks (the click on or off), then play. The loop is off until
    /// `Disarm`, unless the recording is `looped` (only MIDI).
    Arm {
        count_in_beats: u32,
        looped: bool,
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
    /// A channel's inserts, in order (`chain` < [`MAX_CHANNELS`], or
    /// [`BUS_CHAIN`] for the bus): what is not in it any more goes to the
    /// trash.
    Chain {
        project: usize,
        chain: usize,
        slots: [Option<ChainSlot>; MAX_INSERTS],
    },
    /// A delay line in place (none = no delay there): the one it replaces
    /// goes to the trash (D7-3c).
    Delay {
        at: DelayAt,
        delay: Option<Box<Delay>>,
    },
    /// What goes into the send bus (D8-1).
    Send(SendSettings),
    /// The live input for the send bus (none = off).
    Live(Option<Box<LiveReader>>),
    /// The send bus's bridge; none = the one running fades out and goes to
    /// the trash.
    Bridge(Option<Bridge>),
}

/// What the audio thread gives back to free.
pub enum Trash {
    Part(Box<PartData>),
    Clip(Arc<ClipAudio>),
    /// An insert taken out (its plugin is closed once this is dropped).
    Effect(Box<dyn Effect>),
    /// The insert with this serial gave NaN or infinity and was stopped.
    Stopped(u64),
    Delay(Box<Delay>),
    Live(Box<LiveReader>),
}

impl std::fmt::Debug for Trash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Trash::Part(_) => f.write_str("Part"),
            Trash::Clip(_) => f.write_str("Clip"),
            Trash::Effect(_) => f.write_str("Effect"),
            Trash::Stopped(serial) => write!(f, "Stopped({serial})"),
            Trash::Delay(_) => f.write_str("Delay"),
            Trash::Live(_) => f.write_str("Live"),
        }
    }
}

/// The ring to the audio thread was full.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Full;

/// The main thread's end of the link to a renderer.
pub struct Controls {
    commands: rtrb::Producer<Command>,
    trash: rtrb::Consumer<Trash>,
    stamps: rtrb::Consumer<Stamp>,
}

/// Stamps the audio thread leaves for the main one: 5 s of the smallest
/// buffers.
const STAMPS: usize = 4_096;

impl Controls {
    /// The buffers stamped since the last call (only while recording).
    pub fn take_stamps(&mut self) -> impl Iterator<Item = Stamp> {
        std::iter::from_fn(|| self.stamps.pop().ok())
    }

    /// Sends a command; [`Full`] when the audio thread has not taken the
    /// earlier ones yet (the command is dropped here).
    pub fn push(&mut self, command: Command) -> Result<(), Full> {
        self.commands.push(command).map_err(|_| Full)
    }

    /// Frees the parts, clips and inserts the audio thread is done with,
    /// and answers the serials of the inserts it stopped.
    pub fn empty_trash(&mut self) -> Vec<u64> {
        let mut stopped = Vec::new();
        while let Ok(trash) = self.trash.pop() {
            if let Trash::Stopped(serial) = trash {
                stopped.push(serial);
            }
        }
        stopped
    }
}

/// The audio thread's end.
pub struct Feed {
    commands: rtrb::Consumer<Command>,
    trash: rtrb::Producer<Trash>,
    stamps: rtrb::Producer<Stamp>,
}

/// A link between the main thread and a new renderer.
pub fn channel(capacity: usize) -> (Controls, Feed) {
    let (tx, rx) = rtrb::RingBuffer::new(capacity);
    let (trash_tx, trash_rx) = rtrb::RingBuffer::new(capacity);
    let (stamps_tx, stamps_rx) = rtrb::RingBuffer::new(STAMPS);
    (
        Controls {
            commands: tx,
            trash: trash_rx,
            stamps: stamps_rx,
        },
        Feed {
            commands: rx,
            trash: trash_tx,
            stamps: stamps_tx,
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
    /// The transport's place, with its deck in the top bit (one value, so
    /// a reader never takes one song's place for the other's): see
    /// [`Shared::place`].
    pub frame: AtomicU64,
    /// The last song still rings on the other deck.
    pub ringing: AtomicBool,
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
    /// Each project's channels' peaks (post-fader L/R), f32 bits.
    channel_peaks: [[[AtomicU32; 2]; MAX_CHANNELS]; MAX_PROJECTS],
    /// The longest render since the last [`Shared::take_cpu`], as a share
    /// of its buffer's duration (f32 bits).
    cpu: AtomicU32,
    /// The song on the master (every project after the master gain, not
    /// the click or the test tones): its short-term loudness in LUFS, the
    /// latest (−∞ for silence), and its true peak since the last
    /// [`Shared::take_loudness`] (linear), f32 bits (D7-4).
    short_term: AtomicU32,
    true_peak: AtomicU32,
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
    /// Each input channel's peak since the last
    /// [`Shared::take_input_channels`] (f32 bits), and how many the open
    /// input has.
    input_channels: [AtomicU32; INPUT_PEAKS],
    pub input_channel_count: AtomicU32,
    /// Input frames the take's ring had no room for.
    pub input_dropped: AtomicU64,
    /// The open input went away (unplugged).
    pub input_lost: AtomicBool,
    /// The send bus (D8-1): what its bridge's sound says of it
    /// (`send::LINK_*`), the peak sent since the last
    /// [`Shared::take_send_peak`] (f32 bits), and the live input: the
    /// seconds waiting to be read (f32 bits) and the times none were.
    pub send_link: AtomicU32,
    send_peak: AtomicU32,
    send_cut: AtomicU32,
    take_cuts: std::sync::Mutex<Vec<Cut>>,
    pub live_held: AtomicU32,
    pub live_gaps: AtomicU64,
    /// Beats left of a [`Command::CountIn`], the one sounding included
    /// (0 = not counting).
    pub count_left: AtomicU32,
    /// Armed and counting in (no transport yet).
    pub counting_in: AtomicBool,
    /// The recording's first transport frame was rendered: at
    /// `record_start_frame`, handed to the output at `record_start_ns`.
    pub record_started: AtomicBool,
    pub record_start_frame: AtomicU64,
    pub record_start_ns: AtomicU64,
    /// How often the loop went back under the recording.
    pub record_laps: AtomicU32,
    /// When each loopback click went to the output (set before
    /// `probe_done`, Release).
    pub probe_ns: [AtomicU64; CLICKS],
    pub probe_done: AtomicBool,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            frame: AtomicU64::new(0),
            ringing: AtomicBool::new(false),
            playing: AtomicBool::new(false),
            callbacks: AtomicU64::new(0),
            last_frames: AtomicU32::new(0),
            underruns: AtomicU64::new(0),
            lost: AtomicBool::new(false),
            peaks: std::array::from_fn(|_| AtomicU32::new(0)),
            channel_peaks: std::array::from_fn(|_| {
                std::array::from_fn(|_| std::array::from_fn(|_| AtomicU32::new(0)))
            }),
            cpu: AtomicU32::new(0),
            short_term: AtomicU32::new(f32::NEG_INFINITY.to_bits()),
            true_peak: AtomicU32::new(0),
            epoch: Instant::now(),
            input_flowing: AtomicBool::new(false),
            input_peak: AtomicU32::new(0),
            input_clipped: AtomicBool::new(false),
            input_channels: std::array::from_fn(|_| AtomicU32::new(0)),
            input_channel_count: AtomicU32::new(0),
            input_dropped: AtomicU64::new(0),
            input_lost: AtomicBool::new(false),
            send_link: AtomicU32::new(0),
            send_peak: AtomicU32::new(0),
            send_cut: AtomicU32::new(0),
            take_cuts: Default::default(),
            live_held: AtomicU32::new(0),
            live_gaps: AtomicU64::new(0),
            count_left: AtomicU32::new(0),
            counting_in: AtomicBool::new(false),
            record_started: AtomicBool::new(false),
            record_laps: AtomicU32::new(0),
            record_start_frame: AtomicU64::new(0),
            record_start_ns: AtomicU64::new(0),
            probe_ns: std::array::from_fn(|_| AtomicU64::new(0)),
            probe_done: AtomicBool::new(false),
        }
    }
}

/// The input channels whose own levels the meters carry.
pub const INPUT_PEAKS: usize = 16;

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

    /// Called by the input with each packet's peak on `channel` (from 0;
    /// one past [`INPUT_PEAKS`] is not kept).
    pub fn hold_input_channel(&self, channel: usize, peak: f32) {
        if let Some(cell) = self.input_channels.get(channel) {
            hold_peak(cell, peak);
        }
    }

    /// Each channel's peak since the last call.
    pub fn take_input_channels(&self) -> Vec<f32> {
        let count = self.input_channel_count.load(Ordering::Relaxed) as usize;
        let all = self
            .input_channels
            .each_ref()
            .map(|c| f32::from_bits(c.swap(0, Ordering::Relaxed)));
        all[..count.min(INPUT_PEAKS)].to_vec()
    }

    /// The input's peak since the last call and whether it clipped.
    pub fn take_input_peak(&self) -> (f32, bool) {
        (
            f32::from_bits(self.input_peak.swap(0, Ordering::Relaxed)),
            self.input_clipped.swap(false, Ordering::Relaxed),
        )
    }

    /// Each block's peak into the bridge, and the most the limiter took off
    /// in it.
    pub fn hold_send(&self, peak: f32, cut: f32) {
        hold_peak(&self.send_peak, peak);
        hold_peak(&self.send_cut, cut);
    }

    /// The peak sent since the last call, and the most the limiter took
    /// off (1 − its gain).
    pub fn take_send_peak(&self) -> (f32, f32) {
        let take = |a: &AtomicU32| f32::from_bits(a.swap(0, Ordering::Relaxed));
        (take(&self.send_peak), take(&self.send_cut))
    }

    /// The deck of the song that plays, and its place in frames.
    pub fn place(&self) -> (usize, u64) {
        let packed = self.frame.load(Ordering::Acquire);
        ((packed >> 63) as usize, packed & (u64::MAX >> 1))
    }

    pub fn set_place(&self, deck: usize, frame: u64) {
        self.frame.store(
            (deck as u64) << 63 | frame & (u64::MAX >> 1),
            Ordering::Release,
        );
    }

    /// From now on input channel `channel` (from 1) is silent in the take,
    /// or sounds again (push to talk on a recorded channel, D8-2). Never
    /// called by the audio threads.
    pub fn cut_take(&self, channel: u16, on: bool) {
        let mut cuts = self.take_cuts.lock().unwrap_or_else(|e| e.into_inner());
        // Stamped under the lock: who has the lock later knows every cut
        // before now.
        cuts.push(Cut {
            ns: self.now_ns(),
            channel,
            on,
        });
    }

    /// What [`cut_take`](Self::cut_take) said since the last call.
    pub fn take_cuts(&self) -> Vec<Cut> {
        std::mem::take(&mut *self.take_cuts.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Before a recording: nothing started, nothing dropped, the input not
    /// flowing yet.
    pub fn reset_recording(&self) {
        self.input_flowing.store(false, Ordering::Relaxed);
        self.input_dropped.store(0, Ordering::Relaxed);
        self.counting_in.store(false, Ordering::Relaxed);
        self.record_started.store(false, Ordering::Relaxed);
        self.record_laps.store(0, Ordering::Relaxed);
        self.probe_done.store(false, Ordering::Relaxed);
        self.take_cuts();
    }

    /// Each project's channels' peaks (L/R, after the fader and pan) since
    /// the last call, and starts again.
    pub fn take_channel_peaks(&self) -> [[[f32; 2]; MAX_CHANNELS]; MAX_PROJECTS] {
        let mut out = [[[0.0; 2]; MAX_CHANNELS]; MAX_PROJECTS];
        for (p, row) in out.iter_mut().enumerate() {
            for (c, pair) in row.iter_mut().enumerate() {
                for (side, v) in pair.iter_mut().enumerate() {
                    let cell = &self.channel_peaks[p][c][side];
                    *v = f32::from_bits(cell.swap(0, Ordering::Relaxed));
                }
            }
        }
        out
    }

    /// The longest render since the last call as a share of its buffer's
    /// duration (1 = the audio thread had no time to spare), and starts
    /// again.
    pub fn take_cpu(&self) -> f32 {
        f32::from_bits(self.cpu.swap(0, Ordering::Relaxed))
    }

    /// A new renderer measures from silence.
    pub fn reset_loudness(&self) {
        self.short_term
            .store(f32::NEG_INFINITY.to_bits(), Ordering::Relaxed);
        self.true_peak.store(0, Ordering::Relaxed);
    }

    /// The master's short-term loudness (LUFS, −∞ for silence) and its
    /// true peak since the last call (linear), which starts again.
    pub fn take_loudness(&self) -> (f32, f32) {
        (
            f32::from_bits(self.short_term.load(Ordering::Relaxed)),
            f32::from_bits(self.true_peak.swap(0, Ordering::Relaxed)),
        )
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

/// Words of a project's loaded clips, a bit each.
const CLIP_WORDS: usize = MAX_CLIPS.div_ceil(64);

/// Push to talk on a recorded input channel ([`Shared::cut_take`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cut {
    /// When, on [`Shared::epoch`]'s clock.
    pub ns: u64,
    /// The input channel, from 1.
    pub channel: u16,
    /// Silent from now on (else it sounds again).
    pub on: bool,
}

/// A clip slot: its samples, where it sounds, and its first frame at the
/// tempo (found again after a tempo change).
#[derive(Debug, Default)]
struct Clip {
    audio: Option<Arc<ClipAudio>>,
    place: ClipPlace,
    start: u64,
    envelope: Envelope,
}

impl Clip {
    /// Finds its first frame again.
    fn find(&mut self, tick_frames: f64) {
        self.start = (self.place.tick as f64 * tick_frames).round() as u64;
        if let Some(audio) = &self.audio {
            self.envelope = Envelope::new(audio, self.place.start, self.place.end, self.start);
        }
    }
}

/// A channel's settings and the gains it last mixed with (the next block
/// moves from these to the settings').
#[derive(Debug, Clone, Copy)]
struct Strip {
    settings: ChannelSettings,
    gains: [f32; 2],
    sends: [f32; RETURN_CHANNELS],
}

impl Strip {
    fn new(settings: ChannelSettings) -> Self {
        Self {
            settings,
            gains: settings.gains(),
            sends: settings.heard_sends(),
        }
    }
}

/// One block's sound, allocated once: each project's channels (L/R; a
/// part's is mono, in L only) and buses, and what goes straight to the
/// master. A channel's buffer is zeroed when the block first writes it
/// (`used`), so silent channels cost nothing.
struct Blocks {
    channels: Vec<f32>,
    used: [u64; MAX_PROJECTS],
    buses: Vec<f32>,
    direct: [[f32; BLOCK]; 2],
    /// A channel's sound after its fader, before the bus and the sends.
    faded: [[f32; BLOCK]; 2],
    /// An insert's output.
    fx: [[f32; BLOCK]; 2],
    /// The click and the count-in (delayed with the song), the same on
    /// both sides, per deck.
    click: [[[f32; BLOCK]; 2]; DECKS],
}

impl Blocks {
    fn new() -> Self {
        Self {
            channels: vec![0.0; MAX_PROJECTS * MAX_CHANNELS * 2 * BLOCK],
            used: [0; MAX_PROJECTS],
            buses: vec![0.0; MAX_PROJECTS * 2 * BLOCK],
            direct: [[0.0; BLOCK]; 2],
            faded: [[0.0; BLOCK]; 2],
            fx: [[0.0; BLOCK]; 2],
            click: [[[0.0; BLOCK]; 2]; DECKS],
        }
    }

    fn at(project: usize, channel: usize, side: usize) -> usize {
        ((project * MAX_CHANNELS + channel) * 2 + side) * BLOCK
    }

    /// Adds to frame `i` of a channel, zeroing it first if this block has
    /// not written it yet.
    fn add(&mut self, project: usize, channel: usize, i: usize, v: [f32; 2]) {
        let bit = 1u64 << channel;
        let start = Self::at(project, channel, 0);
        if self.used[project] & bit == 0 {
            self.used[project] |= bit;
            self.channels[start..start + 2 * BLOCK].fill(0.0);
        }
        self.channels[start + i] += v[0];
        self.channels[start + BLOCK + i] += v[1];
    }

    fn bus(&mut self, project: usize, side: usize) -> &mut [f32] {
        let start = (project * 2 + side) * BLOCK;
        &mut self.buses[start..start + BLOCK]
    }
}

/// What chosen channels gave after their faders, a block of at most
/// [`BLOCK`] frames: what goes into the bus and, by the sends, into the
/// returns. For the stems of a song written to files.
struct Taps {
    /// Project and channel.
    places: Vec<(usize, usize)>,
    /// Each place's left side, then its right.
    sound: Vec<f32>,
    /// Frames of this call mixed before this block.
    at: usize,
}

impl Taps {
    fn take(&mut self, project: usize, channel: usize, faded: &[[f32; BLOCK]; 2], n: usize) {
        for (i, place) in self.places.iter().enumerate() {
            if *place == (project, channel) {
                for (side, faded) in faded.iter().enumerate() {
                    let at = (2 * i + side) * BLOCK + self.at;
                    self.sound[at..at + n].copy_from_slice(&faded[..n]);
                }
            }
        }
    }
}

/// A recording's count-in: `None` while the input has not flowed yet.
#[derive(Debug, Clone, Copy)]
struct Arm {
    beats: u32,
    /// Frames of the count-in rendered so far.
    counted: Option<u64>,
    /// The loop goes on under it (a pass is a take).
    looped: bool,
    /// Frames the loop went back so far: the recording's frames go on.
    wrapped: u64,
}

/// A count before playing ([`Command::CountIn`]).
#[derive(Debug, Clone, Copy)]
struct Count {
    beats: u32,
    /// Frames of it rendered so far.
    counted: u64,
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

/// The fade before a stop ([`Command::FadeStop`]), in frames.
#[derive(Debug, Clone, Copy)]
struct Fade {
    left: u32,
    total: u32,
}

impl Fade {
    /// The gain `i` frames into this block.
    fn gain(&self, i: usize) -> f32 {
        self.left.saturating_sub(i as u32) as f32 / self.total as f32
    }
}

/// A song clock (#240): where its projects are, and at which tempo.
#[derive(Debug, Clone, Copy)]
struct Deck {
    playing: bool,
    frame: u64,
    bpm: f64,
    beats_per_bar: u32,
    /// Frames it still waits at its start while it plays (a next song that
    /// sounds sooner than the last one).
    wait: u64,
    /// Frames since its song ended and another took over.
    ring: Option<u64>,
}

impl Deck {
    /// The clock runs (and is not waiting to).
    fn runs(&self) -> bool {
        self.playing && self.wait == 0
    }

    /// The gain of an ended song's notes and clips, `i` frames on.
    fn source_gain(&self, sample_rate: f64, i: usize) -> f32 {
        self.ring.map_or(1.0, |r| {
            let t = (r + i as u64) as f64 / sample_rate;
            (1.0 - t / RING_SOURCES).max(0.0) as f32
        })
    }

    /// The gain of an ended song's buses, `i` frames on.
    fn bus_gain(&self, sample_rate: f64, i: usize) -> f32 {
        self.ring.map_or(1.0, |r| {
            let t = (r + i as u64) as f64 / sample_rate;
            ((RING_SECONDS - t) / RING_FADE).clamp(0.0, 1.0) as f32
        })
    }

    /// Frames per beat (`bpm` counts quarter notes).
    fn beat_frames(&self, sample_rate: f64) -> f64 {
        sample_rate * 60.0 / self.bpm
    }

    /// Frames per tick.
    fn tick_frames(&self, sample_rate: f64) -> f64 {
        sample_rate * 60.0 / (self.bpm * f64::from(TICKS_PER_QUARTER))
    }

    /// The click at `frame`: a short decaying sine on every beat.
    fn click(&self, sample_rate: f64, frame: u64) -> f32 {
        let beat_frames = self.beat_frames(sample_rate);
        let beat = (frame as f64 / beat_frames).floor();
        let t = (frame as f64 - beat * beat_frames) / sample_rate;
        let first = (beat as u64).is_multiple_of(u64::from(self.beats_per_bar));
        CLICK_LEVEL * click_wave(t, first)
    }
}

/// The audio thread's state. [`Renderer::render`] fills one buffer.
pub struct Renderer {
    sample_rate: f64,
    channels: usize,
    decks: [Deck; DECKS],
    /// The deck of the song that plays (the transport's).
    now: usize,
    /// The deck each project is on.
    deck_of: [usize; MAX_PROJECTS],
    /// What follows the song that plays, on the other deck.
    next: Option<Next>,
    /// The projects this block processes: on, and not on a deck that only
    /// waits or has rung out.
    sounding: [bool; MAX_PROJECTS],
    /// The song going out before a stop, or silent since one.
    fade: Option<Fade>,
    master_gain: f32,
    buses: [Bus; MAX_PROJECTS],
    loop_bars: Option<(u32, u32)>,
    click: Option<f32>,
    test_tone: bool,
    /// Frames the test tone has sounded (it runs while stopped too).
    tone_frame: u64,
    parts: [[Part; SOURCES]; MAX_PROJECTS],
    clips: Vec<[Clip; MAX_CLIPS]>,
    /// Each project's clip slots with samples, one bit each (so a buffer
    /// looks only at those).
    clips_in: [[u64; CLIP_WORDS]; MAX_PROJECTS],
    strips: [[Strip; MAX_CHANNELS]; MAX_PROJECTS],
    /// Each project's chains of inserts (its channels', then its bus's).
    inserts: Vec<[Option<Insert>; MAX_INSERTS]>,
    /// Each project's chains that hold an insert, one bit each.
    chained: [u64; MAX_PROJECTS],
    /// The delay after each chain (as `inserts`), and each project's
    /// chains that have one, one bit each (D7-3c).
    delays: Vec<Option<Box<Delay>>>,
    delayed: [u64; MAX_PROJECTS],
    direct_delays: [Option<Box<Delay>>; MAX_PROJECTS],
    dry_delays: [Option<Box<Delay>>; MAX_PROJECTS],
    click_delays: [Option<Box<Delay>>; DECKS],
    /// The song's meters on the master (D7-4).
    short_term: ShortTerm,
    true_peak: TruePeak,
    blocks: Blocks,
    send: SendBus,
    /// Counting before playing.
    count: Option<Count>,
    /// Armed to record (`Some` until `Disarm`, also after the count-in).
    arm: Option<Arm>,
    probe: Option<Probe>,
    synth: Synth,
    /// Writing a file, not playing ([`Renderer::to_file`]).
    file: bool,
    /// Only while writing stems.
    taps: Option<Taps>,
    feed: Feed,
    shared: Arc<Shared>,
}

impl Renderer {
    pub fn new(sample_rate: u32, channels: u16, feed: Feed, shared: Arc<Shared>) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            channels: usize::from(channels.max(1)),
            decks: [Deck {
                playing: false,
                frame: 0,
                bpm: 120.0,
                beats_per_bar: 4,
                wait: 0,
                ring: None,
            }; DECKS],
            now: 0,
            deck_of: [0; MAX_PROJECTS],
            next: None,
            sounding: [false; MAX_PROJECTS],
            fade: None,
            master_gain: 1.0,
            buses: [Bus::default(); MAX_PROJECTS],
            loop_bars: None,
            click: None,
            test_tone: false,
            tone_frame: 0,
            parts: std::array::from_fn(|_| std::array::from_fn(|_| Part::default())),
            clips: (0..MAX_PROJECTS)
                .map(|_| std::array::from_fn(|_| Clip::default()))
                .collect(),
            clips_in: [[0; CLIP_WORDS]; MAX_PROJECTS],
            strips: [[Strip::new(ChannelSettings::default()); MAX_CHANNELS]; MAX_PROJECTS],
            inserts: (0..MAX_PROJECTS * (MAX_CHANNELS + 1))
                .map(|_| std::array::from_fn(|_| None))
                .collect(),
            chained: [0; MAX_PROJECTS],
            delays: (0..MAX_PROJECTS * (MAX_CHANNELS + 1))
                .map(|_| None)
                .collect(),
            delayed: [0; MAX_PROJECTS],
            direct_delays: std::array::from_fn(|_| None),
            dry_delays: std::array::from_fn(|_| None),
            click_delays: std::array::from_fn(|_| None),
            short_term: ShortTerm::new(f64::from(sample_rate)),
            true_peak: TruePeak::new(),
            blocks: Blocks::new(),
            send: SendBus::new(f64::from(sample_rate), shared.clone()),
            count: None,
            arm: None,
            probe: None,
            synth: Synth::new(f64::from(sample_rate)),
            file: false,
            taps: None,
            feed,
            shared,
        }
    }

    /// For writing a file (#328, [`crate::export`]): what goes past ±1 is
    /// kept, for who writes it to say.
    pub fn to_file(mut self) -> Self {
        self.file = true;
        self
    }

    /// Keeps what these channels (project, channel) give from now on
    /// ([`Renderer::tapped`]). Then no call asks for more than [`BLOCK`]
    /// frames.
    pub fn tap(&mut self, places: Vec<(usize, usize)>) {
        self.taps = Some(Taps {
            sound: vec![0.0; places.len() * 2 * BLOCK],
            places,
            at: 0,
        });
    }

    /// Both sides of what the `i`th channel of [`Renderer::tap`] gave in the
    /// last call.
    pub fn tapped(&self, i: usize) -> [&[f32]; 2] {
        let sound = self.taps.as_ref().map_or(&[][..], |t| &t.sound);
        [0, 1].map(|side| &sound[(2 * i + side) * BLOCK..][..BLOCK])
    }

    /// Takes what was sent, making no sound: between lines while nothing is
    /// written yet, so the plugins have run only as long as they are told
    /// to and the same song gives the same file.
    pub fn take_commands(&mut self) {
        while let Ok(command) = self.feed.commands.pop() {
            self.apply(command);
        }
    }

    /// Stopped, everything taken, each fader where it is set (not moving
    /// there from 0 dB, which would let a muted track's first notes out).
    pub fn settle(&mut self) {
        self.take_commands();
        self.halt();
        self.fade = None;
        self.count = None;
        self.loop_bars = None;
        for strip in self.strips.iter_mut().flatten() {
            *strip = Strip::new(strip.settings);
        }
    }

    pub fn play_from_start(&mut self) {
        self.decks[self.now].frame = 0;
        self.start();
    }

    /// The frame the song ends at: `end_tick`, or the end of the last clip
    /// or MIDI track's note that is heard.
    pub fn song_end(&self, end_tick: u64) -> u64 {
        let mut end = 0;
        for project in 0..MAX_PROJECTS {
            if !self.buses[project].on {
                continue;
            }
            let tick_frames = self.deck(project).tick_frames(self.sample_rate);
            let at = |tick: u64| (tick as f64 * tick_frames).round() as u64;
            end = end.max(at(end_tick));
            for clip in &self.clips[project] {
                if clip.audio.is_none() {
                    continue;
                }
                let silent = clip.place.channel.is_some_and(|t| {
                    self.strips[project][FIRST_TRACK + usize::from(t)]
                        .settings
                        .mute
                });
                if !clip.place.mute && !silent {
                    end = end.max(at(clip.place.tick) + clip.envelope.to().max(0) as u64);
                }
            }
            for (source, part) in self.parts[project].iter().enumerate().skip(FIRST_TRACK) {
                let Some(data) = &part.data else { continue };
                if !part.mix.mute && !self.strips[project][source].settings.mute {
                    let ends = data.notes.iter().map(|n| n.tick + u64::from(n.ticks));
                    end = end.max(at(ends.max().unwrap_or(0)));
                }
            }
        }
        end
    }

    /// The clock of a project's deck.
    fn deck(&self, project: usize) -> &Deck {
        &self.decks[self.deck_of[project]]
    }

    /// The deck the next song waits on (or the last one rings on).
    fn other(&self) -> usize {
        DECKS - 1 - self.now
    }

    /// Whether a project is processed (see `sounding`).
    fn sounds(&self, project: usize) -> bool {
        let deck = self.deck(project);
        self.buses[project].on
            && (self.deck_of[project] == self.now || deck.playing || deck.ring.is_some())
    }

    /// Silences the notes of a deck's projects.
    fn cut_deck(&mut self, deck: usize) {
        for project in 0..MAX_PROJECTS {
            if self.deck_of[project] == deck {
                self.synth.cut_project(project);
            }
        }
    }

    /// The other deck's song starts at its first frame, after `wait` more.
    fn begin_next(&mut self, wait: u64) {
        let other = self.other();
        let deck = &mut self.decks[other];
        deck.playing = true;
        deck.frame = 0;
        deck.wait = wait;
        deck.ring = None;
        self.resync(other);
        // Its faders are where they are set, not moving there.
        for project in 0..MAX_PROJECTS {
            if self.deck_of[project] == other {
                for strip in &mut self.strips[project] {
                    *strip = Strip::new(strip.settings);
                }
            }
        }
    }

    /// Takes back a next song that has begun before the end.
    fn rewind_next(&mut self) {
        let other = self.other();
        if self.next.is_some() && self.decks[other].playing {
            let deck = &mut self.decks[other];
            deck.playing = false;
            deck.frame = 0;
            deck.wait = 0;
            self.cut_deck(other);
            // What it made is still on its way out: never heard.
            for project in 0..MAX_PROJECTS {
                if self.deck_of[project] != other {
                    continue;
                }
                let at = project * (MAX_CHANNELS + 1);
                let lines = self.delays[at..=at + MAX_CHANNELS]
                    .iter_mut()
                    .chain([&mut self.direct_delays[project]])
                    .chain([&mut self.dry_delays[project]]);
                for delay in lines.flatten() {
                    delay.clear();
                }
            }
            if let Some(delay) = &mut self.click_delays[other] {
                delay.clear();
            }
        }
    }

    /// The song that plays ended: the next one is the transport's now.
    fn hand_over(&mut self, next: Next) {
        if !self.decks[self.other()].playing {
            self.begin_next((-next.lead).max(0) as u64);
        }
        self.next = None;
        self.decks[self.now].ring = Some(0);
        self.now = self.other();
    }

    /// An ended song rings no longer.
    fn end_ring(&mut self) {
        for deck in 0..DECKS {
            if self.decks[deck].ring.take().is_some() {
                self.decks[deck].playing = false;
                self.cut_deck(deck);
            }
        }
    }

    /// `n` frames of an ended song's ring were made.
    fn ring_on(&mut self, n: usize) {
        for deck in 0..DECKS {
            let Some(at) = self.decks[deck].ring else {
                continue;
            };
            let at = at + n as u64;
            self.decks[deck].ring = Some(at);
            let seconds = at as f64 / self.sample_rate;
            if seconds >= RING_SECONDS {
                self.end_ring();
            } else if seconds >= RING_SOURCES && self.decks[deck].playing {
                self.decks[deck].playing = false;
                self.cut_deck(deck);
            }
        }
    }

    /// What follows, and the frame the song that plays ends at, while that
    /// is ahead of it (not in a loop, while recording or fading to a stop).
    fn ahead(&self) -> Option<(Next, u64)> {
        let next = self.next?;
        if self.arm.is_some() || self.loop_bars.is_some() || self.fade.is_some() {
            return None;
        }
        let deck = &self.decks[self.now];
        // Stopped just before it, no block is cut short.
        if !deck.playing {
            return None;
        }
        let end = (next.end_tick as f64 * deck.tick_frames(self.sample_rate)).round() as u64;
        (deck.frame < end).then_some((next, end))
    }

    /// Starts the next song early when its latency needs it, and how many
    /// of `n` frames to make so that a block ends where it starts and where
    /// the song that plays ends.
    fn up_to_next(&mut self, n: usize) -> usize {
        let Some((next, end)) = self.ahead() else {
            return n;
        };
        let frame = self.decks[self.now].frame;
        let start = end.saturating_sub(next.lead.max(0) as u64);
        if frame < start {
            return n.min((start - frame) as usize);
        }
        if self.decks[self.now].runs() && !self.decks[self.other()].playing {
            self.begin_next(0);
        }
        n.min((end - frame) as usize)
    }

    /// No deck plays any more (an ended song's reverb still rings).
    fn halt(&mut self) {
        self.rewind_next();
        for deck in &mut self.decks {
            deck.playing = false;
        }
    }

    /// The transport's deck plays from where it is.
    fn start(&mut self) {
        self.decks[self.now].playing = true;
        self.resync(self.now);
    }

    /// Every project of a deck found again at its place (after a jump or a
    /// tempo change), their pitched notes let go.
    fn resync(&mut self, deck: usize) {
        for project in 0..MAX_PROJECTS {
            if self.deck_of[project] == deck {
                self.resync_project(project);
            }
        }
    }

    /// A project's next notes and its clips' first frames, by its deck's
    /// clock.
    fn resync_project(&mut self, project: usize) {
        let deck = self.deck(project);
        let tick_frames = deck.tick_frames(self.sample_rate);
        let tick = deck.frame as f64 / tick_frames;
        for part in &mut self.parts[project] {
            part.find(tick);
        }
        for clip in &mut self.clips[project] {
            clip.find(tick_frames);
        }
        self.synth.release_project(project);
    }

    /// Gives a box back to the main thread to free (leaked if the trash is
    /// full, rather than freed here).
    fn discard(&mut self, trash: Trash) {
        if let Err(rtrb::PushError::Full(trash)) = self.feed.trash.push(trash) {
            std::mem::forget(trash);
        }
    }

    /// Puts a channel's inserts in this order: kept ones (no `effect`) are
    /// moved from where they ran, new ones taken in, the rest trashed.
    fn set_chain(
        &mut self,
        project: usize,
        chain: usize,
        mut slots: [Option<ChainSlot>; MAX_INSERTS],
    ) {
        if project >= MAX_PROJECTS || chain > MAX_CHANNELS {
            for slot in slots.iter_mut().flatten() {
                if let Some(effect) = slot.effect.take() {
                    self.discard(Trash::Effect(effect));
                }
            }
            return;
        }
        let at = project * (MAX_CHANNELS + 1) + chain;
        let mut old = std::mem::replace(&mut self.inserts[at], std::array::from_fn(|_| None));
        let mut any = false;
        for (i, slot) in slots.iter_mut().enumerate() {
            let Some(slot) = slot else { continue };
            let insert = match slot.effect.take() {
                Some(effect) => Some(Insert {
                    serial: slot.serial,
                    bypass: slot.bypass,
                    stopped: false,
                    effect,
                }),
                None => old
                    .iter_mut()
                    .find(|o| o.as_ref().is_some_and(|o| o.serial == slot.serial))
                    .and_then(Option::take)
                    .map(|mut kept| {
                        kept.bypass = slot.bypass;
                        kept
                    }),
            };
            any |= insert.is_some();
            self.inserts[at][i] = insert;
        }
        for gone in old.iter_mut().filter_map(Option::take) {
            self.discard(Trash::Effect(gone.effect));
        }
        if any {
            self.chained[project] |= 1 << chain;
        } else {
            self.chained[project] &= !(1 << chain);
        }
    }

    /// Puts a delay line at `at`; the one it replaces goes to the trash.
    fn set_delay(&mut self, at: DelayAt, delay: Option<Box<Delay>>) {
        let place = match at {
            DelayAt::Chain { project, chain }
                if project < MAX_PROJECTS && chain <= MAX_CHANNELS =>
            {
                let bit = 1u64 << chain;
                if delay.is_some() {
                    self.delayed[project] |= bit;
                } else {
                    self.delayed[project] &= !bit;
                }
                &mut self.delays[project * (MAX_CHANNELS + 1) + chain]
            }
            DelayAt::Direct(p) if p < MAX_PROJECTS => &mut self.direct_delays[p],
            DelayAt::Dry(p) if p < MAX_PROJECTS => &mut self.dry_delays[p],
            DelayAt::Click(d) if d < DECKS => &mut self.click_delays[d],
            _ => {
                if let Some(delay) = delay {
                    self.discard(Trash::Delay(delay));
                }
                return;
            }
        };
        if let Some(old) = std::mem::replace(place, delay) {
            self.discard(Trash::Delay(old));
        }
    }

    /// Runs a chain's inserts on `n` frames of `l` / `r` (in place), with
    /// `fx` as the inserts' output.
    fn run_chain(
        inserts: &mut [Option<Insert>; MAX_INSERTS],
        l: &mut [f32],
        r: &mut [f32],
        fx: &mut [[f32; BLOCK]; 2],
        playing: bool,
        trash: &mut rtrb::Producer<Trash>,
    ) {
        let n = l.len();
        for insert in inserts.iter_mut().flatten() {
            // A stopped insert is passed by, like a bypassed one.
            if insert.bypass || insert.stopped {
                continue;
            }
            let [fl, fr] = fx;
            // A plugin that writes nothing (or one side) leaves silence,
            // never the last channel's sound.
            fl[..n].fill(0.0);
            fr[..n].fill(0.0);
            insert
                .effect
                .process([&*l, &*r], [&mut fl[..n], &mut fr[..n]], playing);
            let finite = crate::guard::finite_or_silence(&mut fl[..n])
                & crate::guard::finite_or_silence(&mut fr[..n]);
            if finite {
                l.copy_from_slice(&fl[..n]);
                r.copy_from_slice(&fr[..n]);
            } else {
                // This block silent, then passed by.
                l.fill(0.0);
                r.fill(0.0);
                insert.stopped = true;
                let _ = trash.push(Trash::Stopped(insert.serial));
            }
        }
    }

    /// Empties a clip slot.
    fn clear_clip(&mut self, project: usize, clip: usize) {
        self.clips_in[project][clip / 64] &= !(1 << (clip % 64));
        let slot = &mut self.clips[project][clip];
        slot.place = ClipPlace::default();
        if let Some(old) = slot.audio.take() {
            self.discard(Trash::Clip(old));
        }
    }

    fn apply(&mut self, command: Command) {
        match command {
            Command::Play => {
                self.count = None;
                self.fade = None;
                self.start();
            }
            Command::CountIn { beats } => {
                self.halt();
                self.synth.release_all();
                self.fade = None;
                self.count = Some(Count {
                    beats: beats.max(1),
                    counted: 0,
                });
            }
            Command::Stop => {
                self.count = None;
                self.halt();
                self.synth.release_all();
                // Cut short: what still rings stays silent.
                if let Some(fade) = &mut self.fade {
                    fade.left = 0;
                    self.end_ring();
                }
            }
            Command::FadeStop(frames) => {
                self.count = None;
                let sounds = |d: &Deck| d.playing || d.ring.is_some();
                if self.decks.iter().any(sounds) && self.fade.is_none() {
                    self.rewind_next();
                    let total = frames.max(1);
                    self.fade = Some(Fade { left: total, total });
                }
            }
            Command::Arm {
                count_in_beats,
                looped,
            } => {
                self.count = None;
                self.halt();
                self.fade = None;
                self.next = None;
                self.end_ring();
                self.shared.record_laps.store(0, Ordering::Relaxed);
                self.arm = Some(Arm {
                    beats: count_in_beats.max(1),
                    counted: None,
                    looped,
                    wrapped: 0,
                });
            }
            Command::Probe { every_frames } => {
                self.count = None;
                self.halt();
                self.synth.release_all();
                self.end_ring();
                self.probe = Some(Probe {
                    every: every_frames.max(1),
                    counted: None,
                });
            }
            Command::ProbeStop => self.probe = None,
            Command::Chain {
                project,
                chain,
                slots,
            } => self.set_chain(project, chain, slots),
            Command::Delay { at, delay } => self.set_delay(at, delay),
            Command::Disarm => {
                self.arm = None;
                self.halt();
                self.synth.release_all();
                self.shared.counting_in.store(false, Ordering::Relaxed);
            }
            Command::Seek(frame) => {
                self.rewind_next();
                self.decks[self.now].frame = frame;
                self.decks[self.now].wait = 0;
                self.resync(self.now);
            }
            Command::Tempo {
                deck: at,
                bpm,
                beats_per_bar,
            } => {
                if let Some(deck) = self.decks.get_mut(at) {
                    let same = deck.bpm == bpm;
                    deck.bpm = bpm;
                    deck.beats_per_bar = beats_per_bar.max(1);
                    // The same again (a song loaded once more) moves nothing.
                    if !same {
                        self.rewind_next();
                        self.resync(at);
                    }
                }
            }
            Command::Next(next) => {
                // Sent before the switch, read after it: too late.
                if next.is_some_and(|n| n.deck != self.now) {
                    return;
                }
                // Another end: one that has begun begins again there (only
                // another lead does not move it any more).
                if next.map(|n| n.end_tick) != self.next.map(|n| n.end_tick) {
                    self.rewind_next();
                }
                self.next = next;
            }
            Command::PartNotes {
                project,
                part,
                data,
            } => {
                let old = if project < MAX_PROJECTS && part < SOURCES {
                    let deck = self.deck(project);
                    let tick = deck.frame as f64 / deck.tick_frames(self.sample_rate);
                    let slot = &mut self.parts[project][part];
                    let old = slot.data.replace(data);
                    slot.find(tick);
                    old
                } else {
                    Some(data)
                };
                if let Some(old) = old {
                    self.discard(Trash::Part(old));
                }
            }
            Command::Part {
                project,
                part,
                data,
            } => {
                if project < MAX_PROJECTS && part < SOURCES {
                    self.synth.cut(project, part);
                    let deck = self.deck(project);
                    let tick = deck.frame as f64 / deck.tick_frames(self.sample_rate);
                    let slot = &mut self.parts[project][part];
                    let emptied = data.is_none();
                    let old = std::mem::replace(&mut slot.data, data);
                    slot.find(tick);
                    if emptied {
                        slot.mix = PartMix::default();
                        // A track's channel may have clips on it too.
                        if part < PART_CHANNELS {
                            self.strips[project][part] = Strip::new(ChannelSettings::default());
                        }
                    }
                    if let Some(old) = old {
                        self.discard(Trash::Part(old));
                    }
                } else if let Some(data) = data {
                    self.discard(Trash::Part(data));
                }
            }
            Command::Note {
                project,
                part,
                key,
                velocity,
            } => {
                if project < MAX_PROJECTS && part < SOURCES {
                    // Pressed again without being let go of, too.
                    self.synth.note_off(project, part, key);
                    if velocity > 0
                        && let Some(data) = &self.parts[project][part].data
                    {
                        self.synth
                            .note_on(project, part, data.instrument, key, velocity, HELD);
                    }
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
                        self.clips_in[project][clip / 64] |= 1 << (clip % 64);
                    }
                    let tick_frames = self.deck(project).tick_frames(self.sample_rate);
                    let slot = &mut self.clips[project][clip];
                    slot.audio = audio;
                    slot.place = place;
                    slot.find(tick_frames);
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
                    let tick_frames = self.deck(project).tick_frames(self.sample_rate);
                    let slot = &mut self.clips[project][clip];
                    slot.place = place;
                    slot.find(tick_frames);
                }
            }
            Command::Channel {
                project,
                channel,
                settings,
            } => {
                if project < MAX_PROJECTS && channel < MAX_CHANNELS {
                    self.strips[project][channel].settings = settings;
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
            Command::Deck { slot, deck } => {
                if slot < MAX_PROJECTS && deck < DECKS && self.deck_of[slot] != deck {
                    self.deck_of[slot] = deck;
                    self.resync_project(slot);
                }
            }
            Command::Remove(slot) => {
                if let Some(b) = self.buses.get_mut(slot) {
                    b.on = false;
                    let deck = self.deck_of[slot];
                    let shared = (0..MAX_PROJECTS)
                        .any(|p| p != slot && self.buses[p].on && self.deck_of[p] == deck);
                    if deck != self.now && !shared {
                        // The other deck is empty: ready for another song.
                        if let Some(delay) = &mut self.click_delays[deck] {
                            delay.clear();
                        }
                        self.next = None;
                        self.decks[deck].playing = false;
                        self.decks[deck].ring = None;
                        self.decks[deck].frame = 0;
                        self.decks[deck].wait = 0;
                    }
                    self.deck_of[slot] = 0;
                    self.synth.cut_project(slot);
                    for i in 0..SOURCES {
                        let part = &mut self.parts[slot][i];
                        part.mix = PartMix::default();
                        if let Some(old) = part.data.take() {
                            self.discard(Trash::Part(old));
                        }
                    }
                    for clip in 0..MAX_CLIPS {
                        self.clear_clip(slot, clip);
                    }
                    self.strips[slot] = [Strip::new(ChannelSettings::default()); MAX_CHANNELS];
                    for chain in 0..=MAX_CHANNELS {
                        self.set_chain(slot, chain, std::array::from_fn(|_| None));
                        self.set_delay(
                            DelayAt::Chain {
                                project: slot,
                                chain,
                            },
                            None,
                        );
                    }
                    self.set_delay(DelayAt::Direct(slot), None);
                    self.set_delay(DelayAt::Dry(slot), None);
                }
            }
            Command::MasterGain(gain) => self.master_gain = gain,
            Command::Loop(bars) => {
                self.loop_bars = bars.filter(|(a, b)| *a >= 1 && b > a);
                if self.loop_bars.is_some() {
                    self.rewind_next();
                }
            }
            Command::Click { on, gain } => self.click = on.then_some(gain),
            Command::TestTone(on) => self.test_tone = on,
            Command::Send(settings) => self.send.set(settings),
            Command::Live(live) => {
                if let Some(old) = self.send.set_live(live) {
                    self.discard(old);
                }
            }
            Command::Bridge(bridge) => {
                if let Some(old) = self.send.set_bridge(bridge) {
                    self.discard(old);
                }
            }
        }
    }

    /// The loop's frames, `start..end`, when one is set.
    fn loop_frames(&self) -> Option<(u64, u64)> {
        let (a, b) = self.loop_bars?;
        let deck = &self.decks[self.now];
        let bar = deck.beat_frames(self.sample_rate) * f64::from(deck.beats_per_bar);
        let start = (f64::from(a - 1) * bar).round() as u64;
        let end = (f64::from(b - 1) * bar).round() as u64;
        (end > start).then_some((start, end))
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

    /// Starts every note of a deck's projects whose tick its clock has
    /// reached.
    fn start_notes(&mut self, deck: usize, tick_frames: f64) {
        let now = self.decks[deck].frame as f64 / tick_frames;
        for project in 0..MAX_PROJECTS {
            if !self.sounding[project] || self.deck_of[project] != deck {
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

    /// Frame `i` of the project's clips at its deck's frame, × `gain`: into
    /// their track's channel, or the bus.
    fn clips(&mut self, project: usize, i: usize, gain: f32) {
        let frame = self.deck(project).frame;
        for word in 0..CLIP_WORDS {
            let mut left = self.clips_in[project][word];
            while left != 0 {
                let c = 64 * word + left.trailing_zeros() as usize;
                left &= left - 1;
                self.clip(project, c, frame, i, gain);
            }
        }
    }

    /// Clip `c`'s share of [`clips`](Self::clips), at its deck's `frame`.
    #[inline]
    fn clip(&mut self, project: usize, c: usize, frame: u64, i: usize, gain: f32) {
        let clip = &self.clips[project][c];
        let Some(audio) = clip.audio.as_ref() else {
            return;
        };
        if clip.place.mute {
            return;
        }
        let at = frame as i64 - clip.start as i64;
        let Some(shape) = clip.envelope.gain(at) else {
            return;
        };
        // Never outside its samples: the envelope goes no further than the
        // lead and the tail.
        let [l, r] = audio.frame((at + audio.lead as i64) as usize);
        let gain = clip.place.gain * gain * shape;
        let v = [l * gain, r * gain];
        match clip.place.channel.map(usize::from) {
            Some(track) if track < TRACK_CHANNELS => {
                self.blocks.add(project, FIRST_TRACK + track, i, v);
            }
            _ => {
                self.blocks.bus(project, 0)[i] += v[0];
                self.blocks.bus(project, 1)[i] += v[1];
            }
        }
    }

    /// While recording: which frame, counted from the first beat, is heard
    /// as this buffer begins (at `ns`).
    fn stamp(&mut self, ns: u64) {
        let Some(Arm {
            beats,
            counted: Some(counted),
            wrapped,
            ..
        }) = self.arm
        else {
            return;
        };
        let deck = &self.decks[self.now];
        let made = if deck.playing {
            let start = self.shared.record_start_frame.load(Ordering::Relaxed);
            (deck.frame + wrapped) as i64 - start as i64
        } else {
            let total = f64::from(beats) * deck.beat_frames(self.sample_rate);
            counted as i64 - total.round() as i64
        };
        // Heard the click's delay later (the song's latency).
        let late = self.click_delays[self.now].as_ref();
        let frame = made - late.map_or(0, |d| d.frames()) as i64;
        // Full: nobody listens.
        let _ = self.feed.stamps.push(Stamp { ns, frame });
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
                    v = self.decks[self.now].click(self.sample_rate, counted)
                        * self.click.unwrap_or(1.0);
                    arm.counted = Some(counted + 1);
                } else {
                    self.start();
                    let s = &self.shared;
                    // Heard the click's delay later (the song's latency).
                    let late = self.click_delays[self.now]
                        .as_ref()
                        .map_or(0, |d| d.frames());
                    let at = s.now_ns() + ((index + late) as f64 * 1e9 / self.sample_rate) as u64;
                    s.record_start_frame
                        .store(self.decks[self.now].frame, Ordering::Relaxed);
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

    /// One frame of a count before playing ([`Command::CountIn`]): its
    /// clicks, then the transport starts in this very frame.
    fn count(&mut self, beat_frames: f64) -> f32 {
        let Some(count) = &mut self.count else {
            return 0.0;
        };
        let total = (f64::from(count.beats) * beat_frames).round() as u64;
        let at = count.counted;
        if at < total {
            count.counted += 1;
            return self.decks[self.now].click(self.sample_rate, at) * self.click.unwrap_or(1.0);
        }
        self.count = None;
        self.start();
        0.0
    }

    /// The beats left of the count, the one sounding included.
    fn count_left(&self) -> u32 {
        self.count.map_or(0, |c| {
            let beat = c.counted as f64 * self.decks[self.now].bpm / (60.0 * self.sample_rate);
            c.beats.saturating_sub(beat as u32).max(1)
        })
    }

    fn tone(&self, slot: usize, frame: u64) -> f32 {
        let t = frame as f64 / self.sample_rate;
        TONE_LEVEL * (TAU * TONES[slot] * t).sin() as f32
    }

    /// Fills `out` (interleaved, `channels` per frame).
    pub fn render(&mut self, out: &mut [f32]) {
        let began = self.shared.now_ns();
        self.take_commands();
        self.stamp(began);
        let frames = out.len() / self.channels;
        let mut peaks = [[0.0f32; 2]; MAX_PROJECTS + 1];
        let mut true_peak = 0.0f32;
        let mut short_term = None;
        let mut done = 0;
        if let Some(taps) = &mut self.taps {
            debug_assert!(frames <= BLOCK);
            taps.sound.fill(0.0);
        }
        while done < frames {
            let n = self.up_to_next((frames - done).min(BLOCK));
            if let Some(taps) = &mut self.taps {
                taps.at = done;
            }
            let ahead = self.ahead();
            self.sounding = std::array::from_fn(|p| self.sounds(p));
            let block = &mut out[done * self.channels..(done + n) * self.channels];
            self.sources(done, n);
            self.mix(n, &mut peaks);
            self.fade_out(n);
            let sending = self.send.active();
            if sending {
                for side in 0..2 {
                    let song = &mut self.send.song(side)[..n];
                    song.fill(0.0);
                    for (slot, sounding) in self.sounding.into_iter().enumerate() {
                        if sounding {
                            let at = (slot * 2 + side) * BLOCK;
                            for (o, v) in song.iter_mut().zip(&self.blocks.buses[at..at + n]) {
                                *o += v;
                            }
                        }
                    }
                }
                let playing = self.decks.iter().any(|d| d.playing);
                self.send.run(n, playing, &mut self.feed.trash);
            }
            let b = &self.blocks;
            for (i, chunk) in block.chunks_exact_mut(self.channels).enumerate() {
                let mut song = [0.0f32; 2];
                for (slot, sounding) in self.sounding.into_iter().enumerate() {
                    if sounding {
                        let at = slot * 2 * BLOCK + i;
                        song[0] += b.buses[at];
                        song[1] += b.buses[at + BLOCK];
                    }
                }
                // The song's meters: before the click and the clamp, so
                // an over shows.
                let [l, r] = song.map(|v| v * self.master_gain);
                true_peak = true_peak.max(self.true_peak.push(l, r));
                if let Some(v) = self.short_term.push(l, r) {
                    short_term = Some(v);
                }
                let mut mix = [b.direct[0][i] + song[0], b.direct[1][i] + song[1]];
                if sending {
                    mix[0] += self.send.back(0)[i];
                    mix[1] += self.send.back(1)[i];
                }
                for (c, m) in mix.iter_mut().enumerate() {
                    *m *= self.master_gain;
                    if !self.file {
                        *m = m.clamp(-1.0, 1.0);
                    }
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
            done += n;
            self.ring_on(n);
            // The end was reached by playing up to it.
            if let Some((next, end)) = ahead
                && self.decks[self.now].playing
                && self.decks[self.now].frame >= end
            {
                self.hand_over(next);
            }
        }
        for (i, pair) in peaks.iter().enumerate() {
            self.shared.hold(2 * i, pair[0]);
            self.shared.hold(2 * i + 1, pair[1]);
        }
        let s = &self.shared;
        hold_peak(&s.true_peak, true_peak);
        if let Some(v) = short_term {
            s.short_term.store((v as f32).to_bits(), Ordering::Relaxed);
        }
        let deck = &self.decks[self.now];
        let ringing = self.decks.iter().any(|d| d.ring.is_some());
        s.ringing.store(ringing, Ordering::Relaxed);
        s.playing.store(deck.playing, Ordering::Relaxed);
        // Last: who sees the next song here sees the last one ring.
        s.set_place(self.now, deck.frame);
        s.count_left.store(self.count_left(), Ordering::Relaxed);
        s.callbacks.fetch_add(1, Ordering::Relaxed);
        s.last_frames.store(frames as u32, Ordering::Relaxed);
        if frames > 0 {
            let spent = s.now_ns().saturating_sub(began) as f64;
            let length = frames as f64 * 1e9 / self.sample_rate;
            hold_peak(&s.cpu, (spent / length) as f32);
        }
    }

    /// The song's fade before a stop ([`Command::FadeStop`]): on the buses,
    /// so what is sent to the others fades too. Once out the transport
    /// stops, and the song stays silent (a plugin's tail) until it plays.
    fn fade_out(&mut self, n: usize) {
        let Some(fade) = self.fade.as_mut() else {
            return;
        };
        let now = *fade;
        for (slot, sounding) in self.sounding.into_iter().enumerate() {
            if sounding {
                for side in 0..2 {
                    for (i, v) in self.blocks.bus(slot, side)[..n].iter_mut().enumerate() {
                        *v *= now.gain(i);
                    }
                }
            }
        }
        fade.left = now.left.saturating_sub(n as u32);
        if fade.left == 0 {
            self.end_ring();
        }
        if self.fade.is_some_and(|f| f.left == 0) && self.decks.iter().any(|d| d.playing) {
            self.halt();
            self.synth.release_all();
        }
    }

    /// Makes `n` frames of every source, frame by frame (the transport,
    /// its loop and the notes move per frame): the direct sound, each
    /// part into its channel, each clip into its track's channel (or the
    /// bus), each project's test tone into its bus. `first` = the block's
    /// place in the buffer.
    fn sources(&mut self, first: usize, n: usize) {
        let looping = if self.arm.is_some_and(|a| !a.looped) {
            None
        } else {
            self.loop_frames()
        };
        let now = self.now;
        let beat_frames = self.decks[now].beat_frames(self.sample_rate);
        let tone_step = TAU * TONES[0] / self.sample_rate;
        let tick_frames = self.decks.map(|d| d.tick_frames(self.sample_rate));
        self.blocks.used = [0; MAX_PROJECTS];
        for d in &mut self.blocks.direct {
            d[..n].fill(0.0);
        }
        for c in self.blocks.click.iter_mut().flatten() {
            c[..n].fill(0.0);
        }
        for slot in 0..MAX_PROJECTS {
            if self.sounding[slot] {
                self.blocks.bus(slot, 0)[..n].fill(0.0);
                self.blocks.bus(slot, 1)[..n].fill(0.0);
            }
        }
        for i in 0..n {
            let index = first + i;
            let mut direct = 0.0;
            let mut clicked = [0.0; DECKS];
            if self.arm.is_some() && !self.decks[now].playing {
                clicked[now] += self.count_in(index, beat_frames);
            }
            if self.count.is_some() {
                clicked[now] += self.count(beat_frames);
            }
            if self.probe.is_some() && !self.decks[now].playing {
                direct += self.probe(index);
            }
            // The test tone would bury the loopback's clicks.
            if self.test_tone && self.probe.is_none() {
                direct += TONE_LEVEL * (tone_step * self.tone_frame as f64).sin() as f32;
                self.tone_frame += 1;
            }
            for (deck, tick_frames) in tick_frames.into_iter().enumerate() {
                // An ended song starts no more notes.
                if self.decks[deck].runs() && self.decks[deck].ring.is_none() {
                    self.start_notes(deck, tick_frames);
                }
            }
            // Parts ring on after a stop (their release), so the synth runs
            // whether the transport plays or not.
            let mut voices = [[0.0f32; SOURCES]; MAX_PROJECTS];
            self.synth.render(&mut voices);
            if let Some(gain) = self.click {
                for (deck, clicked) in self.decks.iter().zip(&mut clicked) {
                    if deck.runs() && deck.ring.is_none() {
                        *clicked += deck.click(self.sample_rate, deck.frame) * gain;
                    }
                }
            }
            self.blocks.direct[0][i] = direct;
            self.blocks.direct[1][i] = direct;
            for (block, v) in self.blocks.click.iter_mut().zip(clicked) {
                block[0][i] = v;
                block[1][i] = v;
            }
            for slot in 0..MAX_PROJECTS {
                let bus = self.buses[slot];
                if !self.sounding[slot] {
                    continue;
                }
                let deck = *self.deck(slot);
                let gain = deck.source_gain(self.sample_rate, i);
                if bus.settings.tone && deck.runs() {
                    let v = self.tone(slot, deck.frame) * gain;
                    self.blocks.bus(slot, 0)[i] += v;
                    self.blocks.bus(slot, 1)[i] += v;
                }
                if deck.runs() {
                    self.clips(slot, i, gain);
                }
                for (part, v) in voices[slot].iter().enumerate() {
                    let mix = self.parts[slot][part].mix;
                    if *v != 0.0 && !mix.mute {
                        // A track's channel is stereo, a part's mono.
                        let v = v * mix.gain * gain;
                        let right = if part < PART_CHANNELS { 0.0 } else { v };
                        self.blocks.add(slot, part, i, [v, right]);
                    }
                }
            }
            for deck in 0..DECKS {
                if !self.decks[deck].playing {
                    continue;
                }
                if self.decks[deck].wait > 0 {
                    self.decks[deck].wait -= 1;
                    continue;
                }
                self.decks[deck].frame += 1;
                if deck == now
                    && let Some((start, end)) = looping
                    && self.decks[deck].frame >= end
                {
                    self.decks[deck].frame = start;
                    self.resync(deck);
                    if let Some(arm) = &mut self.arm {
                        arm.wrapped += end - start;
                        self.shared.record_laps.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }
        // Each deck's click with its song: as late as it is (D7-3c).
        let b = &mut self.blocks;
        for (click, delay) in b.click.iter_mut().zip(&mut self.click_delays) {
            if let Some(delay) = delay {
                let [l, r] = click;
                delay.run(&mut l[..n], &mut r[..n]);
            }
        }
        // The clicks go out with the song (`fade_out`).
        for click in &mut b.click {
            for (side, click) in click.iter_mut().enumerate() {
                let direct = &mut b.direct[side][..n];
                for (i, (d, c)) in direct.iter_mut().zip(&click[..n]).enumerate() {
                    *d += c * self.fade.map_or(1.0, |f| f.gain(i));
                }
            }
        }
    }

    /// Mixes the block's `n` frames of every project's channels into its
    /// bus: parts and tracks through their faders (and sends into the
    /// returns), then the returns; then the bus's gain. Holds the channels'
    /// peaks and fills `peaks` (the buses').
    fn mix(&mut self, n: usize, peaks: &mut [[f32; 2]; MAX_PROJECTS + 1]) {
        let b = &mut self.blocks;
        for slot in 0..MAX_PROJECTS {
            let bus = self.buses[slot];
            if !self.sounding[slot] {
                continue;
            }
            let ring = self.decks[self.deck_of[slot]];
            let playing = self.decks[self.deck_of[slot]].playing;
            let strips = &mut self.strips[slot];
            let chained = self.chained[slot];
            let delayed = self.delayed[slot];
            let at = slot * 2 * BLOCK;
            // What came straight into the bus waits as the channels do.
            if let Some(delay) = self.direct_delays[slot].as_mut() {
                let (l, r) = b.buses[at..at + 2 * BLOCK].split_at_mut(BLOCK);
                delay.run(&mut l[..n], &mut r[..n]);
            }
            for c in 0..MAX_CHANNELS {
                // The channels' sum waits as long as the returns are late.
                if c == FIRST_RETURN
                    && let Some(delay) = self.dry_delays[slot].as_mut()
                {
                    let (l, r) = b.buses[at..at + 2 * BLOCK].split_at_mut(BLOCK);
                    delay.run(&mut l[..n], &mut r[..n]);
                }
                let strip = &mut strips[c];
                let gains = strip.settings.gains();
                let sends = strip.settings.heard_sends();
                let has_inserts = chained & (1 << c) != 0;
                let has_delay = delayed & (1 << c) != 0;
                // A channel with inserts runs every block (a reverb's tail),
                // and one with a delay (what it holds comes out later).
                if (has_inserts || has_delay) && b.used[slot] & (1 << c) == 0 {
                    b.used[slot] |= 1 << c;
                    let at = Blocks::at(slot, c, 0);
                    b.channels[at..at + 2 * BLOCK].fill(0.0);
                }
                // Returns come last, so everything has sent to them by then.
                if b.used[slot] & (1 << c) == 0 {
                    strip.gains = gains;
                    strip.sends = sends;
                    continue;
                }
                let start = Blocks::at(slot, c, 0);
                let mut mono = c < PART_CHANNELS;
                if has_inserts || has_delay {
                    let (head, tail) = b.channels.split_at_mut(start + BLOCK);
                    let l = &mut head[start..start + n];
                    let r = &mut tail[..n];
                    if mono {
                        r.copy_from_slice(l);
                        mono = false;
                    }
                    let chain = slot * (MAX_CHANNELS + 1) + c;
                    if has_inserts {
                        Self::run_chain(
                            &mut self.inserts[chain],
                            l,
                            r,
                            &mut b.fx,
                            playing,
                            &mut self.feed.trash,
                        );
                    }
                    if let Some(delay) = self.delays[chain].as_mut() {
                        delay.run(l, r);
                    }
                }
                let step = 1.0 / n as f32;
                let mut peak = [0.0f32; 2];
                for i in 0..n {
                    let t = (i + 1) as f32 * step;
                    let l = b.channels[start + i];
                    let r = if mono {
                        l
                    } else {
                        b.channels[start + BLOCK + i]
                    };
                    for (side, v) in [l, r].into_iter().enumerate() {
                        let g = strip.gains[side] + (gains[side] - strip.gains[side]) * t;
                        let out = v * g;
                        b.faded[side][i] = out;
                        peak[side] = peak[side].max(out.abs());
                    }
                }
                strip.gains = gains;
                if let Some(taps) = &mut self.taps {
                    taps.take(slot, c, &b.faded, n);
                }
                let held = &self.shared.channel_peaks[slot][c];
                hold_peak(&held[0], peak[0]);
                hold_peak(&held[1], peak[1]);
                for side in 0..2 {
                    let at = (slot * 2 + side) * BLOCK;
                    for (o, v) in b.buses[at..at + n].iter_mut().zip(&b.faded[side][..n]) {
                        *o += v;
                    }
                }
                if c >= FIRST_RETURN {
                    continue;
                }
                for r in 0..RETURN_CHANNELS {
                    let (from, to) = (strip.sends[r], sends[r]);
                    if from == 0.0 && to == 0.0 {
                        continue;
                    }
                    let ret = FIRST_RETURN + r;
                    let bit = 1u64 << ret;
                    let at = Blocks::at(slot, ret, 0);
                    if b.used[slot] & bit == 0 {
                        b.used[slot] |= bit;
                        b.channels[at..at + 2 * BLOCK].fill(0.0);
                    }
                    for side in 0..2 {
                        let dest = &mut b.channels[at + side * BLOCK..at + side * BLOCK + n];
                        for (i, (o, v)) in dest.iter_mut().zip(&b.faded[side][..n]).enumerate() {
                            let g = from + (to - from) * (i + 1) as f32 * step;
                            *o += v * g;
                        }
                    }
                }
                strip.sends = sends;
            }
            if chained & (1 << BUS_CHAIN) != 0 {
                let (l, r) = b.buses[at..at + 2 * BLOCK].split_at_mut(BLOCK);
                Self::run_chain(
                    &mut self.inserts[slot * (MAX_CHANNELS + 1) + BUS_CHAIN],
                    &mut l[..n],
                    &mut r[..n],
                    &mut b.fx,
                    playing,
                    &mut self.feed.trash,
                );
            }
            if let Some(delay) = self.delays[slot * (MAX_CHANNELS + 1) + BUS_CHAIN].as_mut() {
                let (l, r) = b.buses[at..at + 2 * BLOCK].split_at_mut(BLOCK);
                delay.run(&mut l[..n], &mut r[..n]);
            }
            let gain = if bus.settings.mute {
                0.0
            } else {
                bus.settings.gain
            };
            for (side, p) in peaks[slot + 1].iter_mut().enumerate() {
                let at = (slot * 2 + side) * BLOCK;
                for (i, v) in b.buses[at..at + n].iter_mut().enumerate() {
                    *v *= gain * ring.bus_gain(self.sample_rate, i);
                    *p = p.max(v.abs());
                }
            }
        }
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
    fn a_delay_line_gives_back_what_it_took_its_length_later() {
        let mut d = Delay::new(3);
        let mut l: Vec<f32> = (1..=5).map(|v| v as f32).collect();
        let mut r: Vec<f32> = l.iter().map(|v| -v).collect();
        d.run(&mut l, &mut r);
        assert_eq!(l, [0.0, 0.0, 0.0, 1.0, 2.0]);
        assert_eq!(r, [0.0, 0.0, 0.0, -1.0, -2.0]);
        // Across blocks of any length.
        let (mut l, mut r) = (vec![0.0; 2], vec![0.0; 2]);
        d.run(&mut l, &mut r);
        assert_eq!(l, [3.0, 4.0]);
        let (mut l, mut r) = (vec![9.0], vec![9.0]);
        d.run(&mut l, &mut r);
        assert_eq!(l, [5.0]);
        assert_eq!(d.frames(), 3);
    }

    /// The first frame of `out` (mono) louder than `level`.
    fn first_loud(out: &[f32], level: f32) -> Option<usize> {
        out.iter().position(|v| v.abs() > level)
    }

    #[test]
    fn the_click_waits_with_the_song_and_the_test_tone_does_not() {
        let (mut r, mut tx, _) = renderer(1);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Click(0),
            delay: Some(Delay::new(1_000)),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 4_000];
        r.render(&mut out);
        assert_eq!(
            first_loud(&out, 1e-6),
            Some(1_001),
            "the click's first frame is 0"
        );

        let (mut r, mut tx, _) = renderer(1);
        tx.push(Command::TestTone(true)).unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Click(0),
            delay: Some(Delay::new(1_000)),
        })
        .unwrap();
        let mut out = vec![0.0; 100];
        r.render(&mut out);
        assert_eq!(first_loud(&out, 1e-6), Some(1));
    }

    #[test]
    fn what_goes_straight_into_a_bus_waits_for_the_channels() {
        let (mut r, mut tx, _) = renderer(1);
        let tone = BusSettings {
            tone: true,
            ..BusSettings::default()
        };
        tx.push(Command::Project { slot: 0, bus: tone }).unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Direct(0),
            delay: Some(Delay::new(300)),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 1_000];
        r.render(&mut out);
        assert_eq!(first_loud(&out, 1e-6), Some(301));
        // Taken off: it sounds at once again (what the line held is gone).
        tx.push(Command::Delay {
            at: DelayAt::Direct(0),
            delay: None,
        })
        .unwrap();
        r.render(&mut out[..10]);
        assert!(out[..10].iter().any(|v| v.abs() > 1e-6));
        assert!(tx.empty_trash().is_empty());
    }

    #[test]
    fn a_stop_can_fade_the_song_out_first() {
        let (mut r, mut tx, shared) = renderer(1);
        let tone = BusSettings {
            tone: true,
            ..BusSettings::default()
        };
        tx.push(Command::Project { slot: 0, bus: tone }).unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 4_800];
        r.render(&mut out);
        let peak = |out: &[f32]| out.iter().fold(0.0_f32, |m, v| m.max(v.abs()));
        let full = peak(&out);
        tx.push(Command::FadeStop(4_800)).unwrap();
        // A second one does not start the fade again.
        r.render(&mut out[..2_400]);
        tx.push(Command::FadeStop(4_800)).unwrap();
        r.render(&mut out[2_400..]);
        assert!(peak(&out[..480]) > full * 0.85);
        let middle = peak(&out[2_160..2_640]);
        assert!((middle / full - 0.5).abs() < 0.1, "{middle} of {full}");
        assert!(peak(&out[4_700..]) < full * 0.05);
        assert!(!shared.playing.load(Ordering::Relaxed));
        r.render(&mut out);
        assert_eq!(peak(&out), 0.0);
        // It plays again at its level.
        tx.push(Command::Play).unwrap();
        r.render(&mut out);
        assert!((peak(&out) - full).abs() < 1e-3);
        // A plain stop during a fade stops at once.
        tx.push(Command::FadeStop(4_800)).unwrap();
        r.render(&mut out[..480]);
        tx.push(Command::Stop).unwrap();
        r.render(&mut out);
        assert_eq!(peak(&out), 0.0);
    }

    #[test]
    fn the_click_fades_out_with_the_song() {
        let (mut r, mut tx, _) = renderer(1);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let peak = |out: &[f32]| out.iter().fold(0.0_f32, |m, v| m.max(v.abs()));
        // The next beat (120 bpm: 0.5 s) falls late in the fade.
        let mut out = vec![0.0; 14_400];
        r.render(&mut out);
        let first = peak(&out);
        tx.push(Command::FadeStop(12_000)).unwrap();
        r.render(&mut out);
        let late = peak(&out);
        assert!(late > 0.0 && late < first * 0.3, "{late} of {first}");
        assert_eq!(peak(&out[12_000..]), 0.0);
    }

    #[test]
    fn a_channel_with_a_delay_runs_on_after_its_sound_stops() {
        let (mut r, mut tx, _) = renderer(1);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Part {
            project: 0,
            part: 0,
            data: Some(Box::new(PartData {
                instrument: Instrument::Lead,
                notes: vec![Note {
                    tick: 0,
                    ticks: 240,
                    key: 69,
                    velocity: 100,
                }],
            })),
        })
        .unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Chain {
                project: 0,
                chain: 0,
            },
            delay: Some(Delay::new(48_000)),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let mut second = vec![0.0; 48_000];
        r.render(&mut second);
        assert!(second.iter().all(|v| *v == 0.0), "a second late");
        tx.push(Command::Stop).unwrap();
        r.render(&mut second);
        assert!(
            first_loud(&second, 1e-4).is_some_and(|i| i < 100),
            "heard after the stop"
        );
    }

    #[test]
    fn a_takes_first_beat_is_stamped_when_it_is_heard() {
        let (mut r, mut tx, shared) = renderer(1);
        // Half a second of latency in the song (and so in the click).
        tx.push(Command::Delay {
            at: DelayAt::Click(0),
            delay: Some(Delay::new(24_000)),
        })
        .unwrap();
        tx.push(Command::Arm {
            count_in_beats: 1,
            looped: false,
        })
        .unwrap();
        shared.input_flowing.store(true, Ordering::Relaxed);
        let mut beat = vec![0.0; 24_000];
        r.render(&mut beat);
        assert!(beat.iter().all(|v| *v == 0.0), "the count-in is late too");
        let before = shared.now_ns();
        r.render(&mut beat[..100]);
        assert!(shared.record_started.load(Ordering::Relaxed));
        let stamped = shared.record_start_ns.load(Ordering::Relaxed);
        assert!(stamped >= before + 500_000_000, "{}", stamped - before);
        assert!(stamped < before + 600_000_000);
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
            deck: 0,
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
    fn the_master_measures_the_song_without_the_click() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        let mut out = vec![0.0; 2 * 48_000];
        r.render(&mut out);
        assert!(out.iter().any(|v| v.abs() > 0.1), "the click sounds");
        assert_eq!(shared.take_loudness(), (f32::NEG_INFINITY, 0.0));

        let tone = BusSettings {
            tone: true,
            ..BusSettings::default()
        };
        tx.push(Command::Project { slot: 0, bus: tone }).unwrap();
        let mut out = vec![0.0; 2 * 4 * 48_000];
        r.render(&mut out);
        let (short_term, true_peak) = shared.take_loudness();
        // A 440 Hz sine of −18 dBFS on both sides: about −18.7 LUFS.
        assert!((-19.5..-17.5).contains(&short_term), "{short_term}");
        assert!((true_peak - TONE_LEVEL).abs() < 0.005, "{true_peak}");
        assert_eq!(shared.take_loudness().1, 0.0, "the peak is taken");

        tx.push(Command::MasterGain(0.5)).unwrap();
        r.render(&mut out);
        let (quieter, true_peak) = shared.take_loudness();
        assert!((short_term - quieter - 6.02).abs() < 0.05, "{quieter}");
        assert!((true_peak - TONE_LEVEL / 2.0).abs() < 0.005);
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
        let peaks = shared.take_channel_peaks()[0];
        std::array::from_fn(|i| peaks[i][0].max(peaks[i][1]))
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
        let mut parts = [None; SOURCES];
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
    fn clip_of(frames: usize) -> Option<Arc<ClipAudio>> {
        Some(Arc::new(ClipAudio::whole(
            2,
            [0.5, -0.25].repeat(frames),
            48_000.0,
        )))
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
            deck: 0,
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
                ..ClipPlace::default()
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
        assert_eq!(r.clips_in[0], [0; CLIP_WORDS]);
    }

    #[test]
    fn a_clip_fades_and_its_two_halves_sound_like_one() {
        let (mut r, mut tx, _) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        let wave: Vec<f32> = (0..9_600).map(|i| (i as f32 * 0.05).sin() * 0.5).collect();
        // Frames `from..from + body` of it, with up to 240 around.
        let part = |from: usize, body: usize| {
            let (a, b) = (from.saturating_sub(240), (from + body + 240).min(9_600));
            Some(Arc::new(ClipAudio {
                lead: from - a,
                body,
                ..ClipAudio::whole(1, wave[a..b].to_vec(), 48_000.0)
            }))
        };
        let play = |r: &mut Renderer, tx: &mut Controls| {
            tx.push(Command::Seek(0)).unwrap();
            tx.push(Command::Play).unwrap();
            let mut out = vec![0.0; 2 * 9_600];
            r.render(&mut out);
            tx.push(Command::Stop).unwrap();
            out.iter().step_by(2).copied().collect::<Vec<f32>>()
        };
        let set = |clip, audio, place| Command::Clip {
            project: 0,
            clip,
            audio,
            place,
        };
        // 120 bpm: 25 frames a tick. Frames 2 400 … 7 200 of the wave.
        let at = |tick, start, end| ClipPlace {
            tick,
            start,
            end,
            ..ClipPlace::default()
        };
        tx.push(set(0, part(2_400, 4_800), at(96, Edge::Plain, Edge::Plain)))
            .unwrap();
        let whole = play(&mut r, &mut tx);
        assert_eq!(whole[2_400..7_200], wave[2_400..7_200]);
        assert!(whole[..2_304].iter().all(|v| *v == 0.0));

        tx.push(set(0, part(2_400, 1_600), at(96, Edge::Plain, Edge::Join)))
            .unwrap();
        tx.push(set(1, part(4_000, 3_200), at(160, Edge::Join, Edge::Plain)))
            .unwrap();
        let halves = play(&mut r, &mut tx);
        for (i, (a, b)) in whole.iter().zip(&halves).enumerate() {
            assert!((a - b).abs() < 1e-5, "frame {i}: {a} {b}");
        }

        // A fade changes without the samples being sent again.
        tx.push(Command::ClipPlace {
            project: 0,
            clip: 1,
            place: ClipPlace {
                mute: true,
                ..ClipPlace::default()
            },
        })
        .unwrap();
        let fade = Edge::Fade {
            frames: 800,
            curve: crate::clip::Curve::Line,
        };
        tx.push(Command::ClipPlace {
            project: 0,
            clip: 0,
            place: at(96, fade, fade),
        })
        .unwrap();
        let faded = play(&mut r, &mut tx);
        assert!(faded[2_399] == 0.0 && faded[4_000] == 0.0);
        assert!((faded[2_800] / wave[2_800] - 0.5).abs() < 0.01);
        assert!((faded[3_600] / wave[3_600] - 0.5).abs() < 0.01);
    }

    /// A song in `slot` on `deck` at `bpm`: notes, a clip, its test tone.
    fn put_song(r: &mut Renderer, tx: &mut Controls, slot: usize, deck: usize, bpm: f64) {
        for command in [
            Command::Project {
                slot,
                bus: BusSettings {
                    gain: 0.3,
                    tone: true,
                    ..BusSettings::default()
                },
            },
            Command::Deck { slot, deck },
            Command::Part {
                project: slot,
                part: 0,
                data: part_of(&[(0, 480, 60), (960, 960, 64), (1920, 960, 67)]),
            },
            Command::Clip {
                project: slot,
                clip: 0,
                audio: clip_of(4_000),
                place: ClipPlace {
                    tick: 960,
                    gain: 0.2,
                    ..ClipPlace::default()
                },
            },
        ] {
            tx.push(command).unwrap();
        }
        r.render(&mut []);
        r.decks[deck].bpm = bpm;
        r.resync(deck);
    }

    /// The master's left side, in buffers of an odd size.
    fn render_left(r: &mut Renderer, frames: usize) -> Vec<f32> {
        let mut out = vec![0.0; frames * 2];
        for chunk in out.chunks_mut(2 * 777) {
            r.render(chunk);
        }
        out.into_iter().step_by(2).collect()
    }

    #[test]
    fn songs_on_two_decks_keep_their_own_time() {
        const FRAMES: usize = 60_000;
        let song = |put: &[(usize, usize, f64)]| {
            let (mut r, mut tx, _) = renderer(2);
            for &(slot, deck, bpm) in put {
                put_song(&mut r, &mut tx, slot, deck, bpm);
                r.decks[deck].playing = true;
            }
            render_left(&mut r, FRAMES)
        };
        let a = song(&[(0, 0, 120.0)]);
        let b = song(&[(1, 0, 93.0)]);
        let both = song(&[(0, 0, 120.0), (1, 1, 93.0)]);
        assert!(a.iter().zip(&b).any(|(a, b)| (a - b).abs() > 0.05));
        for (i, v) in both.iter().enumerate() {
            assert!((v - a[i] - b[i]).abs() < 1e-5, "frame {i}");
        }
    }

    /// Two bars of 120 as [`put_song`], without the test tone: silent before
    /// [`END`].
    fn quiet_song(r: &mut Renderer, tx: &mut Controls, slot: usize, deck: usize, bpm: f64) {
        put_song(r, tx, slot, deck, bpm);
        tx.push(Command::Project {
            slot,
            bus: BusSettings {
                gain: 0.3,
                ..BusSettings::default()
            },
        })
        .unwrap();
    }

    /// 4 beats at 120 bpm.
    const END: usize = 96_000;
    const END_TICK: u64 = 3840;

    /// Song 0 on deck 0, song 1 waiting on deck 1.
    fn two_songs(lead: i64) -> (Renderer, Controls, Arc<Shared>) {
        let (mut r, mut tx, shared) = renderer(2);
        quiet_song(&mut r, &mut tx, 0, 0, 120.0);
        quiet_song(&mut r, &mut tx, 1, 1, 93.0);
        let end_tick = END_TICK;
        tx.push(Command::Next(Some(Next {
            deck: 0,
            end_tick,
            lead,
        })))
        .unwrap();
        tx.push(Command::Play).unwrap();
        (r, tx, shared)
    }

    fn alone(slot: usize, bpm: f64, frames: usize) -> Vec<f32> {
        let (mut r, mut tx, _) = renderer(2);
        quiet_song(&mut r, &mut tx, slot, 0, bpm);
        tx.push(Command::Play).unwrap();
        render_left(&mut r, frames)
    }

    fn same(a: &[f32], b: &[f32]) {
        assert_eq!(a.len(), b.len());
        for (i, (a, b)) in a.iter().zip(b).enumerate() {
            assert!((a - b).abs() < 1e-5, "frame {i}: {a} {b}");
        }
    }

    #[test]
    fn the_next_song_starts_on_the_frame_the_last_one_ends() {
        const MORE: usize = 80_000;
        let first = alone(0, 120.0, END);
        let second = alone(1, 93.0, MORE + 1_000);
        // Sounding as late, later by 300 frames, sooner by 200.
        for lead in [0, 300, -200] {
            let (mut r, _tx, shared) = two_songs(lead);
            let out = render_left(&mut r, END + MORE);
            let at = (END as i64 - lead) as usize;
            same(&out[..END.min(at)], &first[..END.min(at)]);
            same(
                &out[at.max(END)..],
                &second[at.max(END) - at..END + MORE - at],
            );
            assert_eq!(shared.place(), (1, (END + MORE - at) as u64), "{lead}");
            assert!(shared.ringing.load(Ordering::Relaxed));
            assert!(shared.playing.load(Ordering::Relaxed));
        }
    }

    #[test]
    fn the_place_is_the_next_songs_from_the_end_on() {
        for (lead, after) in [(0, 0), (300, 300), (-200, 0)] {
            let (mut r, _tx, shared) = two_songs(lead);
            render_left(&mut r, END - 1);
            assert_eq!(shared.place(), (0, END as u64 - 1));
            render_left(&mut r, 1);
            assert_eq!(shared.place(), (1, after));
        }
    }

    #[test]
    fn an_ended_song_fades_out_then_is_not_processed() {
        let (mut r, mut tx, shared) = renderer(2);
        let on = |slot| Command::Project {
            slot,
            bus: BusSettings::default(),
        };
        for command in [
            on(0),
            on(1),
            Command::Deck { slot: 1, deck: 1 },
            // A clip far past the end, and an insert that never stops.
            Command::Clip {
                project: 0,
                clip: 0,
                audio: clip_of(400_000),
                place: ClipPlace::default(),
            },
            Command::Chain {
                project: 0,
                chain: BUS_CHAIN,
                slots: chain(vec![(1, false, effect(1.0, 0.01, false))]),
            },
            Command::Next(Some(Next {
                deck: 0,
                end_tick: END_TICK,
                lead: 0,
            })),
            Command::Play,
        ] {
            tx.push(command).unwrap();
        }
        let out = render_left(&mut r, END + 48_000 * 5);
        let at = |s: f64| out[END + (s * 48_000.0) as usize];
        assert!((out[END - 1] - 0.51).abs() < 1e-3);
        assert!((at(0.5) - 0.26).abs() < 1e-3, "{}", at(0.5));
        assert!((at(1.5) - 0.01).abs() < 1e-4, "only the insert");
        assert!((at(3.75) - 0.005).abs() < 1e-4, "its bus goes out");
        assert_eq!(at(4.1), 0.0);
        assert!(!shared.ringing.load(Ordering::Relaxed));
        assert!(!r.sounds(0) && r.sounds(1));
        assert!(!r.decks[0].playing);

        // Its slot goes; the deck takes another song, then goes back to it.
        for command in [
            Command::Remove(0),
            on(0),
            Command::Next(Some(Next {
                deck: 1,
                end_tick: 40_000,
                lead: 0,
            })),
        ] {
            tx.push(command).unwrap();
        }
        r.render(&mut []);
        assert!(!r.sounds(0), "waiting");
        render_left(&mut r, 1_000_000);
        assert_eq!((r.now, r.next), (0, None));
        assert_eq!(shared.place().0, 0);
    }

    #[test]
    fn a_next_song_that_began_early_leaves_nothing_behind() {
        let next = |deck, end_tick| {
            Command::Next(Some(Next {
                deck,
                end_tick,
                lead: 300,
            }))
        };
        // It has begun, its first sound still on its way.
        let begun = || {
            let (mut r, mut tx, shared) = two_songs(300);
            for at in [DelayAt::Click(1), DelayAt::Direct(1), DelayAt::Dry(1)] {
                let delay = Some(Delay::new(300));
                tx.push(Command::Delay { at, delay }).unwrap();
            }
            tx.push(Command::Click {
                on: true,
                gain: 1.0,
            })
            .unwrap();
            render_left(&mut r, END - 100);
            assert!(r.decks[1].playing);
            (r, tx, shared)
        };
        let held = |r: &Renderer| {
            [&r.click_delays[1], &r.direct_delays[1], &r.dry_delays[1]]
                .into_iter()
                .flatten()
                .any(|d| d.sides.iter().flatten().any(|v| *v != 0.0))
        };
        // Faded to a stop: the end passes, nothing goes on.
        let (mut r, mut tx, shared) = begun();
        assert!(held(&r));
        tx.push(Command::FadeStop(4_800)).unwrap();
        render_left(&mut r, 6_000);
        assert_eq!(shared.place().0, 0);
        assert!(!shared.playing.load(Ordering::Relaxed));
        assert!(!r.decks[1].playing && !held(&r));
        // A later end: it begins again there.
        let (mut r, mut tx, shared) = begun();
        tx.push(next(0, END_TICK + 960)).unwrap();
        render_left(&mut r, 200);
        assert_eq!(shared.place(), (0, END as u64 + 100));
        assert!(!r.decks[1].playing && !held(&r));
        render_left(&mut r, 24_000);
        assert_eq!(shared.place(), (1, 400));
        // One for the last song, read after the switch.
        tx.push(next(0, 1 << 20)).unwrap();
        r.render(&mut []);
        assert_eq!(r.next, None);
    }

    #[test]
    fn stopped_just_before_the_end_no_block_is_cut_short() {
        let (mut r, mut tx, _shared) = two_songs(0);
        render_left(&mut r, END - 1);
        assert_eq!(r.up_to_next(BLOCK), 1);
        tx.push(Command::Stop).unwrap();
        r.render(&mut []);
        assert_eq!(r.up_to_next(BLOCK), BLOCK);
        // The reservation stands: playing on, the next song starts there.
        tx.push(Command::Play).unwrap();
        r.render(&mut []);
        assert_eq!(r.up_to_next(BLOCK), 1);
    }

    #[test]
    fn only_playing_up_to_the_end_goes_on() {
        // Past the end by a jump.
        let (mut r, mut tx, shared) = two_songs(0);
        tx.push(Command::Seek(END as u64)).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!(shared.place(), (0, END as u64 + 1_000));
        // Back before it, in a loop around the end: not yet.
        tx.push(Command::Loop(Some((1, 3)))).unwrap();
        tx.push(Command::Seek(END as u64 - 500)).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!(shared.place(), (0, END as u64 + 500));
        // The loop off: the end goes on.
        tx.push(Command::Loop(None)).unwrap();
        tx.push(Command::Seek(END as u64 - 500)).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!(shared.place(), (1, 500));
        // Taken back.
        let (mut r, mut tx, shared) = two_songs(0);
        tx.push(Command::Next(None)).unwrap();
        render_left(&mut r, END + 10);
        assert_eq!(shared.place(), (0, END as u64 + 10));
    }

    #[test]
    fn a_stop_before_the_end_takes_back_a_song_that_began_early() {
        let (mut r, mut tx, shared) = two_songs(1_000);
        render_left(&mut r, END - 400);
        assert_eq!((r.decks[1].playing, r.decks[1].frame), (true, 600));
        tx.push(Command::Stop).unwrap();
        render_left(&mut r, 5_000);
        assert_eq!((r.decks[1].playing, r.decks[1].frame), (false, 0));
        assert!(!r.sounds(1));
        // From a little earlier it goes on as if nothing had been.
        tx.push(Command::Seek(END as u64 - 10_000)).unwrap();
        tx.push(Command::Play).unwrap();
        let out = render_left(&mut r, 20_000);
        same(&out[10_000..], &alone(1, 93.0, 11_000)[1_000..]);
        assert_eq!(shared.place(), (1, 11_000));
        // A stop now is for both.
        tx.push(Command::Stop).unwrap();
        render_left(&mut r, 1_000);
        assert!(!r.decks[0].playing && !r.decks[1].playing);
    }

    #[test]
    fn a_recording_drops_the_next_song() {
        let (mut r, mut tx, _) = two_songs(0);
        tx.push(Command::Arm {
            count_in_beats: 4,
            looped: false,
        })
        .unwrap();
        r.render(&mut []);
        assert_eq!(r.next, None);
    }

    #[test]
    fn the_same_tempo_again_moves_nothing() {
        let (mut r, mut tx, _) = renderer(2);
        quiet_song(&mut r, &mut tx, 0, 0, 120.0);
        tx.push(Command::Play).unwrap();
        let mut out = render_left(&mut r, 5_000);
        tx.push(Command::Tempo {
            deck: 0,
            bpm: 120.0,
            beats_per_bar: 4,
        })
        .unwrap();
        out.extend(render_left(&mut r, 20_000));
        same(&out, &alone(0, 120.0, 25_000));
    }

    #[test]
    fn the_transport_moves_only_the_deck_that_plays() {
        let (mut r, mut tx, shared) = renderer(2);
        put_song(&mut r, &mut tx, 0, 0, 120.0);
        put_song(&mut r, &mut tx, 1, 1, 93.0);
        tx.push(Command::Loop(Some((1, 2)))).unwrap();
        tx.push(Command::Play).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!((r.decks[0].frame, r.decks[1].frame), (1_000, 0));
        assert_eq!(r.parts[1][0].next, 0, "waiting: none of its notes began");

        // While both play: a tempo, a seek and the loop are deck 0's.
        r.decks[1].playing = true;
        tx.push(Command::Tempo {
            deck: 0,
            bpm: 60.0,
            beats_per_bar: 3,
        })
        .unwrap();
        tx.push(Command::Seek(48_000 * 3 - 500)).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!((r.decks[0].frame, r.decks[1].frame), (500, 1_000));
        assert_eq!((r.decks[1].bpm, r.decks[1].beats_per_bar), (93.0, 4));
        assert_eq!(shared.frame.load(Ordering::Relaxed), 500);

        // A stop ends both; a removed project's slot is on deck 0 again.
        tx.push(Command::Stop).unwrap();
        tx.push(Command::Remove(1)).unwrap();
        render_left(&mut r, 1_000);
        assert_eq!((r.decks[0].frame, r.decks[1].frame), (500, 0));
        assert_eq!(r.deck_of[1], 0);
    }

    #[test]
    fn each_deck_delays_its_own_click() {
        let (mut r, mut tx, _) = renderer(2);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Click(1),
            delay: Some(Delay::new(300)),
        })
        .unwrap();
        r.render(&mut []);
        r.decks[1].playing = true;
        let out = render_left(&mut r, 1_000);
        assert_eq!(out[..300].iter().find(|v| **v != 0.0), None);
        assert!(first_loud(&out, 0.05).is_some_and(|i| i < 310));
        // The transport's deck has none of its own.
        let (mut r, mut tx, _) = renderer(2);
        tx.push(Command::Click {
            on: true,
            gain: 1.0,
        })
        .unwrap();
        tx.push(Command::Delay {
            at: DelayAt::Click(1),
            delay: Some(Delay::new(300)),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        assert!(first_loud(&render_left(&mut r, 1_000), 0.05).is_some_and(|i| i < 10));
    }

    #[test]
    fn a_looped_recording_counts_on_while_the_loop_goes_back() {
        let (mut r, mut tx, shared) = renderer(1);
        // Bar 2 of 4/4 at 120 bpm, 48 kHz: a lap is 96 000 frames.
        tx.push(Command::Seek(96_000)).unwrap();
        tx.push(Command::Loop(Some((2, 3)))).unwrap();
        tx.push(Command::Arm {
            count_in_beats: 1,
            looped: true,
        })
        .unwrap();
        shared.input_flowing.store(true, Ordering::Relaxed);
        r.render(&mut vec![0.0; 24_010]);
        assert!(shared.record_started.load(Ordering::Relaxed));
        assert_eq!(shared.record_laps.load(Ordering::Relaxed), 0);
        tx.take_stamps().for_each(drop);
        r.render(&mut vec![0.0; 2 * 96_000]);
        r.render(&mut [0.0; 10]);
        assert_eq!(shared.record_laps.load(Ordering::Relaxed), 2);
        assert!(shared.frame.load(Ordering::Relaxed) < 96_100);
        let frames: Vec<i64> = tx.take_stamps().map(|s| s.frame).collect();
        assert_eq!(frames[1] - frames[0], 2 * 96_000);
        assert!((1..10).contains(&frames[0]), "{frames:?}");
        shared.reset_recording();
        assert_eq!(shared.record_laps.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn other_notes_leave_the_ones_that_sound() {
        let (mut r, mut tx, _) = renderer(1);
        let notes = |notes| part_of(notes).unwrap();
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Part {
            project: 0,
            part: 0,
            data: part_of(&[(0, 3_840, 69)]),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        r.render(&mut vec![0.0; 9_600]);
        tx.push(Command::PartNotes {
            project: 0,
            part: 0,
            data: notes(&[(0, 480, 72), (3_840, 480, 72)]),
        })
        .unwrap();
        r.render(&mut vec![0.0; 9_600]);
        assert_eq!(r.synth.sounding(), 1, "no cut, and nothing that is over");
        tx.empty_trash();
    }

    #[test]
    fn a_recording_waits_for_the_input_counts_in_one_bar_then_plays() {
        let (mut r, mut tx, shared) = renderer(1);
        // 120 bpm, 4/4 at 48 kHz: a beat is 24 000 frames, a bar 96 000.
        tx.push(Command::Seek(96_000)).unwrap();
        tx.push(Command::Loop(Some((2, 3)))).unwrap();
        tx.push(Command::Arm {
            count_in_beats: 4,
            looped: false,
        })
        .unwrap();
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
        assert_eq!(
            tx.take_stamps().count(),
            0,
            "it counted from its first frame on"
        );
        assert!(!shared.record_started.load(Ordering::Relaxed));

        let before = shared.now_ns();
        r.render(&mut out[..100]);
        assert!(shared.record_started.load(Ordering::Relaxed));
        assert!(!shared.counting_in.load(Ordering::Relaxed));
        assert_eq!(shared.record_start_frame.load(Ordering::Relaxed), 96_000);
        let stamped = shared.record_start_ns.load(Ordering::Relaxed);
        assert!(stamped >= before);
        assert!(stamped < before + 500_000_000);
        assert!(shared.playing.load(Ordering::Relaxed));

        // The loop (bars 2–3) is off while armed: it goes straight on.
        let mut long = vec![0.0; 2 * 96_000];
        r.render(&mut long);
        assert!(shared.frame.load(Ordering::Relaxed) > 3 * 96_000);
        let stamps: Vec<_> = tx.take_stamps().collect();
        let frames: Vec<i64> = stamps.iter().map(|s| s.frame).collect();
        // The count's last frame, then from the first beat on.
        assert_eq!(frames, [-1, 99]);
        assert!(stamps[0].ns >= before && stamps[1].ns > stamps[0].ns);

        tx.push(Command::Disarm).unwrap();
        r.render(&mut out[..10]);
        assert!(!shared.playing.load(Ordering::Relaxed));
    }

    #[test]
    fn a_count_clicks_with_the_transport_still_then_plays() {
        let (mut r, mut tx, shared) = renderer(1);
        // 120 bpm at 48 kHz: a beat is 24 000 frames. After a fade the
        // clicks sound again.
        tx.push(Command::Play).unwrap();
        tx.push(Command::FadeStop(10)).unwrap();
        r.render(&mut [0.0; 1_000]);
        tx.push(Command::Seek(0)).unwrap();
        tx.push(Command::CountIn { beats: 3 }).unwrap();
        for left in [3, 2, 1] {
            let mut beat = vec![0.0; 24_000];
            r.render(&mut beat[..12_000]);
            assert_eq!(shared.count_left.load(Ordering::Relaxed), left);
            r.render(&mut beat[12_000..]);
            assert!(beat[..1_000].iter().any(|v| v.abs() > 0.1), "{left}");
            assert!(beat[2_000..].iter().all(|v| v.abs() < 0.01), "{left}");
            assert_eq!(shared.frame.load(Ordering::Relaxed), 0);
            assert!(!shared.playing.load(Ordering::Relaxed));
        }
        r.render(&mut [0.0; 100]);
        assert_eq!(shared.count_left.load(Ordering::Relaxed), 0);
        assert!(shared.playing.load(Ordering::Relaxed));
        assert_eq!(shared.frame.load(Ordering::Relaxed), 100, "no gap");
    }

    #[test]
    fn a_stopped_count_never_plays() {
        for stop in [|| Command::Stop, || Command::FadeStop(4_800)] {
            let (mut r, mut tx, shared) = renderer(1);
            tx.push(Command::CountIn { beats: 2 }).unwrap();
            r.render(&mut vec![0.0; 24_000]);
            tx.push(stop()).unwrap();
            let mut rest = vec![0.0; 96_000];
            r.render(&mut rest);
            assert!(rest.iter().all(|&v| v == 0.0));
            assert_eq!(shared.count_left.load(Ordering::Relaxed), 0);
            assert!(!shared.playing.load(Ordering::Relaxed));
        }
    }

    #[test]
    fn a_recording_stopped_during_the_count_in_never_starts() {
        let (mut r, mut tx, shared) = renderer(1);
        shared.input_flowing.store(true, Ordering::Relaxed);
        tx.push(Command::Arm {
            count_in_beats: 4,
            looped: false,
        })
        .unwrap();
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

    #[test]
    fn the_pan_keeps_the_centre_at_0_db_and_fades_the_far_side() {
        let at = |gain: f32, pan: f32, mute: bool| {
            ChannelSettings {
                gain,
                pan,
                mute,
                ..ChannelSettings::default()
            }
            .gains()
        };
        assert_eq!(at(1.0, 0.0, false), [1.0, 1.0]);
        assert_eq!(at(2.0, 0.0, false), [2.0, 2.0]);
        let [l, r] = at(1.0, -1.0, false);
        assert!(l == 1.0 && r.abs() < 1e-6, "{l} {r}");
        let [l, r] = at(1.0, 0.5, false);
        assert!((l - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6 && r == 1.0);
        assert_eq!(at(1.0, 0.3, true), [0.0, 0.0]);
    }

    fn settings(gain: f32, pan: f32, mute: bool) -> ChannelSettings {
        ChannelSettings {
            gain,
            pan,
            mute,
            ..ChannelSettings::default()
        }
    }

    #[test]
    fn a_clip_on_a_track_goes_through_its_fader_smoothly() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Clip {
            project: 0,
            clip: 0,
            audio: clip_of(48_000),
            place: ClipPlace {
                channel: Some(2),
                ..ClipPlace::default()
            },
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        // More than a block: the buffer is cut, nothing changes.
        assert_eq!(bus_peak(&mut r, &shared, 1_000), [0.5, 0.25]);
        let track = FIRST_TRACK + 2;
        assert_eq!(shared.take_channel_peaks()[0][track], [0.5, 0.25]);

        // Down to silence across the next block, not at once.
        let channel = |settings| Command::Channel {
            project: 0,
            channel: track,
            settings,
        };
        tx.push(channel(settings(0.0, 0.0, false))).unwrap();
        let mut out = vec![0.0; BLOCK * 2];
        r.render(&mut out);
        assert!(out[0] > 0.49 && out[0] < 0.5, "{}", out[0]);
        assert!(out[(BLOCK / 2) * 2] > 0.2 && out[(BLOCK / 2) * 2] < 0.3);
        assert!(out[(BLOCK - 1) * 2].abs() < 1e-6);
        shared.take_peaks();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0]);

        // Half, panned right: the left falls silent.
        tx.push(channel(settings(0.5, 1.0, false))).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        let [l, r_] = bus_peak(&mut r, &shared, 100);
        assert!(l < 1e-6 && (r_ - 0.125).abs() < 1e-6, "{l} {r_}");

        // Muted.
        tx.push(channel(settings(1.0, 0.0, true))).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0]);

        // A clip without a track goes straight into the bus.
        tx.push(Command::ClipPlace {
            project: 0,
            clip: 0,
            place: ClipPlace::default(),
        })
        .unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.5, 0.25]);
    }

    #[test]
    fn sends_reach_a_return_which_goes_into_the_bus() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Clip {
            project: 0,
            clip: 0,
            audio: clip_of(48_000),
            place: ClipPlace {
                channel: Some(0),
                ..ClipPlace::default()
            },
        })
        .unwrap();
        let mut sends = [0.0; RETURN_CHANNELS];
        sends[3] = 0.5;
        let track = ChannelSettings {
            sends,
            ..ChannelSettings::default()
        };
        tx.push(Command::Channel {
            project: 0,
            channel: FIRST_TRACK,
            settings: track,
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        shared.take_channel_peaks();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.75, 0.375]);
        let peaks = shared.take_channel_peaks()[0];
        assert_eq!(peaks[FIRST_RETURN + 3], [0.25, 0.125]);
        assert_eq!(
            peaks[FIRST_TRACK],
            [0.5, 0.25],
            "post-fader, before the send"
        );

        // The return's own fader.
        let ret = |settings| Command::Channel {
            project: 0,
            channel: FIRST_RETURN + 3,
            settings,
        };
        tx.push(ret(settings(0.0, 0.0, true))).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.5, 0.25]);
        tx.push(ret(ChannelSettings::default())).unwrap();

        // A muted channel sends nothing either.
        tx.push(Command::Channel {
            project: 0,
            channel: FIRST_TRACK,
            settings: ChannelSettings {
                mute: true,
                ..track
            },
        })
        .unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0]);

        // Removing the project puts its channels back.
        tx.push(Command::Remove(0)).unwrap();
        r.render(&mut [0.0; 4]);
        assert_eq!(
            r.strips[0][FIRST_TRACK].settings,
            ChannelSettings::default()
        );
    }

    #[test]
    fn a_part_channel_pans_its_mono_part_and_the_render_time_is_said() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Part {
            project: 0,
            part: 1,
            data: part(Instrument::Lead, &[(0, 96_000, 69)]),
        })
        .unwrap();
        tx.push(Command::Channel {
            project: 0,
            channel: 1,
            settings: settings(1.0, -1.0, false),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        play(&mut r, &shared, BLOCK);
        let mut out = vec![0.0; 2048 * 2];
        r.render(&mut out);
        let [l, right] = shared.take_channel_peaks()[0][1];
        assert!(l > 0.01 && right < 1e-6, "{l} {right}");
        assert!(out.chunks(2).all(|f| f[1].abs() < 1e-6));
        let cpu = shared.take_cpu();
        assert!(cpu > 0.0 && cpu.is_finite(), "{cpu}");
        assert_eq!(shared.take_cpu(), 0.0, "taken");

        // Emptying the part puts its channel back.
        tx.push(Command::Part {
            project: 0,
            part: 1,
            data: None,
        })
        .unwrap();
        r.render(&mut [0.0; 4]);
        assert_eq!(r.strips[0][1].settings, ChannelSettings::default());
    }

    /// A test effect: times `gain`, plus `tail` added every frame (a
    /// reverb's tail after the sound stops), or NaN when `nan`.
    struct Gain {
        gain: f32,
        tail: f32,
        nan: bool,
    }

    impl Effect for Gain {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            for (i, o) in input.iter().zip(output) {
                for (a, b) in i.iter().zip(o.iter_mut()) {
                    *b = if self.nan {
                        f32::NAN
                    } else {
                        a * self.gain + self.tail
                    };
                }
            }
        }
    }

    fn effect(gain: f32, tail: f32, nan: bool) -> Option<Box<dyn Effect>> {
        Some(Box::new(Gain { gain, tail, nan }))
    }

    /// An insert of a test chain: serial, bypass, a new effect.
    type Planned = (u64, bool, Option<Box<dyn Effect>>);

    fn chain(slots: Vec<Planned>) -> [Option<ChainSlot>; MAX_INSERTS] {
        let mut out: [Option<ChainSlot>; MAX_INSERTS] = std::array::from_fn(|_| None);
        for (i, (serial, bypass, effect)) in slots.into_iter().enumerate() {
            out[i] = Some(ChainSlot {
                serial,
                bypass,
                effect,
            });
        }
        out
    }

    fn trash_of(tx: &mut Controls) -> (usize, Vec<u64>) {
        let mut effects = 0;
        let mut stopped = Vec::new();
        while let Ok(t) = tx.trash.pop() {
            match t {
                Trash::Effect(_) => effects += 1,
                Trash::Stopped(serial) => stopped.push(serial),
                _ => {}
            }
        }
        (effects, stopped)
    }

    #[test]
    fn inserts_run_in_order_before_the_fader_and_are_kept_moved_and_trashed() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        tx.push(Command::Clip {
            project: 0,
            clip: 0,
            audio: clip_of(48_000),
            place: ClipPlace {
                channel: Some(0),
                ..ClipPlace::default()
            },
        })
        .unwrap();
        tx.push(Command::Channel {
            project: 0,
            channel: FIRST_TRACK,
            settings: settings(0.5, 0.0, false),
        })
        .unwrap();
        tx.push(Command::Chain {
            project: 0,
            chain: FIRST_TRACK,
            slots: chain(vec![
                (1, false, effect(0.5, 0.0, false)),
                (2, false, effect(0.5, 0.0, false)),
            ]),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        // 0.5 / -0.25 × 0.5 × 0.5, then the fader's 0.5.
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0625, 0.03125]);

        // Bypass the first, keep the second (no new effect): only one runs.
        tx.push(Command::Chain {
            project: 0,
            chain: FIRST_TRACK,
            slots: chain(vec![(2, false, None), (1, true, None)]),
        })
        .unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.125, 0.0625]);
        assert_eq!(trash_of(&mut tx), (0, vec![]), "both kept");

        // Taking one out trashes it; an empty chain trashes the rest.
        tx.push(Command::Chain {
            project: 0,
            chain: FIRST_TRACK,
            slots: chain(vec![(1, true, None)]),
        })
        .unwrap();
        bus_peak(&mut r, &shared, 100);
        assert_eq!(trash_of(&mut tx), (1, vec![]));
        tx.push(Command::Chain {
            project: 0,
            chain: FIRST_TRACK,
            slots: chain(vec![]),
        })
        .unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.25, 0.125]);
        assert_eq!(trash_of(&mut tx), (1, vec![]));
        assert_eq!(r.chained[0], 0);
    }

    #[test]
    fn an_insert_runs_on_silence_a_part_turns_stereo_and_nan_stops_it() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
        })
        .unwrap();
        // Nothing plays on part channel 2, yet its insert's tail sounds,
        // on both sides.
        tx.push(Command::Chain {
            project: 0,
            chain: 2,
            slots: chain(vec![(7, false, effect(1.0, 0.25, false))]),
        })
        .unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.25, 0.25]);
        assert_eq!(shared.take_channel_peaks()[0][2], [0.25, 0.25]);

        // NaN: silent, then passed by (the tail is gone), and said once.
        tx.push(Command::Chain {
            project: 0,
            chain: 2,
            slots: chain(vec![(8, false, effect(1.0, 0.0, true))]),
        })
        .unwrap();
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.0, 0.0]);
        bus_peak(&mut r, &shared, 100);
        assert_eq!(trash_of(&mut tx), (1, vec![8]));
        assert_eq!(tx.empty_trash(), Vec::<u64>::new());
    }

    #[test]
    fn the_bus_chain_runs_after_the_channels_and_a_removed_project_trashes_its_inserts() {
        let (mut r, mut tx, shared) = renderer(2);
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings {
                gain: 0.5,
                ..BusSettings::default()
            },
        })
        .unwrap();
        tx.push(Command::Clip {
            project: 0,
            clip: 0,
            audio: clip_of(48_000),
            place: ClipPlace::default(),
        })
        .unwrap();
        tx.push(Command::Chain {
            project: 0,
            chain: BUS_CHAIN,
            slots: chain(vec![(3, false, effect(0.5, 0.0, false))]),
        })
        .unwrap();
        tx.push(Command::Chain {
            project: 0,
            chain: FIRST_RETURN,
            slots: chain(vec![(4, false, effect(1.0, 0.0, false))]),
        })
        .unwrap();
        tx.push(Command::Play).unwrap();
        bus_peak(&mut r, &shared, BLOCK);
        // The clip straight into the bus, × 0.5 (insert) × 0.5 (bus gain).
        assert_eq!(bus_peak(&mut r, &shared, 100), [0.125, 0.0625]);
        tx.push(Command::Remove(0)).unwrap();
        r.render(&mut [0.0; 4]);
        assert_eq!(trash_of(&mut tx).0, 2);
        assert_eq!(r.chained[0], 0);
        // A chain for a slot that does not exist is trashed at once.
        tx.push(Command::Chain {
            project: MAX_PROJECTS,
            chain: 0,
            slots: chain(vec![(5, false, effect(1.0, 0.0, false))]),
        })
        .unwrap();
        r.render(&mut [0.0; 4]);
        assert_eq!(trash_of(&mut tx).0, 1);
    }
}
