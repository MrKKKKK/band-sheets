//! The send bus (D8-1, docs/syncroom-design.md §1 / §3), platform-free: one
//! for the whole engine, its last insert the SYNCROOM bridge. What goes in
//! (the live input, the backing when it is sent) reaches the others in the
//! room; what the bridge gives back (their mix) is heard with the song.
//!
//! - [`SendBus`] = the audio thread's side: mixes the block for the bridge,
//!   runs it every block (also while the transport stands), and tells from
//!   the sound whether it is connected ([`Link`]): a bridge SYNCROOM does
//!   not listen to gives back exactly what it got. Until it is known to be
//!   connected its return is silent, or one's own voice would come back.
//!   Without a bridge the bus is silent. The click and the count-in never
//!   reach it (the renderer adds them after).
//! - [`SendDesk`] = the server's side: what `send.set` asked for, and the
//!   one bridge that runs. SYNCROOM takes a single instance, so the old one
//!   is closed before a new one loads ([`SendJob`]).

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use crate::live::{LIVE_CHANNELS, LiveReader};
use crate::mix::{BLOCK, ChannelSettings, Effect, Shared, Trash};
use crate::server::{PluginLoad, StateFrom};

/// A block quieter than this (−100 dBFS) is silence for [`Link`]; more than
/// [`SAME`], or a faint input and a return still silent would look alike.
const SILENT: f32 = 1e-5;
/// Samples closer than this are the same.
const SAME: f32 = 1e-6;
/// The bus and the return move to a new gain in this long.
const RAMP_SECONDS: f64 = 0.015;
/// The return must pass the sound through this long to be called so.
const THROUGH_SECONDS: f64 = 0.5;

/// What a bridge's sound says about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Heard {
    /// Nothing sounded yet.
    Unknown,
    /// It gave back something else than it got.
    Linked,
    /// It gave back what it got.
    Through,
}

/// The bridge's state as the meters say it ([`Shared::send_link`]).
pub const LINK_CHECKING: u32 = 0;
pub const LINK_RUNNING: u32 = 1;
pub const LINK_THROUGH: u32 = 2;

/// Tells a connected bridge from one that passes its input through.
struct Link {
    heard: Heard,
    /// The last block's vote; two alike in a row decide.
    vote: Heard,
    /// Frames since it was found to pass through.
    through: f64,
    said: u32,
}

impl Link {
    fn new() -> Self {
        Self {
            heard: Heard::Unknown,
            vote: Heard::Unknown,
            through: 0.0,
            said: LINK_CHECKING,
        }
    }

    /// One block: what went in and what came back. Blocks silent on both
    /// sides decide nothing.
    fn block(&mut self, sent: [&[f32]; 2], back: [&[f32]; 2], through_frames: f64) {
        let loud = |x: [&[f32]; 2]| x.iter().any(|s| s.iter().any(|v| v.abs() >= SILENT));
        let vote = if loud(sent) {
            let same = sent
                .iter()
                .zip(back)
                .all(|(s, b)| s.iter().zip(b).all(|(s, b)| (s - b).abs() <= SAME));
            if same { Heard::Through } else { Heard::Linked }
        } else if loud(back) {
            Heard::Linked
        } else {
            Heard::Unknown
        };
        if vote != Heard::Unknown {
            if vote == self.vote && vote != self.heard {
                self.heard = vote;
                self.through = 0.0;
            }
            self.vote = vote;
        }
        match self.heard {
            Heard::Unknown => {}
            Heard::Linked => self.said = LINK_RUNNING,
            Heard::Through => {
                self.through += sent[0].len() as f64;
                if self.through >= through_frames {
                    self.said = LINK_THROUGH;
                }
            }
        }
    }
}

/// What the bus sends ([`SendDesk`] works it out).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct SendSettings {
    /// Each live channel's left and right gain.
    pub inputs: [[f32; 2]; LIVE_CHANNELS],
    /// The song goes in too.
    pub backing: bool,
}

/// A bridge for the audio thread.
pub struct Bridge {
    pub serial: u64,
    pub effect: Box<dyn Effect>,
}

impl std::fmt::Debug for Bridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Bridge({})", self.serial)
    }
}

