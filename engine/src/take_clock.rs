//! Where in the song a moment of a recording was (D11, #340,
//! docs/midi-design.md §1). The app keeps what was played with the time it
//! came; when the recording stops, the times become ticks here.
//!
//! While it is armed the audio thread stamps the start of each buffer: when
//! it was, and which frame was heard then, counted from the first beat (less
//! than 0 in the count-in, the song's latency taken off). One stamp comes a
//! little early or late, as the system calls; the median of those within a
//! second does not, and it follows the sound card's clock, which drifts from
//! the PC's by tens of milliseconds an hour.

use crate::mix::TICKS_PER_QUARTER;

/// Stamps this near count for a moment.
const NEAR_NS: u64 = 1_000_000_000;

/// The start of a buffer while recording.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    /// On [`Shared::epoch`](crate::mix::Shared::epoch)'s clock.
    pub ns: u64,
    /// The frame heard then, from the take's first beat.
    pub frame: i64,
}

#[derive(Debug, Default, Clone, PartialEq)]
pub struct TakeClock {
    pub rate: f64,
    /// The tempo, which holds while recording.
    pub bpm: f64,
    /// In the order of their times.
    pub stamps: Vec<Stamp>,
}

impl TakeClock {
    /// How many ticks after the take's first beat (before: less than 0)
    /// what was heard at each of `times`; None without stamps.
    pub fn ticks(&self, times: &[u64]) -> Option<Vec<i64>> {
        let first = *self.stamps.first()?;
        let per_ns = self.rate / 1e9;
        // The frame heard at `first.ns`, as each stamp has it.
        let says = |s: &Stamp| s.frame as f64 - (s.ns as f64 - first.ns as f64) * per_ns;
        let ticks_a_frame = self.bpm * f64::from(TICKS_PER_QUARTER) / (60.0 * self.rate);
        let mut last = None;
        let ticks = times.iter().map(|&ns| {
            let from = self
                .stamps
                .partition_point(|s| s.ns < ns.saturating_sub(NEAR_NS));
            let to = self
                .stamps
                .partition_point(|s| s.ns <= ns.saturating_add(NEAR_NS));
            // Outside of what was stamped: the nearest second.
            let near = match (from, to) {
                (from, to) if from < to => (from, to),
                (0, _) => {
                    let until = first.ns.saturating_add(NEAR_NS);
                    (0, self.stamps.partition_point(|s| s.ns <= until))
                }
                (end, _) => {
                    let since = self.stamps[end - 1].ns.saturating_sub(NEAR_NS);
                    (self.stamps.partition_point(|s| s.ns < since), end)
                }
            };
            // Messages come close together: mostly the same stamps again.
            let base = match last {
                Some((of, base)) if of == near => base,
                _ => {
                    let mut all: Vec<f64> = self.stamps[near.0..near.1].iter().map(says).collect();
                    let mid = all.len() / 2;
                    let (_, median, _) = all.select_nth_unstable_by(mid, f64::total_cmp);
                    *median
                }
            };
            last = Some((near, base));
            let frame = base + (ns as f64 - first.ns as f64) * per_ns;
            (frame * ticks_a_frame).round() as i64
        });
        Some(ticks.collect())
    }

    /// Frames stamped since the first beat.
    pub fn frames(&self) -> i64 {
        self.stamps.last().map_or(0, |s| s.frame)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Buffers of 10 ms at 48 kHz from 2 s before the first beat, which is
    /// at 5 s; every `late`-th one is called 4 ms late, and the sound card
    /// runs `drift` faster than the PC.
    fn clock(seconds: usize, late: usize, drift: f64) -> TakeClock {
        let stamps = (0..seconds * 100).map(|i| {
            let ns = 3_000_000_000.0 + i as f64 * 1e7 / (1.0 + drift);
            let late = if i % late == 0 { 4_000_000 } else { 0 };
            Stamp {
                ns: ns as u64 + late,
                frame: i as i64 * 480 - 96_000,
            }
        });
        TakeClock {
            rate: 48_000.0,
            bpm: 120.0,
            stamps: stamps.collect(),
        }
    }

    #[test]
    fn times_become_ticks_from_the_first_beat() {
        let c = clock(10, 3, 0.0);
        // 120 bpm: 1 920 ticks a second.
        let times = [5_000_000_000, 5_500_000_000, 4_000_000_000, 5_001_000_000];
        assert_eq!(c.ticks(&times).unwrap(), [0, 960, -1_920, 2]);
        // Before the first stamp and after the last one.
        let times = [1_000_000_000, 15_000_000_000];
        assert_eq!(c.ticks(&times).unwrap(), [-7_680, 19_200]);
        assert_eq!(TakeClock::default().ticks(&[0]), None);
        assert_eq!(c.frames(), 999 * 480 - 96_000);
    }

    #[test]
    fn a_long_take_follows_the_sound_card() {
        // 0.01 % apart: 60 ms after ten minutes.
        let c = clock(602, 1_000, 1e-4);
        let beat = 600.0 / (1.0 + 1e-4) + 3.0 + 2.0 / (1.0 + 1e-4);
        let ticks = c.ticks(&[(beat * 1e9) as u64]).unwrap();
        assert!((ticks[0] - 600 * 1_920).abs() <= 1, "{ticks:?}");
    }
}
