//! Loudness and true peak (ITU-R BS.1770-4, EBU R 128), platform-free and
//! allocation-free once made (D7-4, docs/mix-design.md §1): the master's
//! meters on the audio thread.
//!
//! - [`KWeighting`]: the two biquads (high shelf, then high pass) for any
//!   sample rate.
//! - [`ShortTerm`]: the mean square of the K-weighted stereo over the last
//!   3 s, updated every 100 ms, as LUFS (−0.691 + 10 log10 of the sum of
//!   both channels' mean squares).
//! - [`TruePeak`]: the highest absolute value of the signal oversampled
//!   four times (a 48-tap polyphase interpolator).

use std::f64::consts::PI;

/// A short-term window: 30 blocks of 100 ms.
pub const SHORT_TERM_BLOCKS: usize = 30;
/// Below this a loudness counts as silence (BS.1770's absolute gate): the
/// filters' tail after a stop reads −240 LUFS and lower for a while.
pub const SILENCE_LUFS: f64 = -70.0;
/// A filter value this small becomes 0, so a decaying tail never runs on
/// subnormal numbers on the audio thread.
const FLUSH: f64 = 1e-20;

/// LUFS from the sum of the channels' mean squares (−∞ for silence).
pub fn lufs(power: f64) -> f64 {
    if power > 0.0 {
        -0.691 + 10.0 * power.log10()
    } else {
        f64::NEG_INFINITY
    }
}

/// dB of a linear peak (−∞ for 0).
pub fn db(peak: f64) -> f64 {
    if peak > 0.0 {
        20.0 * peak.log10()
    } else {
        f64::NEG_INFINITY
    }
}

/// One biquad, direct form I.
#[derive(Debug, Clone, Copy, Default)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
    x: [f64; 2],
    y: [f64; 2],
}

impl Biquad {
    fn run(&mut self, x: f64) -> f64 {
        let mut y = self.b[0] * x + self.b[1] * self.x[0] + self.b[2] * self.x[1]
            - self.a[0] * self.y[0]
            - self.a[1] * self.y[1];
        if y.abs() < FLUSH {
            y = 0.0;
        }
        self.x = [x, self.x[0]];
        self.y = [y, self.y[0]];
        y
    }

    fn is_quiet(&self) -> bool {
        self.x == [0.0; 2] && self.y == [0.0; 2]
    }
}

/// The K-weighting of one channel: BS.1770's pre-filter (a high shelf of
/// about +4 dB) then its RLB high pass, made for `rate` the way
/// libebur128 does (the standard's 48 kHz coefficients come out).
#[derive(Debug, Clone, Copy)]
pub struct KWeighting {
    shelf: Biquad,
    high_pass: Biquad,
}

impl KWeighting {
    pub fn new(rate: f64) -> Self {
        let f0 = 1_681.974_450_955_533;
        let g = 3.999_843_853_973_347;
        let q = 0.707_175_236_955_419_6;
        let k = (PI * f0 / rate).tan();
        let vh = 10f64.powf(g / 20.0);
        let vb = vh.powf(0.499_666_774_154_541_6);
        let a0 = 1.0 + k / q + k * k;
        let shelf = Biquad {
            b: [
                (vh + vb * k / q + k * k) / a0,
                2.0 * (k * k - vh) / a0,
                (vh - vb * k / q + k * k) / a0,
            ],
            a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
            ..Biquad::default()
        };
        let f0 = 38.135_470_876_024_44;
        let q = 0.500_327_037_323_877_3;
        let k = (PI * f0 / rate).tan();
        let a0 = 1.0 + k / q + k * k;
        let high_pass = Biquad {
            b: [1.0, -2.0, 1.0],
            a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
            ..Biquad::default()
        };
        Self { shelf, high_pass }
    }

    pub fn run(&mut self, x: f64) -> f64 {
        self.high_pass.run(self.shelf.run(x))
    }

    /// Nothing rings in it (silence in gives silence out).
    pub fn is_quiet(&self) -> bool {
        self.shelf.is_quiet() && self.high_pass.is_quiet()
    }
}

/// The short-term loudness of a stereo signal: [`ShortTerm::push`] one
/// frame at a time; every 100 ms it gives the loudness of the last 3 s
/// (fewer at the start: what there is, over 3 s).
#[derive(Debug, Clone)]
pub struct ShortTerm {
    weights: [KWeighting; 2],
    /// Frames in a 100 ms block, and those of the block being summed.
    block: usize,
    filled: usize,
    sum: f64,
    /// The last blocks' sums (of both channels' squares), a ring.
    blocks: [f64; SHORT_TERM_BLOCKS],
    next: usize,
}

