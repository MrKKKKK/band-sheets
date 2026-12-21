//! The loopback measurement's click finder (D6-2, docs/recording-design.md
//! §5.2), platform-free: the web app's `detectClicks` / `judgeLatency`
//! (`apps/web/src/lib/mic/latency.ts`) in Rust, the detection unchanged.
//!
//! Per click (never fails; a click it cannot see is `None`):
//! - a band-pass around the click (1–1.5 kHz): two first-order high-passes
//!   (~1 kHz) take out DC, hum and low room noise, two first-order
//!   low-passes (~2 kHz) leave out broadband noise;
//! - search window = [expected − before, expected + after] (`before` is
//!   55 ms here, 5 in the web app: an offset may be negative, down to
//!   [`MIN_OFFSET_MS`]);
//! - noise = the median |x| of the window (the click covers a few ms of
//!   hundreds), peak = the max |x|; the click counts only if peak ≥
//!   `min_snr` × noise and ≥ `min_peak`;
//! - onset = the first sample with |x| ≥ max(`threshold_ratio` × peak,
//!   `min_snr` × noise).

use std::f64::consts::PI;

use crate::record::{Collected, frame_at};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DetectOptions {
    /// The search starts this long before the expected frame (ms).
    pub before_ms: f64,
    /// … and ends this long after it (ms); keep it below the clicks' spacing.
    pub after_ms: f64,
    pub high_pass_hz: f64,
    pub low_pass_hz: f64,
    pub threshold_ratio: f64,
    pub min_snr: f64,
    /// The peak's floor (full scale = 1).
    pub min_peak: f64,
}

impl Default for DetectOptions {
    fn default() -> Self {
        Self {
            before_ms: 55.0,
            after_ms: 400.0,
            high_pass_hz: 1000.0,
            low_pass_hz: 2000.0,
            threshold_ratio: 0.3,
            min_snr: 8.0,
            min_peak: 0.002,
        }
    }
}

fn high_pass(x: &[f64], rate: f64, corner: f64) -> Vec<f64> {
    let mut y = vec![0.0; x.len()];
    if x.is_empty() {
        return y;
    }
    let rc = 1.0 / (2.0 * PI * corner);
    let a = rc / (rc + 1.0 / rate);
    let (mut prev_x, mut prev_y) = (x[0], 0.0);
    for i in 1..x.len() {
        let v = a * (prev_y + x[i] - prev_x);
        y[i] = v;
        prev_y = v;
        prev_x = x[i];
    }
    y
}

fn low_pass(x: &[f64], rate: f64, corner: f64) -> Vec<f64> {
    let rc = 1.0 / (2.0 * PI * corner);
    let a = (1.0 / rate) / (rc + 1.0 / rate);
    let mut prev = 0.0;
    x.iter()
        .map(|&v| {
            prev += a * (v - prev);
            prev
        })
        .collect()
}

fn median(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(f64::total_cmp);
    let m = values.len() / 2;
    if values.len() % 2 == 1 {
        values[m]
    } else {
        0.5 * (values[m - 1] + values[m])
    }
}

/// The onset frame of each click near `expected[i]` (frames into
/// `samples`, may be fractional or outside them); None = not found.
/// Samples that are not finite count as 0.
pub fn detect_clicks(
    samples: &[f32],
    rate: u32,
    expected: &[f64],
    o: &DetectOptions,
) -> Vec<Option<f64>> {
    let rate = f64::from(rate);
    let clean: Vec<f64> = samples
        .iter()
        .map(|&v| if v.is_finite() { f64::from(v) } else { 0.0 })
        .collect();
    let band = low_pass(
        &low_pass(
            &high_pass(
                &high_pass(&clean, rate, o.high_pass_hz),
                rate,
                o.high_pass_hz,
            ),
            rate,
            o.low_pass_hz,
        ),
        rate,
        o.low_pass_hz,
    );
    expected
        .iter()
        .map(|&exp| {
            if !exp.is_finite() {
                return None;
            }
            let from = (exp - o.before_ms / 1000.0 * rate).floor().max(0.0) as usize;
            let to = ((exp + o.after_ms / 1000.0 * rate).ceil().max(0.0) as usize).min(band.len());
            if to.saturating_sub(from) < 16 {
                return None;
            }
            let window: Vec<f64> = band[from..to].iter().map(|v| v.abs()).collect();
            let peak = window.iter().copied().fold(0.0, f64::max);
            let noise = median(&mut window.clone());
            if peak < o.min_peak || peak < o.min_snr * noise {
                return None;
            }
            let threshold = (o.threshold_ratio * peak).max(o.min_snr * noise);
            let i = window.iter().position(|&v| v >= threshold)?;
            Some((from + i) as f64)
        })
        .collect()
}

