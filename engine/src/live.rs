//! Live input (D8-1, docs/syncroom-design.md §2), platform-free: the input
//! callback's side ([`LiveSink`]) pushes up to three channels into a ring,
//! the audio thread's side ([`LiveReader`]) reads them at the output's
//! rate.
//!
//! The two callbacks run on clocks of their own (two devices, or one whose
//! input and output drift), so the reader follows what the ring holds: the
//! least that was left after a read, over [`WINDOW_SECONDS`], is kept at a
//! small margin by reading up to [`MAX_ADJUST`] faster or slower. The
//! margin starts at [`FIRST_MARGIN_SECONDS`] and grows by what was missing
//! each time the ring runs dry (a longer output buffer; two clocks whose
//! packets slide past the reads, a step of a whole packet now and then), so
//! the delay is as short as this pair of devices allows after a gap or two.
//! Reading is a windowed sinc at a fractional place, which also converts
//! between sample rates.
//! Neither side locks or allocates after it is made.

use std::f64::consts::PI;

/// Channels a live input has at most (two instruments and the microphone
/// to talk into, `send`).
pub const LIVE_CHANNELS: usize = 3;
/// What the ring holds at most (never reached while both sides run).
const RING_SECONDS: f64 = 0.5;
/// The samples each output frame is made of, and the places between two
/// input frames the table has (interpolated in between).
const TAPS: usize = 32;
const PHASES: usize = 256;
pub const FIRST_MARGIN_SECONDS: f64 = 0.003;
const MAX_MARGIN_SECONDS: f64 = 0.1;
/// Added to the margin with what was missing when the ring ran dry.
const MARGIN_STEP_SECONDS: f64 = 0.001;
/// How often the reading speed is set again, and how long it takes to come
/// back to the margin (slowly: a packet that slid past a read is a step in
/// what is left, not a clock that runs away).
const WINDOW_SECONDS: f64 = 1.0;
const SETTLE_SECONDS: f64 = 4.0;
/// 0.3 % = 5 cents: far more than two clocks differ, not heard as pitch.
pub const MAX_ADJUST: f64 = 0.003;
/// More than this over the margin is skipped at once (after a stall).
const SKIP_SECONDS: f64 = 0.05;
/// A start, and the end of what was left, are faded this long.
const FADE_SECONDS: f64 = 0.005;

/// The input callback's end.
pub struct LiveSink {
    frames: rtrb::Producer<[f32; LIVE_CHANNELS]>,
    /// Each live channel's index in the device's frame; None = silent.
    pub channels: [Option<usize>; LIVE_CHANNELS],
}

impl LiveSink {
    /// One frame; dropped when nobody reads.
    pub fn push(&mut self, frame: [f32; LIVE_CHANNELS]) {
        let _ = self.frames.push(frame);
    }
}

impl std::fmt::Debug for LiveReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "LiveReader({} frames held)", self.frames.slots())
    }
}

/// The audio thread's end.
pub struct LiveReader {
    frames: rtrb::Consumer<[f32; LIVE_CHANNELS]>,
    /// Input frames per output frame when the clocks agree.
    ratio: f64,
    in_rate: f64,
    out_rate: f64,
    /// `PHASES + 1` rows of `TAPS`.
    table: Vec<f32>,
    /// The last `TAPS` input frames, a ring; `at` = the oldest.
    history: [[f32; LIVE_CHANNELS]; TAPS],
    at: usize,
    /// The place between the two middle input frames (0 … 1), or past
    /// them: whole frames are read before the next output frame.
    place: f64,
    /// How much faster (or slower) it reads now, a share of `ratio`.
    adjust: f64,
    margin: f64,
    /// Waiting for the ring to fill (nothing is read).
    waiting: bool,
    /// The fade: 0 … 1, up after a start.
    gain: f32,
    /// The last frame given while it runs, fading once the ring is dry.
    last: [f32; LIVE_CHANNELS],
    least: usize,
    window: usize,
    /// Times the ring ran dry.
    pub dry: u64,
}

