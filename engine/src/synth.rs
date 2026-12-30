//! The engine's own sound source (D5-2, #231): a few small synthesized
//! instruments so a song's parts can be heard from the score without any
//! sample file (docs/ice-decisions.md §6 「D5-2」). Everything here runs on
//! the audio thread: a fixed pool of voices, no allocation, no locks.
//!
//! - `Drums`: General MIDI drum keys (36 kick, 38 snare, 42 / 46 hi-hat,
//!   49 crash, 51 ride, 50 / 48 / 41 toms; any other key a short tick).
//!   One-shots: the note's length is ignored. A closed hi-hat chokes an open
//!   one of the same part.
//! - `Bass`: a filtered saw.
//! - `Chords`: an electric-piano-like sine pair that fades out.
//! - `Lead`: a soft sine for a melody (the vocal line as a guide).
//!
//! Levels leave headroom: a full band on one downbeat stays under 0 dBFS.

use std::f32::consts::TAU;

use crate::mix::{MAX_PROJECTS, SOURCES};

/// Parts per project (fixed slots, like the projects).
pub const MAX_PARTS: usize = 16;
/// Notes sounding at once over every project; the oldest gives way.
pub const VOICES: usize = 128;

/// `hold` of a note that sounds until [`Synth::note_off`] (D11: played now).
pub const HELD: u64 = u64::MAX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Instrument {
    Drums,
    Bass,
    Chords,
    Lead,
}

impl Instrument {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "drums" => Some(Self::Drums),
            "bass" => Some(Self::Bass),
            "chords" => Some(Self::Chords),
            "lead" => Some(Self::Lead),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Drums => "drums",
            Self::Bass => "bass",
            Self::Chords => "chords",
            Self::Lead => "lead",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Drum {
    Kick,
    Snare,
    HatClosed,
    HatOpen,
    Crash,
    Ride,
    Tom(u8),
    Other,
}

impl Drum {
    fn of(key: u8) -> Self {
        match key {
            35 | 36 => Self::Kick,
            37..=40 => Self::Snare,
            42 | 44 => Self::HatClosed,
            46 => Self::HatOpen,
            49 | 52 | 55 | 57 => Self::Crash,
            51 | 53 | 59 => Self::Ride,
            41 | 43 => Self::Tom(0),
            45 | 47 => Self::Tom(1),
            48 | 50 => Self::Tom(2),
            _ => Self::Other,
        }
    }

    /// Seconds for the level to fall to 1/e.
    fn decay(self) -> f32 {
        match self {
            Self::Kick => 0.22,
            Self::Snare => 0.1,
            Self::HatClosed => 0.03,
            Self::HatOpen => 0.25,
            Self::Crash => 1.0,
            Self::Ride => 0.5,
            Self::Tom(_) => 0.25,
            Self::Other => 0.04,
        }
    }