/// The loopback plays this many clicks; at least [`MIN_FOUND`] must be seen.
pub const CLICKS: usize = 8;
pub const MIN_FOUND: usize = 6;
/// The largest allowed max − min of the found offsets (ms).
pub const MAX_SPREAD_MS: f64 = 5.0;
/// An offset outside this (ms) is not this setup's latency.
pub const MIN_OFFSET_MS: f64 = -50.0;
pub const MAX_OFFSET_MS: f64 = 300.0;

/// A measurement that counts.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Verdict {
    /// The median offset (ms): how much later a sound is in the input than
    /// the time correspondence says.
    pub offset_ms: f64,
    pub spread_ms: f64,
    pub found: usize,
}

/// Why a measurement does not count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Too few clicks were found (not connected, too quiet).
    TooFew,
    /// The clicks came at different delays.
    Unstable,
    /// The delay is not one of an audio interface.
    OutOfRange,
}

impl Fault {
    pub fn key(self) -> &'static str {
        match self {
            Fault::TooFew => "tooFew",
            Fault::Unstable => "unstable",
            Fault::OutOfRange => "outOfRange",
        }
    }
}

/// Decides whether the offsets (ms, None = not found) count: at least
/// [`MIN_FOUND`], spread ≤ [`MAX_SPREAD_MS`], median within range.
pub fn judge(offsets: &[Option<f64>]) -> Result<Verdict, Fault> {
    let mut found: Vec<f64> = offsets
        .iter()
        .flatten()
        .copied()
        .filter(|v| v.is_finite())
        .collect();
    if found.len() < MIN_FOUND {
        return Err(Fault::TooFew);
    }
    found.sort_by(f64::total_cmp);
    let spread_ms = found[found.len() - 1] - found[0];
    if spread_ms > MAX_SPREAD_MS {
        return Err(Fault::Unstable);
    }
    let offset_ms = median(&mut found);
    if !(MIN_OFFSET_MS..=MAX_OFFSET_MS).contains(&offset_ms) {
        return Err(Fault::OutOfRange);
    }
    Ok(Verdict {
        offset_ms,
        spread_ms,
        found: found.len(),
    })
}