/// A ring from an input at `in_rate` Hz to an output at `out_rate`.
pub fn live_ring(
    in_rate: u32,
    out_rate: u32,
    channels: [Option<usize>; LIVE_CHANNELS],
) -> (LiveSink, LiveReader) {
    let (in_rate, out_rate) = (f64::from(in_rate.max(1)), f64::from(out_rate.max(1)));
    let (tx, rx) = rtrb::RingBuffer::new((in_rate * RING_SECONDS).ceil() as usize);
    let reader = LiveReader {
        frames: rx,
        ratio: in_rate / out_rate,
        in_rate,
        out_rate,
        table: sinc_table((out_rate / in_rate).min(1.0)),
        history: [[0.0; LIVE_CHANNELS]; TAPS],
        at: 0,
        place: 0.0,
        adjust: 0.0,
        margin: FIRST_MARGIN_SECONDS * in_rate,
        waiting: true,
        gain: 0.0,
        last: [0.0; LIVE_CHANNELS],
        least: usize::MAX,
        window: 0,
        dry: 0,
    };
    (
        LiveSink {
            frames: tx,
            channels,
        },
        reader,
    )
}

/// Blackman-windowed sinc low-passed at `cutoff` (a share of the input's
/// half rate), each row summing to 1.
fn sinc_table(cutoff: f64) -> Vec<f32> {
    let half = TAPS as f64 / 2.0;
    let mut table = Vec::with_capacity((PHASES + 1) * TAPS);
    for phase in 0..=PHASES {
        let place = phase as f64 / PHASES as f64;
        let row: Vec<f64> = (0..TAPS)
            .map(|tap| {
                // From the output frame to this input frame.
                let x = tap as f64 - (half - 1.0) - place;
                let sinc = if x.abs() < 1e-9 {
                    1.0
                } else {
                    (PI * x * cutoff).sin() / (PI * x * cutoff)
                };
                let w = (x / half).clamp(-1.0, 1.0);
                sinc * (0.42 + 0.5 * (PI * w).cos() + 0.08 * (2.0 * PI * w).cos())
            })
            .collect();
        let sum: f64 = row.iter().sum();
        table.extend(row.iter().map(|v| (v / sum) as f32));
    }
    table
}

impl LiveReader {
    /// Fills `out` (at the output's rate): silence until the ring holds
    /// this read and the margin.
    pub fn read(&mut self, out: &mut [[f32; LIVE_CHANNELS]]) {
        let fade = (1.0 / (FADE_SECONDS * self.out_rate)) as f32;
        if self.waiting {
            let needed = out.len() as f64 * self.ratio + self.margin;
            if self.gain > 0.0 || (self.frames.slots() as f64) < needed {
                self.fade_out(out, fade);
                return;
            }
            // Older frames than needed only add delay.
            self.skip(self.frames.slots().saturating_sub(needed.ceil() as usize));
            self.start();
        }
        let step = self.ratio * (1.0 + self.adjust);
        for i in 0..out.len() {
            while self.place >= 1.0 {
                let Ok(frame) = self.frames.pop() else {
                    // What this read still lacks widens the margin.
                    let lacking = (out.len() - i) as f64 * step;
                    self.margin = (self.margin + lacking + MARGIN_STEP_SECONDS * self.in_rate)
                        .min(MAX_MARGIN_SECONDS * self.in_rate);
                    self.dry += 1;
                    self.waiting = true;
                    self.fade_out(&mut out[i..], fade);
                    return;
                };
                self.history[self.at] = frame;
                self.at = (self.at + 1) % TAPS;
                self.place -= 1.0;
            }
            self.gain = (self.gain + fade).min(1.0);
            let v = self.sample();
            self.last = v;
            out[i] = v.map(|v| v * self.gain);
            self.place += step;
        }
        self.follow(out.len());
    }

    /// Nobody read for a while: start again from the latest frames.
    pub fn restart(&mut self) {
        self.waiting = true;
    }

    /// The frame at `place`, from the history.
    fn sample(&self) -> [f32; LIVE_CHANNELS] {
        let x = self.place * PHASES as f64;
        let phase = (x as usize).min(PHASES - 1);
        let t = (x - phase as f64) as f32;
        let rows = &self.table[phase * TAPS..(phase + 2) * TAPS];
        let (a, b) = rows.split_at(TAPS);
        let mut v = [0.0; LIVE_CHANNELS];
        for tap in 0..TAPS {
            let k = a[tap] + (b[tap] - a[tap]) * t;
            let frame = &self.history[(self.at + tap) % TAPS];
            for (v, s) in v.iter_mut().zip(frame) {
                *v += s * k;
            }
        }
        v
    }

    fn start(&mut self) {
        self.history = [[0.0; LIVE_CHANNELS]; TAPS];
        self.place = 1.0;
        self.waiting = false;
        self.gain = 0.0;
        self.restart_window();
        // Reading faster was for what is gone now: it would eat the margin
        // before the first window ends.
        self.adjust = self.adjust.min(0.0);
    }