impl ShortTerm {
    pub fn new(rate: f64) -> Self {
        Self {
            weights: [KWeighting::new(rate); 2],
            block: ((rate / 10.0).round() as usize).max(1),
            filled: 0,
            sum: 0.0,
            blocks: [0.0; SHORT_TERM_BLOCKS],
            next: 0,
        }
    }

    /// Adds a frame; at the end of each 100 ms block, the short-term
    /// loudness in LUFS (−∞ for silence).
    pub fn push(&mut self, left: f32, right: f32) -> Option<f64> {
        let l = self.weights[0].run(f64::from(left));
        let r = self.weights[1].run(f64::from(right));
        self.sum += l * l + r * r;
        self.filled += 1;
        if self.filled < self.block {
            return None;
        }
        self.blocks[self.next] = self.sum;
        self.next = (self.next + 1) % SHORT_TERM_BLOCKS;
        self.sum = 0.0;
        self.filled = 0;
        let total: f64 = self.blocks.iter().sum();
        Some(lufs(total / (SHORT_TERM_BLOCKS * self.block) as f64))
    }
}

/// Taps of the interpolator: 12 per phase.
const TAPS: usize = 48;
const PHASES: usize = 4;
const PER_PHASE: usize = TAPS / PHASES;

/// The true peak of a stereo signal (BS.1770-4 Annex 2): each channel
/// oversampled four times by a windowed-sinc interpolator (Kaiser, β 8),
/// each phase normalized to unity gain.
#[derive(Debug, Clone)]
pub struct TruePeak {
    phases: [[f64; PER_PHASE]; PHASES],
    /// The last `PER_PHASE` samples of each channel, a ring.
    history: [[f64; PER_PHASE]; 2],
    next: usize,
}

impl Default for TruePeak {
    fn default() -> Self {
        Self::new()
    }
}

impl TruePeak {
    pub fn new() -> Self {
        fn bessel_i0(x: f64) -> f64 {
            let mut sum = 1.0;
            let mut term = 1.0;
            for k in 1..30 {
                term *= (x / 2.0) / k as f64;
                sum += term * term;
            }
            sum
        }
        let beta = 8.0;
        let centre = (TAPS - 1) as f64 / 2.0;
        let mut phases = [[0.0; PER_PHASE]; PHASES];
        for n in 0..TAPS {
            let t = (n as f64 - centre) / PHASES as f64;
            let sinc = if t == 0.0 {
                1.0
            } else {
                (PI * t).sin() / (PI * t)
            };
            let w = (n as f64 - centre) / centre;
            let window = bessel_i0(beta * (1.0 - w * w).max(0.0).sqrt()) / bessel_i0(beta);
            phases[n % PHASES][n / PHASES] = sinc * window;
        }
        for phase in &mut phases {
            let gain: f64 = phase.iter().sum();
            for h in phase.iter_mut() {
                *h /= gain;
            }
        }
        Self {
            phases,
            history: [[0.0; PER_PHASE]; 2],
            next: 0,
        }
    }