    fn level(self) -> f32 {
        match self {
            Self::Kick => 0.3,
            Self::Snare => 0.22,
            Self::HatClosed | Self::HatOpen => 0.1,
            Self::Crash => 0.12,
            Self::Ride => 0.08,
            Self::Tom(_) => 0.22,
            Self::Other => 0.1,
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum Kind {
    Drum(Drum),
    Bass,
    Chords,
    Lead,
}

#[derive(Debug, Clone, Copy)]
struct Voice {
    on: bool,
    project: u8,
    part: u8,
    key: u8,
    kind: Kind,
    /// Seconds since the note started.
    t: f32,
    /// Frames until the note is let go (pitched notes).
    hold: u64,
    releasing: bool,
    level: f32,
    /// The decay envelope (multiplied by `decay` every frame).
    env: f32,
    decay: f32,
    /// The release envelope.
    rel: f32,
    rel_step: f32,
    freq: f32,
    phase: f32,
    phase2: f32,
    noise: u32,
    /// Filter state (one-pole lowpass / the previous noise sample).
    z: f32,
    started: u64,
}

impl Voice {
    const OFF: Self = Self {
        on: false,
        project: 0,
        part: 0,
        key: 0,
        kind: Kind::Lead,
        t: 0.0,
        hold: 0,
        releasing: false,
        level: 0.0,
        env: 0.0,
        decay: 1.0,
        rel: 1.0,
        rel_step: 0.0,
        freq: 0.0,
        phase: 0.0,
        phase2: 0.0,
        noise: 1,
        z: 0.0,
        started: 0,
    };

    fn white(&mut self) -> f32 {
        // xorshift32
        let mut x = self.noise;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.noise = x;
        (x as f32 / u32::MAX as f32) * 2.0 - 1.0
    }

    /// Noise with its lows taken out (a first difference).
    fn bright(&mut self) -> f32 {
        let n = self.white();
        let v = n - self.z;
        self.z = n;
        0.5 * v
    }

    fn sample(&mut self, dt: f32) -> f32 {
        let t = self.t;
        let v = match self.kind {
            Kind::Drum(drum) => {
                let tone = |s: &mut Self, f: f32| {
                    s.phase = (s.phase + f * dt).fract();
                    (TAU * s.phase).sin()
                };
                match drum {
                    Drum::Kick => {
                        let f = 48.0 + 110.0 * (-t / 0.035).exp();
                        tone(self, f) + if t < 0.003 { 0.3 * self.white() } else { 0.0 }
                    }
                    Drum::Snare => {
                        let body = tone(self, 185.0) * (-t / 0.05).exp();
                        0.6 * body + 0.8 * self.bright()
                    }
                    Drum::HatClosed | Drum::HatOpen | Drum::Crash => self.bright(),
                    Drum::Ride => 0.7 * self.bright() + 0.15 * tone(self, 3200.0),
                    Drum::Tom(n) => {
                        let base = [95.0, 135.0, 175.0][usize::from(n.min(2))];
                        tone(self, base * (1.0 + 0.4 * (-t / 0.04).exp()))
                    }
                    Drum::Other => self.bright(),
                }
            }
            Kind::Bass => {
                self.phase = (self.phase + self.freq * dt).fract();
                let saw = 2.0 * self.phase - 1.0;
                // One-pole lowpass a few harmonics up, closing as it decays.
                let cutoff = self.freq * (2.0 + 6.0 * self.env);
                let a = 1.0 - (-TAU * cutoff * dt).exp();
                self.z += a * (saw - self.z);
                self.z
            }
            Kind::Chords => {
                self.phase = (self.phase + self.freq * dt).fract();
                self.phase2 = (self.phase2 + 2.0 * self.freq * dt).fract();
                (TAU * self.phase).sin() + 0.25 * (TAU * self.phase2).sin() * (-t / 0.3).exp()
            }
            Kind::Lead => {
                self.phase = (self.phase + self.freq * dt).fract();
                let attack = (t / 0.01).min(1.0);
                attack * (TAU * self.phase).sin()
            }
        };
        let out = v * self.level * self.env * self.rel;
        self.env *= self.decay;
        if self.hold == HELD {
            // Until it is let go of.
        } else if self.hold > 0 {
            self.hold -= 1;
        } else if !self.releasing && !matches!(self.kind, Kind::Drum(_)) {
            self.releasing = true;
        }
        if self.releasing {
            self.rel -= self.rel_step;
        }
        self.t += dt;
        if self.rel <= 0.0 || self.env < 1e-4 {
            self.on = false;
        }
        out
    }
}

/// The voices of every project's parts.
pub struct Synth {
    voices: [Voice; VOICES],
    sample_rate: f32,
    count: u64,
}

fn coef(seconds: f32, sample_rate: f32) -> f32 {
    (-1.0 / (seconds * sample_rate)).exp()
}

pub fn key_hz(key: u8) -> f32 {
    440.0 * 2f32.powf((f32::from(key) - 69.0) / 12.0)
}

impl Synth {
    pub fn new(sample_rate: f64) -> Self {
        Self {
            voices: [Voice::OFF; VOICES],
            sample_rate: sample_rate as f32,
            count: 0,
        }
    }

    /// Starts a note: `hold` frames before it is let go (pitched notes),
    /// `velocity` 1 … 127.
    pub fn note_on(
        &mut self,
        project: usize,
        part: usize,
        instrument: Instrument,
        key: u8,
        velocity: u8,
        hold: u64,
    ) {
        let sr = self.sample_rate;
        let kind = match instrument {
            Instrument::Drums => Kind::Drum(Drum::of(key)),
            Instrument::Bass => Kind::Bass,
            Instrument::Chords => Kind::Chords,
            Instrument::Lead => Kind::Lead,
        };
        if let Kind::Drum(Drum::HatClosed) = kind {
            for v in self.voices.iter_mut().filter(|v| {
                v.on && usize::from(v.project) == project
                    && usize::from(v.part) == part
                    && matches!(v.kind, Kind::Drum(Drum::HatOpen))
            }) {
                v.releasing = true;
                v.rel_step = 1.0 / (0.01 * sr);
            }
        }
        let vel = (f32::from(velocity.clamp(1, 127)) / 127.0).powf(1.5);
        let (level, decay, release) = match kind {
            Kind::Drum(d) => (d.level(), d.decay(), 0.05),
            Kind::Bass => (0.2, 1.2, 0.04),
            Kind::Chords => (0.05, 1.6, 0.15),
            Kind::Lead => (0.09, 6.0, 0.06),
        };
        // A free voice, else the oldest.
        let slot = self.voices.iter().position(|v| !v.on).unwrap_or_else(|| {
            self.voices
                .iter()
                .enumerate()
                .min_by_key(|(_, v)| v.started)
                .map_or(0, |(i, _)| i)
        });
        self.count += 1;
        self.voices[slot] = Voice {
            on: true,
            project: project as u8,
            part: part as u8,
            key,
            kind,
            hold,
            level: level * vel,
            env: 1.0,
            decay: coef(decay, sr),
            rel_step: 1.0 / (release * sr),
            freq: key_hz(key),
            // Never 0: xorshift would stay at 0 for good.
            noise: (0x9E37_79B9 ^ (self.count as u32).wrapping_mul(2_654_435_761)) | 1,
            started: self.count,
            ..Voice::OFF
        };
    }

    /// Lets a [`HELD`] note go.
    pub fn note_off(&mut self, project: usize, part: usize, key: u8) {
        for v in self.voices.iter_mut().filter(|v| {
            v.hold == HELD
                && usize::from(v.project) == project
                && usize::from(v.part) == part
                && v.key == key
        }) {
            v.hold = 0;
        }
    }

    /// Lets every pitched note go (stop, seek, loop); drums ring out, and
    /// what is played now is let go of by who plays it.
    pub fn release_all(&mut self) {
        for v in self.voices.iter_mut().filter(|v| v.on && v.hold != HELD) {
            v.hold = 0;
        }
    }

    /// Lets one project's pitched notes go (its deck moved, #240).
    pub fn release_project(&mut self, project: usize) {
        for v in self
            .voices
            .iter_mut()
            .filter(|v| v.on && v.hold != HELD && usize::from(v.project) == project)
        {
            v.hold = 0;
        }
    }

    /// Silences a part's notes at once (it was replaced or removed).
    pub fn cut(&mut self, project: usize, part: usize) {
        for v in self
            .voices
            .iter_mut()
            .filter(|v| usize::from(v.project) == project && usize::from(v.part) == part)
        {
            v.on = false;
        }
    }

    /// Silences a project's notes.
    pub fn cut_project(&mut self, project: usize) {
        for v in self
            .voices
            .iter_mut()
            .filter(|v| usize::from(v.project) == project)
        {
            v.on = false;
        }
    }

    /// One frame of every voice, added per project and source (its parts,
    /// then its MIDI tracks: a `part` here is either).
    pub fn render(&mut self, out: &mut [[f32; SOURCES]; MAX_PROJECTS]) {
        let dt = 1.0 / self.sample_rate;
        for v in self.voices.iter_mut().filter(|v| v.on) {
            let s = v.sample(dt);
            out[usize::from(v.project)][usize::from(v.part)] += s;
        }
    }

    pub fn sounding(&self) -> usize {
        self.voices.iter().filter(|v| v.on).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(synth: &mut Synth, frames: usize) -> Vec<f32> {
        let mut peak = Vec::with_capacity(frames);
        for _ in 0..frames {
            let mut out = [[0.0; SOURCES]; MAX_PROJECTS];
            synth.render(&mut out);
            peak.push(out[0][0]);
        }
        peak
    }

    fn loudest(s: &[f32]) -> f32 {
        s.iter().fold(0.0f32, |m, v| m.max(v.abs()))
    }

    #[test]
    fn every_instrument_sounds_and_ends() {
        for (instrument, key) in [
            (Instrument::Drums, 36),
            (Instrument::Drums, 38),
            (Instrument::Drums, 42),
            (Instrument::Drums, 49),
            (Instrument::Drums, 50),
            (Instrument::Bass, 40),
            (Instrument::Chords, 64),
            (Instrument::Lead, 72),
        ] {
            let mut s = Synth::new(48_000.0);
            s.note_on(0, 0, instrument, key, 100, 4_800);
            // The crash, the longest, is gone in about 9 s.
            let out = run(&mut s, 48_000 * 10);
            assert!(loudest(&out[..4_800]) > 0.02, "{instrument:?} {key}");
            assert!(loudest(&out) < 1.0, "{instrument:?} {key} stays in range");
            assert_eq!(s.sounding(), 0, "{instrument:?} {key} ends");
        }
    }

    #[test]
    fn a_pitched_note_stops_after_its_length() {
        let mut s = Synth::new(48_000.0);
        s.note_on(0, 0, Instrument::Lead, 69, 127, 4_800);
        let out = run(&mut s, 12_000);
        assert!(loudest(&out[2_000..4_800]) > 0.05);
        assert!(loudest(&out[9_000..]) < 1e-6, "released after 0.1 s");
    }

    #[test]
    fn a_note_played_now_sounds_until_it_is_let_go_of() {
        let mut s = Synth::new(48_000.0);
        s.note_on(0, 20, Instrument::Lead, 69, 127, HELD);
        s.note_on(0, 20, Instrument::Lead, 72, 127, HELD);
        // The transport stops, another key goes up.
        s.release_all();
        s.release_project(0);
        s.note_off(0, 20, 60);
        s.note_off(0, 19, 69);
        run(&mut s, 48_000);
        assert_eq!(s.sounding(), 2);
        s.note_off(0, 20, 69);
        run(&mut s, 9_600);
        assert_eq!(s.sounding(), 1, "the other key is still down");
    }

    #[test]
    fn a_closed_hat_chokes_the_open_one() {
        let mut s = Synth::new(48_000.0);
        s.note_on(0, 0, Instrument::Drums, 46, 100, 0);
        run(&mut s, 480);
        s.note_on(0, 0, Instrument::Drums, 42, 100, 0);
        run(&mut s, 2_400);
        assert_eq!(s.sounding(), 1, "only the closed hat after 50 ms");
    }

    #[test]
    fn the_oldest_voice_gives_way() {
        let mut s = Synth::new(48_000.0);
        for i in 0..VOICES + 4 {
            s.note_on(0, 0, Instrument::Chords, 40 + (i % 40) as u8, 100, 48_000);
        }
        assert_eq!(s.sounding(), VOICES);
        s.cut(0, 0);
        assert_eq!(s.sounding(), 0);
    }

    #[test]
    fn velocity_sets_the_level() {
        let peak = |vel| {
            let mut s = Synth::new(48_000.0);
            s.note_on(0, 0, Instrument::Lead, 69, vel, 4_800);
            loudest(&run(&mut s, 4_800))
        };
        assert!(peak(40) < peak(120) * 0.5);
    }
}