    fn restart_window(&mut self) {
        self.least = usize::MAX;
        self.window = 0;
    }

    fn skip(&mut self, frames: usize) {
        if let Ok(chunk) = self.frames.read_chunk(frames.min(self.frames.slots())) {
            chunk.commit_all();
        }
    }

    /// The last frame given dies away: no click where the sound stops.
    fn fade_out(&mut self, out: &mut [[f32; LIVE_CHANNELS]], fade: f32) {
        for frame in out {
            self.gain = (self.gain - fade).max(0.0);
            *frame = if self.gain > 0.0 {
                self.last.map(|v| v * self.gain)
            } else {
                [0.0; LIVE_CHANNELS]
            };
        }
    }

    /// After a read: once a window, the speed that brings the least the
    /// ring held back to the margin.
    fn follow(&mut self, frames: usize) {
        self.least = self.least.min(self.frames.slots());
        self.window += frames;
        if (self.window as f64) < WINDOW_SECONDS * self.out_rate {
            return;
        }
        let over = self.least as f64 - self.margin;
        if over > SKIP_SECONDS * self.in_rate {
            // Fades out, then starts again without the older frames.
            self.waiting = true;
            return;
        }
        self.adjust = (over / (SETTLE_SECONDS * self.in_rate)).clamp(-MAX_ADJUST, MAX_ADJUST);
        self.restart_window();
    }