struct Running {
    bridge: Bridge,
    link: Link,
    /// Gave NaN or infinity: silent until replaced.
    stopped: bool,
    /// Asked to go: it goes once both gates are shut.
    leaving: bool,
    /// The gains into it and out of it (0 … 1, ramped).
    gate: f32,
    back: f32,
}

/// The audio thread's side.
pub struct SendBus {
    settings: SendSettings,
    /// The gains the last block ended with.
    gains: [[f32; 2]; LIVE_CHANNELS],
    backing: f32,
    live: Option<Box<LiveReader>>,
    running: Option<Running>,
    ramp: f32,
    through_frames: f64,
    /// `BLOCK` frames each, allocated once.
    input: Vec<[f32; LIVE_CHANNELS]>,
    sent: [Vec<f32>; 2],
    back: [Vec<f32>; 2],
    shared: Arc<Shared>,
}

/// Moves `from` towards `to` by at most `by`.
fn step(from: f32, to: f32, by: f32) -> f32 {
    from + (to - from).clamp(-by, by)
}

impl SendBus {
    pub fn new(sample_rate: f64, shared: Arc<Shared>) -> Self {
        let block = || vec![0.0; BLOCK];
        Self {
            settings: SendSettings::default(),
            gains: [[0.0; 2]; LIVE_CHANNELS],
            backing: 0.0,
            live: None,
            running: None,
            ramp: (1.0 / (RAMP_SECONDS * sample_rate)) as f32,
            through_frames: THROUGH_SECONDS * sample_rate,
            input: vec![[0.0; LIVE_CHANNELS]; BLOCK],
            sent: [block(), block()],
            back: [block(), block()],
            shared,
        }
    }

    pub fn set(&mut self, settings: SendSettings) {
        self.settings = settings;
    }

    /// The live input to read from now on; the one before, to free.
    pub fn set_live(&mut self, live: Option<Box<LiveReader>>) -> Option<Trash> {
        std::mem::replace(&mut self.live, live).map(Trash::Live)
    }

    /// The bridge to run (none = the one running fades out, then goes to
    /// the trash); one that had no time to go is given back to free.
    pub fn set_bridge(&mut self, bridge: Option<Bridge>) -> Option<Trash> {
        let Some(bridge) = bridge else {
            if let Some(r) = &mut self.running {
                r.leaving = true;
            }
            return None;
        };
        if let Some(live) = &mut self.live {
            // What waited meanwhile would only be late.
            live.restart();
        }
        self.shared
            .send_link
            .store(LINK_CHECKING, Ordering::Relaxed);
        let old = self.running.replace(Running {
            bridge,
            link: Link::new(),
            stopped: false,
            leaving: false,
            gate: 0.0,
            back: 0.0,
        });
        old.map(|r| Trash::Effect(r.bridge.effect))
    }

    /// A bridge is there: the renderer gives the song and adds the return.
    pub fn active(&self) -> bool {
        self.running.is_some()
    }

    /// Where the renderer writes the block's song (the projects' sum,
    /// before the master gain) before [`run`](Self::run).
    pub fn song(&mut self, side: usize) -> &mut [f32] {
        &mut self.sent[side]
    }

    /// What the bridge gave back for the block, faded.
    pub fn back(&self, side: usize) -> &[f32] {
        &self.back[side]
    }

