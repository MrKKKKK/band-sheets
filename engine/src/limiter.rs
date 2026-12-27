//! The send bus's limiter (D8-2, docs/syncroom-design.md §4), platform-free
//! and allocation-free once made: nothing louder than [`CEILING_DB`] reaches
//! the others in the room. It looks [`LOOKAHEAD_SECONDS`] ahead (what is
//! sent waits that long), so the gain is already down when a peak comes, and
//! comes back up within about [`RELEASE_SECONDS`]. Both sides get one gain.

use std::collections::VecDeque;

pub const CEILING_DB: f64 = -1.0;
pub const LOOKAHEAD_SECONDS: f64 = 0.0015;
pub const RELEASE_SECONDS: f64 = 0.1;

pub struct Limiter {
    ceiling: f32,
    /// The part of the way back up taken each frame.
    release: f32,
    /// What waits, a ring of the look-ahead's frames; `at` = the oldest.
    line: Vec<[f32; 2]>,
    /// The gain wanted at each of those frames, and their sum: its mean is
    /// the gain, so it moves smoothly and arrives in time.
    gains: Vec<f32>,
    sum: f64,
    at: usize,
    /// The lowest gain a frame of the look-ahead needs: (frame, gain), rising.
    lowest: VecDeque<(u64, f32)>,
    frame: u64,
    envelope: f32,
}

impl Limiter {
    pub fn new(sample_rate: f64) -> Self {
        let ahead = ((LOOKAHEAD_SECONDS * sample_rate).round() as usize).max(1);
        Self {
            ceiling: 10f64.powf(CEILING_DB / 20.0) as f32,
            release: (1.0 - (-1.0 / (RELEASE_SECONDS * sample_rate)).exp()) as f32,
            line: vec![[0.0; 2]; ahead],
            gains: vec![1.0; ahead],
            sum: ahead as f64,
            at: 0,
            lowest: VecDeque::with_capacity(ahead + 2),
            frame: 0,
            envelope: 1.0,
        }
    }

    /// Forgets what waits.
    pub fn reset(&mut self) {
        self.line.fill([0.0; 2]);
        self.gains.fill(1.0);
        self.sum = self.gains.len() as f64;
        self.lowest.clear();
        self.envelope = 1.0;
    }

    /// How many frames what goes in waits.
    pub fn delay(&self) -> usize {
        self.line.len()
    }

    /// One frame in, the one from [`delay`](Self::delay) frames ago out,
    /// and the gain it got.
    pub fn frame(&mut self, input: [f32; 2]) -> ([f32; 2], f32) {
        // A broken sound is silence, not a gain that never comes back.
        let input = input.map(|v| if v.is_finite() { v } else { 0.0 });
        let peak = input[0].abs().max(input[1].abs());
        let need = if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        };
        while self.lowest.back().is_some_and(|&(_, g)| g >= need) {
            self.lowest.pop_back();
        }
        self.lowest.push_back((self.frame, need));
        let ahead = self.line.len();
        while self
            .lowest
            .front()
            .is_some_and(|&(f, _)| f + (ahead as u64) < self.frame)
        {
            self.lowest.pop_front();
        }
        self.frame += 1;
        let lowest = self.lowest.front().map_or(1.0, |&(_, g)| g);
        let up = self.envelope + (1.0 - self.envelope) * self.release;
        // The steps of the last of the way (0.01 dB) get too small for an
        // f32 to move at all.
        let up = if up > 0.999 { 1.0 } else { up };
        self.envelope = up.min(lowest);

        self.sum += f64::from(self.envelope) - f64::from(self.gains[self.at]);
        self.gains[self.at] = self.envelope;
        let gain = ((self.sum / ahead as f64) as f32).min(1.0);
        let out = std::mem::replace(&mut self.line[self.at], input);
        self.at = (self.at + 1) % ahead;
        (
            // Only rounding is left for the clamp.
            out.map(|v| (v * gain).clamp(-self.ceiling, self.ceiling)),
            gain,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quiet_sound_only_waits() {
        let mut l = Limiter::new(48_000.0);
        let d = l.delay();
        assert_eq!(d, 72);
        let x = |i: usize| (i as f32 * 0.05).sin() * 0.8;
        for i in 0..5_000 {
            let (out, gain) = l.frame([x(i), -x(i)]);
            assert_eq!(gain, 1.0);
            let want = if i < d { 0.0 } else { x(i - d) };
            assert_eq!(out, [want, -want]);
        }
    }

    #[test]
    fn nothing_passes_the_ceiling_and_the_gain_moves_smoothly() {
        let ceiling = 10f32.powf(-1.0 / 20.0);
        let mut l = Limiter::new(48_000.0);
        let (mut last, mut lowest) = (1.0f32, 1.0f32);
        let mut line = VecDeque::from(vec![0.0f32; l.delay()]);
        for i in 0..72_000usize {
            // Quiet, a burst of +12 dBFS, single spikes, then quiet again.
            let x = match i {
                10_000..12_000 => 4.0 * (i as f32 * 0.3).sin(),
                20_000 | 20_050 | 20_055 => -3.0,
                _ => 0.3 * (i as f32 * 0.1).sin(),
            };
            line.push_back(x);
            let waited = line.pop_front().unwrap();
            let ([left, right], gain) = l.frame([x, x * 0.5]);
            // Without the clamp's help.
            assert!((waited * gain).abs() <= ceiling + 1e-4, "frame {i}");
            assert!(left.abs() <= ceiling);
            assert!((right - left * 0.5).abs() < 1e-4, "one gain for both");
            assert!((gain - last).abs() < 0.02, "frame {i}: {last} to {gain}");
            (last, lowest) = (gain, lowest.min(gain));
        }
        assert!((lowest - ceiling / 4.0).abs() < 0.01);
        assert_eq!(last, 1.0, "back up");
    }

    #[test]
    fn a_broken_sample_is_silence() {
        let mut l = Limiter::new(48_000.0);
        l.frame([f32::NAN, f32::INFINITY]);
        for _ in 0..200 {
            let (out, gain) = l.frame([0.5, 0.5]);
            assert!(out[0].is_finite() && out[1].is_finite() && gain == 1.0);
        }
    }
}