    /// What the ring holds now, in seconds (the delay it adds).
    pub fn held_seconds(&self) -> f64 {
        self.frames.slots() as f64 / self.in_rate
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs an input at `real_in` Hz (named `in_rate`) in packets of
    /// `packet` frames against an output at `out_rate` in reads of `read`,
    /// for `seconds`; a sine of `hz` left, half of it right.
    fn run(
        (in_rate, real_in): (u32, f64),
        out_rate: u32,
        (packet, read): (usize, usize),
        hz: f64,
        seconds: f64,
    ) -> (Vec<[f32; 3]>, LiveReader, Vec<f64>) {
        let (mut sink, mut reader) = live_ring(in_rate, out_rate, [Some(0), Some(1), None]);
        let (mut out, mut held) = (Vec::new(), Vec::new());
        let mut sent = 0usize;
        // The packets come half a packet before the reads.
        let ahead = packet as f64 / 2.0;
        let mut buffer = vec![[0.0; 3]; read];
        let reads = (seconds * f64::from(out_rate) / read as f64) as usize;
        for i in 0..reads {
            let now = (i * read) as f64 / f64::from(out_rate);
            while (sent + packet) as f64 <= now * real_in + ahead {
                for _ in 0..packet {
                    let v = (2.0 * PI * hz * sent as f64 / f64::from(in_rate)).sin() as f32 * 0.5;
                    sink.push([v, v * 0.5, 0.0]);
                    sent += 1;
                }
            }
            reader.read(&mut buffer);
            out.extend_from_slice(&buffer);
            held.push(reader.held_seconds());
        }
        (out, reader, held)
    }

    /// How far `out` is from the best sine of `hz` (dB below it), on the
    /// left channel.
    fn noise_db(out: &[[f32; 3]], hz: f64, rate: f64) -> f64 {
        let (mut s, mut c) = (0.0, 0.0);
        for (i, v) in out.iter().enumerate() {
            let a = 2.0 * PI * hz * i as f64 / rate;
            s += f64::from(v[0]) * a.sin();
            c += f64::from(v[0]) * a.cos();
        }
        let n = out.len() as f64;
        let (s, c) = (2.0 * s / n, 2.0 * c / n);
        let mut rest = 0.0;
        for (i, v) in out.iter().enumerate() {
            let a = 2.0 * PI * hz * i as f64 / rate;
            rest += (f64::from(v[0]) - s * a.sin() - c * a.cos()).powi(2);
        }
        10.0 * (rest / n / ((s * s + c * c) / 2.0)).log10()
    }

    #[test]
    fn the_same_clock_passes_the_input_through_with_a_short_delay() {
        let (out, reader, held) = run((48_000, 48_000.0), 48_000, (480, 480), 1_000.0, 4.0);
        assert_eq!(reader.dry, 0);
        // Both channels, at their levels.
        let tail = &out[out.len() - 4_800..];
        let peak = |c: usize| tail.iter().fold(0.0f32, |m, v| m.max(v[c].abs()));
        assert!((peak(0) - 0.5).abs() < 0.01 && (peak(1) - 0.25).abs() < 0.01);
        assert!(held[held.len() - 1] < 0.006, "{}", held[held.len() - 1]);
        // No click anywhere: a 1 kHz sine of 0.5 moves at most 0.066 a frame.
        assert!(
            out.windows(2).all(|w| (w[1][0] - w[0][0]).abs() < 0.08),
            "a step in the sound"
        );
    }

    #[test]
    fn another_sample_rate_is_converted_cleanly() {
        for (input, output) in [(44_100, 48_000), (48_000, 44_100)] {
            for hz in [440.0, 6_000.0] {
                let (out, reader, _) = run(
                    (input, f64::from(input)),
                    output,
                    (input as usize / 100, output as usize / 100),
                    hz,
                    3.0,
                );
                assert!(reader.dry <= 1);
                // 50 ms: the speed is still settling, a longer piece bends.
                let tail = &out[out.len() - output as usize / 20..];
                // The sine is where the reader's speed puts it.
                let heard = hz * (1.0 + reader.adjust);
                let noise = noise_db(tail, heard, f64::from(output));
                assert!(noise < -50.0, "{input}→{output} {hz} Hz: {noise:.1} dB");
            }
        }
    }

    #[test]
    fn a_drifting_clock_is_followed_without_running_dry_or_filling_up() {
        // Many times what two sound cards differ, so the packets slide past
        // a whole read every 10 s: after the first gaps none comes again.
        for drift in [-1_000e-6, 1_000e-6] {
            let real = 48_000.0 * (1.0 + drift);
            let of = |seconds| run((48_000, real), 48_000, (480, 480), 440.0, seconds);
            let first = of(12.0).1.dry;
            assert!(first <= 2, "{drift}: {first} times dry");
            let (_, reader, held) = of(35.0);
            assert_eq!(reader.dry, first, "{drift}: it still runs dry");
            // Without following it would be 35 ms off by now.
            let most = held[held.len() - 1_000..]
                .iter()
                .fold(0.0f64, |m, v| m.max(*v));
            assert!(most < 0.03, "{drift}: {most} s held");
        }
    }

    #[test]
    fn long_reads_widen_the_margin_until_they_fit() {
        let (_, reader, _) = run((48_000, 48_000.0), 48_000, (480, 2_048), 440.0, 5.0);
        assert!((1..=4).contains(&reader.dry), "{} times dry", reader.dry);
        let dry = reader.dry;
        let (_, reader, _) = run((48_000, 48_000.0), 48_000, (480, 2_048), 440.0, 10.0);
        assert_eq!(reader.dry, dry, "it still runs dry");
    }

    #[test]
    fn a_stall_is_skipped_and_an_input_that_stops_falls_silent() {
        let (mut sink, mut reader) = live_ring(48_000, 48_000, [Some(0), None, None]);
        let mut buffer = [[0.0; 3]; 480];
        let packet = |sink: &mut LiveSink| (0..480).for_each(|_| sink.push([0.25, 0.0, 0.0]));
        for _ in 0..200 {
            packet(&mut sink);
            reader.read(&mut buffer);
        }
        assert!((buffer[479][0] - 0.25).abs() < 1e-3);
        // The output stood still for 200 ms: the delay goes back down.
        for _ in 0..20 {
            packet(&mut sink);
        }
        assert!(reader.held_seconds() > 0.19);
        let dry = reader.dry;
        for _ in 0..250 {
            packet(&mut sink);
            reader.read(&mut buffer);
        }
        assert!(reader.held_seconds() < 0.02, "{}", reader.held_seconds());
        assert_eq!(reader.dry, dry, "it ran dry after the skip");
        // A shorter stall is read away a little faster; when the ring then
        // runs dry, that speed goes with it.
        for _ in 0..2 {
            packet(&mut sink);
        }
        for _ in 0..210 {
            packet(&mut sink);
            reader.read(&mut buffer);
        }
        assert!(reader.adjust > 0.0);
        while !reader.waiting {
            reader.read(&mut buffer);
        }
        for _ in 0..3 {
            packet(&mut sink);
            reader.read(&mut buffer);
        }
        assert!(!reader.waiting && reader.adjust <= 0.0);
        // Nothing more comes: it dies away, then stays silent.
        for _ in 0..10 {
            reader.read(&mut buffer);
        }
        assert!(buffer.iter().all(|v| *v == [0.0; 3]));
        // It comes back.
        for _ in 0..20 {
            packet(&mut sink);
            reader.read(&mut buffer);
        }
        assert!((buffer[479][0] - 0.25).abs() < 1e-3);
    }
}