/// The loopback measurement from what the input gave (`collected`) and
/// when each click went to the output (`click_ns`, on the engine's clock):
/// each click is looked for from the input frame captured when it went out
/// ([`frame_at`]); its offset is how much later it came.
pub fn measure(collected: &Collected, click_ns: &[u64]) -> Result<Verdict, Fault> {
    let rate = collected.rate;
    let expected: Vec<f64> = click_ns
        .iter()
        .map(|&ns| frame_at(&collected.marks, rate, ns).map_or(f64::NAN, |f| f as f64))
        .collect();
    let onsets = detect_clicks(
        &collected.samples,
        rate,
        &expected,
        &DetectOptions::default(),
    );
    let offsets: Vec<Option<f64>> = onsets
        .iter()
        .zip(&expected)
        .map(|(onset, exp)| onset.map(|o| (o - exp) / f64::from(rate) * 1000.0))
        .collect();
    judge(&offsets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::click_wave;
    use crate::record::Mark;

    const RATE: u32 = 48_000;

    /// `seconds` of noise (a fixed generator) with the engine's click at
    /// each of `at` (frames), scaled by `gain`, plus hum.
    fn take(seconds: f64, at: &[usize], gain: f32, noise: f32) -> Vec<f32> {
        let n = (seconds * f64::from(RATE)) as usize;
        let mut seed = 12_345u32;
        let mut x: Vec<f32> = (0..n)
            .map(|i| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                let r = (seed >> 9) as f32 / (1u32 << 23) as f32 - 0.5;
                let hum = 0.05 * (TAU_F * 50.0 * i as f32 / RATE as f32).sin();
                noise * r + hum
            })
            .collect();
        for &start in at {
            for (k, v) in x
                .iter_mut()
                .skip(start)
                .take(RATE as usize / 10)
                .enumerate()
            {
                *v += gain * click_wave(k as f64 / f64::from(RATE), false);
            }
        }
        x
    }
    const TAU_F: f32 = std::f32::consts::TAU;

    #[test]
    fn finds_each_click_just_after_its_start() {
        let at: Vec<usize> = (0..CLICKS).map(|k| 24_000 + k * 24_000 + k * 7).collect();
        let x = take(5.0, &at, 0.5, 0.01);
        // Expected 2 ms early: the onset is found a little after the start.
        let expected: Vec<f64> = at.iter().map(|&a| a as f64 - 96.0).collect();
        let found = detect_clicks(&x, RATE, &expected, &DetectOptions::default());
        for (f, &a) in found.iter().zip(&at) {
            let f = f.expect("found");
            let late_ms = (f - a as f64) / f64::from(RATE) * 1000.0;
            assert!((0.0..1.0).contains(&late_ms), "{late_ms}");
        }
    }

    #[test]
    fn misses_what_is_not_there_or_too_quiet() {
        let x = take(2.0, &[48_000], 0.001, 0.01);
        let found = detect_clicks(&x, RATE, &[48_000.0, 24_000.0], &DetectOptions::default());
        assert_eq!(found, [None, None]);
        // Outside the recording, or not a number.
        let found = detect_clicks(&x, RATE, &[1e9, f64::NAN, -1e6], &DetectOptions::default());
        assert_eq!(found, [None, None, None]);
    }

    #[test]
    fn measures_how_much_later_the_clicks_come_than_they_went_out() {
        // Packets of 10 ms, each stamped when its last frame came; the
        // clicks went out every 0.5 s and came back 12 ms later.
        let sent: Vec<u64> = (1..=CLICKS as u64).map(|k| k * 500_000_000).collect();
        let at: Vec<usize> = sent
            .iter()
            .map(|&ns| (ns as f64 / 1e9 * f64::from(RATE)) as usize + 576)
            .collect();
        let samples = take(5.0, &at, 0.5, 0.01);
        let marks = (0..500u64)
            .map(|i| Mark {
                frame: i * 480,
                frames: 480,
                ns: (i + 1) * 10_000_000,
            })
            .collect();
        let collected = Collected {
            rate: RATE,
            samples,
            marks,
        };
        let v = measure(&collected, &sent).unwrap();
        assert_eq!(v.found, CLICKS);
        assert!((12.0..13.0).contains(&v.offset_ms), "{v:?}");
        // A clock that runs ahead: the clicks come 20 ms "early".
        let early: Vec<usize> = at.iter().map(|&a| a - 576 - 960).collect();
        let ahead = Collected {
            samples: take(5.0, &early, 0.5, 0.01),
            ..collected.clone()
        };
        let v = measure(&ahead, &sent).unwrap();
        assert!((-20.0..-19.0).contains(&v.offset_ms), "{v:?}");
        // Nothing came back.
        let silent = Collected {
            samples: take(5.0, &[], 0.0, 0.01),
            ..collected
        };
        assert_eq!(measure(&silent, &sent), Err(Fault::TooFew));
    }

    #[test]
    fn judges_the_found_offsets() {
        let ok = [
            Some(12.0),
            Some(12.4),
            Some(11.8),
            Some(12.1),
            Some(12.2),
            Some(12.0),
            None,
            Some(12.3),
        ];
        let v = judge(&ok).unwrap();
        assert_eq!(v.found, 7);
        assert!((v.offset_ms - 12.1).abs() < 1e-9, "{v:?}");
        assert!((v.spread_ms - 0.6).abs() < 1e-9);
        let few = [
            Some(1.0),
            Some(1.0),
            None,
            None,
            None,
            None,
            None,
            Some(1.0),
        ];
        assert_eq!(judge(&few), Err(Fault::TooFew));
        let wide = [
            Some(1.0),
            Some(2.0),
            Some(3.0),
            Some(4.0),
            Some(5.0),
            Some(9.0),
        ];
        assert_eq!(judge(&wide), Err(Fault::Unstable));
        let far = [Some(400.0); 8];
        assert_eq!(judge(&far), Err(Fault::OutOfRange));
    }
}