    /// One block of `n` frames through the bridge.
    pub fn run(&mut self, n: usize, playing: bool, trash: &mut rtrb::Producer<Trash>) {
        let Some(r) = &mut self.running else {
            return;
        };
        let input = &mut self.input[..n];
        match &mut self.live {
            Some(live) => {
                live.read(input);
                self.shared
                    .live_held
                    .store((live.held_seconds() as f32).to_bits(), Ordering::Relaxed);
                self.shared.live_gaps.store(live.dry, Ordering::Relaxed);
            }
            None => input.fill([0.0; LIVE_CHANNELS]),
        }
        let open = !(r.leaving || r.stopped);
        let [sl, sr] = &mut self.sent;
        let (sl, sr) = (&mut sl[..n], &mut sr[..n]);
        let backing = if self.settings.backing { 1.0 } else { 0.0 };
        let mut peak = 0.0f32;
        for (i, frame) in input.iter().enumerate() {
            self.backing = step(self.backing, backing, self.ramp);
            r.gate = step(r.gate, if open { 1.0 } else { 0.0 }, self.ramp);
            let mut mix = [sl[i] * self.backing, sr[i] * self.backing];
            for (c, v) in frame.iter().enumerate() {
                for (side, m) in mix.iter_mut().enumerate() {
                    let g = &mut self.gains[c][side];
                    *g = step(*g, self.settings.inputs[c][side], self.ramp);
                    *m += v * *g;
                }
            }
            sl[i] = mix[0] * r.gate;
            sr[i] = mix[1] * r.gate;
            peak = peak.max(sl[i].abs()).max(sr[i].abs());
        }
        self.shared.hold_send(peak);
        let [bl, br] = &mut self.back;
        let (bl, br) = (&mut bl[..n], &mut br[..n]);
        bl.fill(0.0);
        br.fill(0.0);
        if !r.stopped {
            r.bridge
                .effect
                .process([&*sl, &*sr], [&mut *bl, &mut *br], playing);
            let finite = crate::guard::finite_or_silence(bl) & crate::guard::finite_or_silence(br);
            if finite {
                r.link
                    .block([&*sl, &*sr], [&*bl, &*br], self.through_frames);
                self.shared.send_link.store(r.link.said, Ordering::Relaxed);
            } else {
                bl.fill(0.0);
                br.fill(0.0);
                r.stopped = true;
                let _ = trash.push(Trash::Stopped(r.bridge.serial));
            }
        }
        // A bridge just found to pass through is cut at once, not faded:
        // the block would give one's own voice back.
        // The way back up starts from silence, after it.
        let through = r.link.vote == Heard::Through;
        let heard = open && !through && r.link.heard == Heard::Linked;
        if through {
            bl.fill(0.0);
            br.fill(0.0);
            r.back = 0.0;
        }
        for (l, r_) in bl.iter_mut().zip(br.iter_mut()) {
            r.back = step(r.back, if heard { 1.0 } else { 0.0 }, self.ramp);
            *l *= r.back;
            *r_ *= r.back;
        }
        if r.leaving && r.gate == 0.0 && r.back == 0.0 {
            let gone = self.running.take().expect("running");
            if let Err(rtrb::PushError::Full(t)) = trash.push(Trash::Effect(gone.bridge.effect)) {
                // Leaked rather than freed here.
                std::mem::forget(t);
            }
        }
    }
}

/// The plugin `send.set` names.
#[derive(Debug, Clone, PartialEq)]
pub struct BridgeWant {
    pub path: PathBuf,
    pub plugin: Option<String>,
    /// Its number in the crumbs (0 = none).
    pub crumb: u32,
}

/// One live input of `send.set`: a channel of the device, from 1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct InputWant {
    pub channel: u16,
    pub gain: f32,
    pub pan: f32,
    pub mute: bool,
}

/// The bridge to close first (its serial), then the one to load, both on
/// the main thread without the server's lock.
#[derive(Debug, Clone, PartialEq)]
pub struct SendJob {
    pub old: Option<u64>,
    pub load: Option<PluginLoad>,
    pub rate: u32,
}

/// The live input the audio thread is to read: channels of the device
/// (from 1) at the output's rate; another `output` is another renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiveWant {
    pub channels: [Option<u16>; LIVE_CHANNELS],
    pub rate: u32,
    pub output: u64,
}

/// The server's side.
#[derive(Debug, Default)]
pub struct SendDesk {
    pub want: Option<BridgeWant>,
    pub inputs: Vec<InputWant>,
    pub backing: bool,
    /// The bridge the audio thread runs.
    pub running: Option<u64>,
    /// One told to go, not known to be closed.
    closing: Option<u64>,
    pub stopped: bool,
    pub failed: Option<String>,
    pub latency: u32,
    /// What runs is not what is wanted.
    changed: bool,
}

impl SendDesk {
    /// What `send.set` asked for. A bridge that failed or stopped is loaded
    /// again only for another plugin (or after it was taken off).
    pub fn set(&mut self, want: Option<BridgeWant>, inputs: Vec<InputWant>, backing: bool) {
        self.inputs = inputs;
        self.backing = backing;
        let same = match (&self.want, &want) {
            (Some(a), Some(b)) => a.path == b.path && a.plugin == b.plugin,
            (None, None) => true,
            _ => false,
        };
        self.want = want;
        if !same {
            self.failed = None;
            self.changed = true;
        }
    }

