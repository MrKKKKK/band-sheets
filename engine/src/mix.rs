//! What runs on the audio thread: the transport, one bus per project summed
//! into the master bus, and the meters. Commands come in through a
//! lock-free ring buffer and the shared state goes out through atomics, so
//! the audio callback never locks or allocates.
//!
//! Sources are only what the spike needs to be heard: a click on every beat
//! (accented on the bar's first) and a test tone, both per project and only
//! while the transport plays. D5 replaces them with the parts of the song.

use std::f64::consts::TAU;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

/// Projects mixed at once (parent projects and SYNCROOM, D8, sum several
/// into one bus). Slots are fixed so the audio thread never allocates.
pub const MAX_PROJECTS: usize = 8;

/// The test tone of each project slot: different notes so two projects can
/// be told apart by ear (A4, C#5, E5, A5, …).
const TONES: [f64; MAX_PROJECTS] = [440.0, 554.37, 659.26, 880.0, 493.88, 587.33, 739.99, 987.77];
const TONE_LEVEL: f32 = 0.125; // −18 dBFS
const CLICK_LEVEL: f32 = 0.5;
const CLICK_SECONDS: f64 = 0.03;

/// A change for the audio thread.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Command {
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
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BusSettings {
    pub gain: f32,
    pub mute: bool,
    pub click: bool,
    pub tone: bool,
}

impl Default for BusSettings {
    fn default() -> Self {
        Self {
            gain: 1.0,
            mute: false,
            click: true,
            tone: false,
        }
    }
}

/// What the audio thread tells the rest: written there, read anywhere.
#[derive(Debug, Default)]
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
}

impl Shared {
    fn hold(&self, index: usize, value: f32) {
        let cell = &self.peaks[index];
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
    commands: rtrb::Consumer<Command>,
    shared: Arc<Shared>,
}

impl Renderer {
    pub fn new(
        sample_rate: u32,
        channels: u16,
        commands: rtrb::Consumer<Command>,
        shared: Arc<Shared>,
    ) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            channels: usize::from(channels.max(1)),
            playing: false,
            frame: 0,
            bpm: 120.0,
            beats_per_bar: 4,
            master_gain: 1.0,
            buses: [Bus::default(); MAX_PROJECTS],
            commands,
            shared,
        }
    }

    fn apply(&mut self, command: Command) {
        match command {
            Command::Play => self.playing = true,
            Command::Stop => self.playing = false,
            Command::Seek(frame) => self.frame = frame,
            Command::Tempo { bpm, beats_per_bar } => {
                self.bpm = bpm;
                self.beats_per_bar = beats_per_bar.max(1);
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
                }
            }
            Command::MasterGain(gain) => self.master_gain = gain,
        }
    }

    /// The click at `frame`: a short decaying sine on every beat.
    fn click(&self, frame: u64) -> f32 {
        let beat_frames = self.sample_rate * 60.0 / self.bpm;
        let beat = (frame as f64 / beat_frames).floor();
        let t = (frame as f64 - beat * beat_frames) / self.sample_rate;
        if t >= CLICK_SECONDS {
            return 0.0;
        }
        let first = (beat as u64).is_multiple_of(u64::from(self.beats_per_bar));
        let freq = if first { 1500.0 } else { 1000.0 };
        let env = (-t / 0.008).exp();
        (CLICK_LEVEL as f64 * env * (TAU * freq * t).sin()) as f32
    }

    fn tone(&self, slot: usize, frame: u64) -> f32 {
        let t = frame as f64 / self.sample_rate;
        TONE_LEVEL * (TAU * TONES[slot] * t).sin() as f32
    }

    /// Fills `out` (interleaved, `channels` per frame).
    pub fn render(&mut self, out: &mut [f32]) {
        while let Ok(command) = self.commands.pop() {
            self.apply(command);
        }
        let frames = out.len() / self.channels;
        let mut peaks = [[0.0f32; 2]; MAX_PROJECTS + 1];
        for chunk in out.chunks_exact_mut(self.channels) {
            let mut mix = [0.0f32; 2];
            if self.playing {
                let click = self.click(self.frame);
                for (slot, bus) in self.buses.iter().enumerate() {
                    if !bus.on {
                        continue;
                    }
                    let s = &bus.settings;
                    let mut v = 0.0;
                    if s.click {
                        v += click;
                    }
                    if s.tone {
                        v += self.tone(slot, self.frame);
                    }
                    let v = if s.mute { 0.0 } else { v * s.gain };
                    let p = &mut peaks[slot + 1];
                    p[0] = p[0].max(v.abs());
                    p[1] = p[1].max(v.abs());
                    mix[0] += v;
                    mix[1] += v;
                }
                self.frame += 1;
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

    fn renderer(channels: u16) -> (Renderer, rtrb::Producer<Command>, Arc<Shared>) {
        let (tx, rx) = rtrb::RingBuffer::new(64);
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
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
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
        tx.push(Command::Project {
            slot: 0,
            bus: BusSettings::default(),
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
            click: false,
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
}