    /// Adds a frame and returns the highest absolute value among the
    /// interpolated points it brings (both channels).
    pub fn push(&mut self, left: f32, right: f32) -> f32 {
        self.history[0][self.next] = f64::from(left);
        self.history[1][self.next] = f64::from(right);
        let newest = self.next;
        self.next = (self.next + 1) % PER_PHASE;
        let mut peak = 0.0f64;
        for history in &self.history {
            for phase in &self.phases {
                let mut v = 0.0;
                for (k, h) in phase.iter().enumerate() {
                    v += h * history[(newest + PER_PHASE - k) % PER_PHASE];
                }
                peak = peak.max(v.abs());
            }
        }
        peak as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_k_weighting_at_48_khz_is_the_standards() {
        let k = KWeighting::new(48_000.0);
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        assert!(close(k.shelf.b[0], 1.535_124_859_586_97));
        assert!(close(k.shelf.b[1], -2.691_696_189_406_38));
        assert!(close(k.shelf.b[2], 1.198_392_810_852_85));
        assert!(close(k.shelf.a[0], -1.690_659_293_182_41));
        assert!(close(k.shelf.a[1], 0.732_480_774_215_85));
        assert!((k.high_pass.a[0] - -1.990_047_454_833_98).abs() < 1e-6);
        assert!((k.high_pass.a[1] - 0.990_072_250_366_21).abs() < 1e-6);
    }

    fn short_term_of(rate: f64, seconds: f64, f: impl Fn(f64) -> [f32; 2]) -> f64 {
        let mut meter = ShortTerm::new(rate);
        let mut last = f64::NEG_INFINITY;
        for i in 0..(rate * seconds) as usize {
            let [l, r] = f(i as f64 / rate);
            if let Some(v) = meter.push(l, r) {
                last = v;
            }
        }
        last
    }

    #[test]
    fn a_full_scale_1_khz_sine_reads_its_standard_loudness() {
        for rate in [44_100.0, 48_000.0, 96_000.0] {
            let sine = |t: f64| (2.0 * PI * 997.0 * t).sin() as f32;
            // One channel: −3.01 LKFS (BS.1770); both: 0.
            let one = short_term_of(rate, 4.0, |t| [sine(t), 0.0]);
            assert!((one - -3.01).abs() < 0.05, "{rate}: {one}");
            let both = short_term_of(rate, 4.0, |t| [sine(t), sine(t)]);
            assert!(both.abs() < 0.05, "{rate}: {both}");
            let quiet = short_term_of(rate, 4.0, |t| [0.1 * sine(t), 0.1 * sine(t)]);
            assert!((quiet - -20.0).abs() < 0.05, "{rate}: {quiet}");
        }
    }

    #[test]
    fn the_short_term_window_is_3_seconds_and_silence_is_minus_infinity() {
        let rate = 48_000.0;
        let sine = |t: f64| (2.0 * PI * 997.0 * t).sin() as f32;
        // 1.5 s of sound, then silence: after 2 s half the window is sound.
        let half = short_term_of(rate, 3.0, |t| {
            if t < 1.5 {
                [sine(t), sine(t)]
            } else {
                [0.0, 0.0]
            }
        });
        assert!((half - -3.01).abs() < 0.1, "{half}");
        let gone = short_term_of(rate, 5.0, |t| {
            if t < 1.5 {
                [sine(t), sine(t)]
            } else {
                [0.0, 0.0]
            }
        });
        assert!(gone < -100.0, "{gone}");
        assert_eq!(short_term_of(rate, 1.0, |_| [0.0, 0.0]), f64::NEG_INFINITY);
    }

    #[test]
    fn the_tail_after_a_stop_dies_out_to_silence() {
        let rate = 48_000.0;
        let sine = |t: f64| (2.0 * PI * 997.0 * t).sin() as f32;
        let mut meter = ShortTerm::new(rate);
        let mut weights = [0.0f64; 2];
        let mut readings = Vec::new();
        for i in 0..(rate * 6.0) as usize {
            let t = i as f64 / rate;
            let v = if t < 1.0 { sine(t) } else { 0.0 };
            if let Some(r) = meter.push(v, v) {
                readings.push(r);
            }
            weights = [
                meter.weights[0].high_pass.y[0],
                meter.weights[1].high_pass.y[0],
            ];
        }
        // From 4 s (the sound left the window) every reading is silence.
        for r in &readings[40..] {
            assert!(*r == f64::NEG_INFINITY || *r < SILENCE_LUFS, "{r}");
        }
        assert_eq!(*readings.last().unwrap(), f64::NEG_INFINITY);
        assert_eq!(weights, [0.0, 0.0], "flushed, never subnormal");
    }

    #[test]
    fn the_true_peak_finds_what_falls_between_samples() {
        let rate = 48_000.0;
        // A quarter of the rate at 45°: every sample is ±0.707, the wave 1.
        let mut tp = TruePeak::new();
        let mut sample_peak = 0.0f32;
        let mut true_peak = 0.0f32;
        for i in 0..4_800 {
            let v = (2.0 * PI * 12_000.0 * i as f64 / rate + PI / 4.0).sin() as f32;
            sample_peak = sample_peak.max(v.abs());
            let p = tp.push(v, 0.0);
            if i > TAPS {
                true_peak = true_peak.max(p);
            }
        }
        assert!((db(f64::from(sample_peak)) - -3.01).abs() < 0.05);
        assert!(db(f64::from(true_peak)).abs() < 0.3, "{true_peak}");
        // A low sine: the true peak is its sample peak.
        let mut tp = TruePeak::new();
        let mut peak = 0.0f32;
        for i in 0..4_800 {
            let v = 0.5 * (2.0 * PI * 1_000.0 * i as f64 / rate).sin() as f32;
            peak = peak.max(tp.push(0.0, v));
        }
        assert!((peak - 0.5).abs() < 0.005, "{peak}");
    }
}