    pub fn settings(&self) -> SendSettings {
        let mut out = SendSettings {
            backing: self.backing,
            ..Default::default()
        };
        for (gains, input) in out.inputs.iter_mut().zip(&self.inputs) {
            *gains = ChannelSettings {
                gain: input.gain,
                pan: input.pan,
                mute: input.mute,
                ..Default::default()
            }
            .gains();
        }
        out
    }

    /// The output (and what ran on it) is gone: load again on the next.
    pub fn output_changed(&mut self) {
        self.closing = self.running.take().or(self.closing);
        self.failed = None;
        self.stopped = false;
        self.changed = self.want.is_some() || self.closing.is_some();
    }

    /// There is a [`SendJob`] to do.
    pub fn waits(&self) -> bool {
        self.changed
    }

    /// The job to do; `serial` numbers the new instance. The caller has
    /// told the audio thread to let the running bridge go.
    pub fn job(&mut self, rate: Option<u32>, serial: u64) -> SendJob {
        self.changed = false;
        self.stopped = false;
        self.closing = self.running.take().or(self.closing);
        let load = match (&self.want, rate) {
            (Some(_), Some(r)) if r != 44_100 && r != 48_000 => {
                self.failed = Some(format!("SYNCROOM takes 44.1 or 48 kHz, not {r} Hz"));
                None
            }
            (Some(want), Some(_)) => Some(PluginLoad {
                serial,
                crumb: want.crumb,
                path: want.path.clone(),
                plugin: want.plugin.clone(),
                state: StateFrom::Nothing,
                warm_up: true,
            }),
            // Loaded once there is an output.
            _ => None,
        };
        SendJob {
            old: self.closing,
            load,
            rate: rate.unwrap_or(0),
        }
    }

    /// The old bridge is closed.
    pub fn closed(&mut self) {
        self.closing = None;
    }

    /// `loading | checking | running | through | failed | stopped`; none
    /// without a bridge wanted.
    pub fn state(&self, link: u32) -> Option<&'static str> {
        self.want.as_ref()?;
        Some(if self.failed.is_some() {
            "failed"
        } else if self.stopped {
            "stopped"
        } else if self.running.is_none() {
            "loading"
        } else {
            match link {
                LINK_RUNNING => "running",
                LINK_THROUGH => "through",
                _ => "checking",
            }
        })
    }

    /// The live input to read, while a bridge runs.
    pub fn live(&self, rate: u32, output: u64) -> Option<LiveWant> {
        if self.running.is_none() || self.inputs.is_empty() {
            return None;
        }
        let mut channels = [None; LIVE_CHANNELS];
        for (c, input) in channels.iter_mut().zip(&self.inputs) {
            *c = Some(input.channel);
        }
        Some(LiveWant {
            channels,
            rate,
            output,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::live_ring;

    /// Gives back what it gets `late` frames later, times `gain`.
    struct Echo {
        line: std::collections::VecDeque<[f32; 2]>,
        gain: f32,
    }

    impl Effect for Echo {
        fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _playing: bool) {
            let [ol, or] = output;
            for i in 0..ol.len() {
                self.line.push_back([input[0][i], input[1][i]]);
                let [l, r] = self.line.pop_front().unwrap();
                ol[i] = l * self.gain;
                or[i] = r * self.gain;
            }
        }
    }

    fn echo(serial: u64, late: usize, gain: f32) -> Option<Bridge> {
        Some(Bridge {
            serial,
            effect: Box::new(Echo {
                line: vec![[0.0; 2]; late].into(),
                gain,
            }),
        })
    }

    struct Rig {
        bus: SendBus,
        shared: Arc<Shared>,
        tx: rtrb::Producer<Trash>,
        rx: rtrb::Consumer<Trash>,
    }

    impl Rig {
        fn new() -> Self {
            let shared = Arc::new(Shared::default());
            let (tx, rx) = rtrb::RingBuffer::new(16);
            let mut bus = SendBus::new(48_000.0, shared.clone());
            bus.set(SendSettings {
                backing: true,
                ..Default::default()
            });
            Self {
                bus,
                shared,
                tx,
                rx,
            }
        }

        /// `blocks` blocks of 480 frames with a song at `level`; the return.
        fn run(&mut self, blocks: usize, level: f32) -> Vec<f32> {
            let mut out = Vec::new();
            for _ in 0..blocks {
                for side in 0..2 {
                    for (i, v) in self.bus.song(side)[..480].iter_mut().enumerate() {
                        *v = level * if i % 2 == 0 { 1.0 } else { -1.0 };
                    }
                }
                self.bus.run(480, false, &mut self.tx);
                if self.bus.active() {
                    out.extend_from_slice(&self.bus.back(0)[..480]);
                }
            }
            out
        }

        fn link(&self) -> u32 {
            self.shared.send_link.load(Ordering::Relaxed)
        }
    }

    fn peak(x: &[f32]) -> f32 {
        x.iter().fold(0.0, |m, v| m.max(v.abs()))
    }

    #[test]
    fn a_connected_bridge_is_heard_and_one_that_passes_through_is_not() {
        let mut rig = Rig::new();
        assert!(rig.bus.set_bridge(echo(1, 512, 1.3)).is_none());
        // Nothing sounds: not known yet.
        rig.run(20, 0.0);
        assert_eq!(rig.link(), LINK_CHECKING);
        let back = rig.run(20, 0.5);
        assert_eq!(rig.link(), LINK_RUNNING);
        assert!((peak(&back[4_800..]) - 0.65).abs() < 1e-3);
        // Silence decides nothing.
        rig.run(20, 0.0);
        assert_eq!(rig.link(), LINK_RUNNING);

        // It passes through: not one frame of it is heard.
        let mut rig = Rig::new();
        rig.bus.set_bridge(echo(2, 0, 1.0));
        let back = rig.run(20, 0.5);
        assert_eq!(peak(&back), 0.0);
        assert_eq!(rig.link(), LINK_CHECKING, "0.2 s: not said yet");
        // A pause does not start the count again.
        rig.run(5, 0.0);
        rig.run(31, 0.5);
        assert_eq!(rig.link(), LINK_THROUGH);
        // A faint sound is no evidence.
        let mut rig = Rig::new();
        rig.bus.set_bridge(echo(3, 512, 1.0));
        rig.run(20, 5e-6);
        assert_eq!(rig.link(), LINK_CHECKING);
    }

    #[test]
    fn a_bridge_that_loses_syncroom_falls_silent_and_comes_back() {
        /// Connected while the flag is on.
        struct Flip(Arc<std::sync::atomic::AtomicBool>, Echo);
        impl Effect for Flip {
            fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], playing: bool) {
                if self.0.load(Ordering::Relaxed) {
                    self.1.process(input, output, playing);
                } else {
                    let [l, r] = output;
                    l.copy_from_slice(input[0]);
                    r.copy_from_slice(input[1]);
                }
            }
        }
        let on = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let mut rig = Rig::new();
        let inner = Echo {
            line: vec![[0.0; 2]; 512].into(),
            gain: 0.8,
        };
        rig.bus.set_bridge(Some(Bridge {
            serial: 1,
            effect: Box::new(Flip(on.clone(), inner)),
        }));
        assert!(peak(&rig.run(20, 0.5)) > 0.39);
        on.store(false, Ordering::Relaxed);
        assert_eq!(peak(&rig.run(60, 0.5)), 0.0, "cut in its first block");
        assert_eq!(rig.link(), LINK_THROUGH);
        on.store(true, Ordering::Relaxed);
        assert!(peak(&rig.run(20, 0.5)) > 0.39);
        assert_eq!(rig.link(), LINK_RUNNING);
    }

    #[test]
    fn one_block_that_passes_through_is_followed_by_a_ramp_not_a_step() {
        /// Gives back its input in block `.0`, else a steady level.
        struct Once(usize);
        impl Effect for Once {
            fn process(&mut self, input: [&[f32]; 2], output: [&mut [f32]; 2], _: bool) {
                for (i, o) in input.into_iter().zip(output) {
                    if self.0 == 0 {
                        o.copy_from_slice(i);
                    } else {
                        o.fill(0.4);
                    }
                }
                self.0 = self.0.wrapping_sub(1);
            }
        }
        let mut rig = Rig::new();
        rig.bus.set_bridge(Some(Bridge {
            serial: 1,
            effect: Box::new(Once(20)),
        }));
        assert!(peak(&rig.run(20, 0.5)) > 0.39);
        assert_eq!(peak(&rig.run(1, 0.5)), 0.0);
        let back = rig.run(4, 0.5);
        assert!(back[0] < 0.01, "{}", back[0]);
        assert!(back.windows(2).all(|w| (w[1] - w[0]).abs() < 0.01));
        assert!(peak(&back) > 0.39);
    }

    #[test]
    fn the_live_input_goes_to_its_side_and_the_song_only_when_asked() {
        let mut rig = Rig::new();
        rig.bus.set(SendSettings {
            inputs: [[0.5, 0.0], [0.0, 1.0]],
            backing: false,
        });
        let (mut sink, reader) = live_ring(48_000, 48_000, [Some(0), Some(1)]);
        assert!(rig.bus.set_live(Some(Box::new(reader))).is_none());
        rig.bus.set_bridge(echo(1, 512, 2.0));
        for _ in 0..20 {
            for _ in 0..480 {
                sink.push([0.2, 0.3]);
            }
            rig.run(1, 0.9);
        }
        // Not the song (0.9, sent on neither side).
        assert!((rig.bus.back(0)[479] - 0.2).abs() < 1e-3);
        assert!((rig.bus.back(1)[479] - 0.6).abs() < 1e-3);
        assert!((rig.shared.take_send_peak() - 0.3).abs() < 1e-3);
        // Another reader: the first goes back to be freed.
        assert!(matches!(rig.bus.set_live(None), Some(Trash::Live(_))));
    }

    #[test]
    fn a_bridge_fades_out_before_it_goes_and_nan_stops_it() {
        let mut rig = Rig::new();
        rig.bus.set_bridge(echo(1, 512, 1.5));
        rig.run(20, 0.5);
        assert!(rig.bus.set_bridge(None).is_none());
        let last = rig.run(1, 0.5);
        assert!(peak(&last) > 0.3 && last[479].abs() < last[0].abs());
        rig.run(1, 0.5);
        assert!(!rig.bus.active());
        assert!(matches!(rig.rx.pop(), Ok(Trash::Effect(_))));

        rig.bus.set_bridge(echo(7, 0, f32::NAN));
        assert_eq!(peak(&rig.run(5, 0.5)), 0.0);
        assert!(matches!(rig.rx.pop(), Ok(Trash::Stopped(7))));
        assert!(rig.rx.pop().is_err(), "said once");
        // A stopped one goes too.
        rig.bus.set_bridge(None);
        rig.run(3, 0.0);
        assert!(!rig.bus.active());
    }

    #[test]
    fn the_desk_closes_the_old_bridge_before_it_loads_the_next() {
        let want = |path: &str| {
            Some(BridgeWant {
                path: path.into(),
                plugin: None,
                crumb: 9,
            })
        };
        let mut d = SendDesk::default();
        assert!(!d.waits() && d.state(0).is_none());
        d.set(want("a"), Vec::new(), false);
        assert!(d.waits());
        assert_eq!(d.state(0), Some("loading"));
        let job = d.job(Some(48_000), 1);
        assert_eq!(job.old, None);
        let load = job.load.unwrap();
        assert!(load.warm_up && load.crumb == 9 && load.serial == 1);
        d.running = Some(1);
        assert_eq!(d.state(LINK_THROUGH), Some("through"));
        // Only the inputs change: the bridge stays.
        d.set(want("a"), Vec::new(), true);
        assert!(!d.waits());
        // Another one, or another output: first the old one.
        d.set(want("b"), Vec::new(), true);
        assert_eq!(d.job(Some(48_000), 2).old, Some(1));
        d.closed();
        d.running = Some(2);
        d.output_changed();
        // Not closed yet when the job is asked for again: still named.
        assert_eq!(d.job(None, 3).old, Some(2));
        assert_eq!(d.state(0), Some("loading"), "no output yet");
        d.output_changed();
        assert_eq!(d.job(Some(96_000), 3).load, None);
        assert_eq!(d.state(0), Some("failed"));
        d.set(None, Vec::new(), false);
        assert!(d.waits() && d.state(0).is_none());
    }
}
