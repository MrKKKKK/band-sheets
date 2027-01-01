//! A project's channels measured offline for the initial balance (D7-4,
//! docs/mix-design.md §1 「初期バランスをそろえる」): the integrated loudness
//! (ITU-R BS.1770-4, gated) of each part, rendered by the synth faster than
//! it plays, and of each audio track, its clips read from their files. Run
//! off the audio thread (`loudness.measure`, on a thread of its own).
//!
//! What is measured is the source: a part's notes as the synth plays them
//! (without the scene's mute and gain), a track's unmuted clips at their
//! gains. Inserts, faders, pans and sends are not in it (the balance sets the
//! faders). A mono part sounds on both sides at the centre (the pan law has
//! 0 dB there), so it is measured as both.
//!
//! Every source adds the mean square of its K-weighted frames to 100 ms
//! cells of the song's time ([`Cells`]), at its own rate; the clips of a
//! track overlapping add their powers (as if unrelated). The gating blocks
//! are 400 ms, every 100 ms (75 % overlap).

use std::sync::atomic::{AtomicUsize, Ordering};

use crate::audio;
use crate::clip::{Edge, Envelope, Range};
use crate::loudness::{KWeighting, SILENCE_LUFS, lufs};
use crate::mix::{MAX_PROJECTS, PartData, SOURCES, TICKS_PER_QUARTER};
use crate::synth::Synth;

/// The rate parts are rendered at.
pub const PART_RATE: f64 = 48_000.0;
/// A cell's length.
const CELL_SECONDS: f64 = 0.1;
/// Cells in a gating block (400 ms).
const BLOCK_CELLS: usize = 4;
/// The relative gate, below the absolute-gated loudness.
const RELATIVE_GATE: f64 = 10.0;
/// How long a part may ring on after its last note.
const TAIL_SECONDS: f64 = 4.0;
/// Frames read from a file at a time.
const PIECE: u64 = 65_536;
/// The longest song measured (cells past it are not kept).
const MAX_SECONDS: f64 = 4.0 * 3600.0;

/// The mean squares (both channels summed) of 100 ms cells.
#[derive(Debug, Clone, Default)]
pub struct Cells(Vec<f64>);

impl Cells {
    /// A stereo source starting at `start` seconds, `rate` frames a second,
    /// `gain` linear: [`Feed::push`] its frames in order.
    pub fn feed(&mut self, start: f64, rate: f64, gain: f32) -> Feed<'_> {
        Feed {
            cells: self,
            weights: [KWeighting::new(rate); 2],
            rate,
            first: start.max(0.0) * rate,
            frame: 0,
            scale: f64::from(gain) * f64::from(gain) / (rate * CELL_SECONDS),
        }
    }

    fn add(&mut self, cell: usize, power: f64) {
        if cell as f64 * CELL_SECONDS >= MAX_SECONDS {
            return;
        }
        if cell >= self.0.len() {
            self.0.resize(cell + 1, 0.0);
        }
        self.0[cell] += power;
    }

    /// The gating blocks' powers (a source shorter than a block: one
    /// block, the rest silence).
    fn blocks(&self) -> Vec<f64> {
        let n = self.0.len();
        if n == 0 {
            return Vec::new();
        }
        let count = n.saturating_sub(BLOCK_CELLS - 1).max(1);
        (0..count)
            .map(|j| {
                let end = (j + BLOCK_CELLS).min(n);
                self.0[j..end].iter().sum::<f64>() / BLOCK_CELLS as f64
            })
            .collect()
    }

    /// The integrated loudness (LUFS): the mean of the blocks above the
    /// absolute gate (−70 LUFS) and 10 LU under their own loudness. None
    /// for silence.
    pub fn integrated(&self) -> Option<f64> {
        let blocks = self.blocks();
        let mean = |list: &mut dyn Iterator<Item = f64>| {
            let (sum, n) = list.fold((0.0, 0usize), |(s, n), z| (s + z, n + 1));
            (n > 0).then(|| sum / n as f64)
        };
        let loud = |z: &f64| lufs(*z) > SILENCE_LUFS;
        let absolute = mean(&mut blocks.iter().copied().filter(loud))?;
        let gate = lufs(absolute) - RELATIVE_GATE;
        let gated = mean(
            &mut blocks
                .iter()
                .copied()
                .filter(|z| loud(z) && lufs(*z) > gate),
        )?;
        Some(lufs(gated))
    }
}

/// A source being added to [`Cells`].
pub struct Feed<'a> {
    cells: &'a mut Cells,
    weights: [KWeighting; 2],
    rate: f64,
    /// The source's first frame, in frames of the song's time.
    first: f64,
    frame: u64,
    /// gain² over the frames of a cell.
    scale: f64,
}

impl Feed<'_> {
    pub fn push(&mut self, left: f32, right: f32) {
        let l = self.weights[0].run(finite(left));
        let r = self.weights[1].run(finite(right));
        self.add(l * l + r * r);
    }

    /// The same frame on both sides (one filter does for both).
    pub fn push_both(&mut self, v: f32) {
        let x = self.weights[0].run(finite(v));
        self.add(2.0 * x * x);
    }

    fn add(&mut self, power: f64) {
        let at = self.first + self.frame as f64;
        let cell = (at / (self.rate * CELL_SECONDS)) as usize;
        self.cells.add(cell, power * self.scale);
        self.frame += 1;
    }

    /// Silence up to `frame` of a source pushed with [`Feed::push_both`]:
    /// pushed while its filter still rings, then skipped.
    fn skip_to(&mut self, frame: u64) {
        while self.frame < frame && !self.weights[0].is_quiet() {
            self.push_both(0.0);
        }
        self.frame = self.frame.max(frame);
    }
}

/// A sample that is not a number (a broken float file) counts as silence.
fn finite(v: f32) -> f64 {
    if v.is_finite() { f64::from(v) } else { 0.0 }
}

/// Renders a part's notes at `bpm` (quarters a minute) into `cells`, the
/// way the audio thread plays them.
pub fn render_part(part: &PartData, bpm: f64, cells: &mut Cells) {
    let rate = PART_RATE;
    let tick_frames = rate * 60.0 / (bpm * f64::from(TICKS_PER_QUARTER));
    let frame_of = |tick: u64| (tick as f64 * tick_frames).round() as u64;
    let max_frames = (MAX_SECONDS * rate) as u64;
    let mut synth = Synth::new(rate);
    let mut feed = cells.feed(0.0, rate, 1.0);
    let mut voices = [[0.0f32; SOURCES]; MAX_PROJECTS];
    let mut next = 0;
    let mut end = 0u64;
    let tail = (TAIL_SECONDS * rate) as u64;
    loop {
        if synth.sounding() == 0 {
            match part.notes.get(next) {
                // Nothing rings: on to the next note.
                Some(note) => feed.skip_to(frame_of(note.tick)),
                None => break,
            }
        }
        let frame = feed.frame;
        if frame >= max_frames || (next >= part.notes.len() && frame >= end.saturating_add(tail)) {
            break;
        }
        while let Some(note) = part.notes.get(next)
            && frame_of(note.tick) <= frame
        {
            let off = frame_of(note.tick.saturating_add(u64::from(note.ticks)));
            let hold = off.saturating_sub(frame_of(note.tick));
            synth.note_on(0, 0, part.instrument, note.key, note.velocity, hold);
            end = end.max(frame.saturating_add(hold));
            next += 1;
        }
        voices[0][0] = 0.0;
        synth.render(&mut voices);
        feed.push_both(voices[0][0]);
    }
}

/// A clip as `loudness.measure` reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct ClipSource {
    pub range: Range,
    /// Where it sounds, in ticks from bar 1.
    pub tick: u64,
    /// Linear.
    pub gain: f32,
    /// What happens at its ends, as `clip.set` said.
    pub edges: (Edge, Edge),
}

/// Reads a clip's frames (the first two channels; mono on both sides) into
/// `cells`, at `bpm`.
pub fn read_clip(clip: &ClipSource, bpm: f64, cells: &mut Cells) -> Result<(), String> {
    let range = &clip.range;
    let fail = |e: std::io::Error| format!("{}: {e}", range.path.display());
    let mut file = audio::open(&range.path).map_err(fail)?;
    let info = file.info;
    let channels = usize::from(info.channels);
    let rate = f64::from(info.sample_rate);
    let start = clip.tick as f64 * 60.0 / (bpm * f64::from(TICKS_PER_QUARTER));
    if start >= MAX_SECONDS {
        return Ok(());
    }
    let mut feed = cells.feed(start, rate, clip.gain);
    let end = range.start.saturating_add(range.len).min(info.frames);
    let first = range.start.min(end);
    let envelope = Envelope::inside((end - first) as usize, rate, clip.edges);
    let mut heard = 0;
    let mut push = |f: &[f32]| {
        let gain = envelope.gain(heard).unwrap_or(0.0);
        heard += 1;
        if channels == 1 {
            feed.push_both(f[0] * gain);
        } else {
            feed.push(f[0] * gain, f[1] * gain);
        }
    };
    // In the order it is heard: backwards from the end when it is reversed.
    let mut done = 0;
    while done < end - first {
        let piece = PIECE.min(end - first - done);
        let at = if range.reverse {
            end - done - piece
        } else {
            first + done
        };
        let frames = file.read(at, piece).map_err(fail)?;
        if frames.is_empty() {
            break;
        }
        let frames = frames.chunks_exact(channels);
        done += frames.len() as u64;
        if range.reverse {
            frames.rev().for_each(&mut push);
        } else {
            frames.for_each(&mut push);
        }
    }
    Ok(())
}

/// A track as `loudness.measure` measures it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Track {
    pub id: String,
    /// The clips that count, by id (with no notes either: silent).
    pub clips: Vec<(String, ClipSource)>,
    /// A MIDI track's notes (D11).
    pub notes: Option<PartData>,
}

/// What `loudness.measure` measures of a project.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Job {
    pub bpm: f64,
    pub parts: Vec<(String, PartData)>,
    pub tracks: Vec<Track>,
}

/// A measured channel: LUFS, None for silence.
#[derive(Debug, Clone, PartialEq)]
pub struct Measured {
    pub parts: Vec<(String, Option<f64>)>,
    pub tracks: Vec<(String, Option<f64>)>,
    /// Clips that could not be read: (track, clip, why). Their tracks are
    /// measured from the others.
    pub errors: Vec<ClipError>,
}

impl Job {
    /// Measures everything (slow: hold no lock), a part or a track at a
    /// time on each of a few threads: one core is left to the audio
    /// thread.
    pub fn run(&self) -> Measured {
        let tasks = self.parts.len() + self.tracks.len();
        let workers = std::thread::available_parallelism()
            .map_or(1, |n| n.get().saturating_sub(1))
            .clamp(1, tasks.max(1));
        let next = AtomicUsize::new(0);
        let mut done: Vec<Option<(Option<f64>, Vec<ClipError>)>> = vec![None; tasks];
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|_| {
                    scope.spawn(|| {
                        let mut out = Vec::new();
                        loop {
                            let i = next.fetch_add(1, Ordering::Relaxed);
                            if i >= tasks {
                                break out;
                            }
                            out.push((i, self.measure(i)));
                        }
                    })
                })
                .collect();
            for h in handles {
                // A worker that panicked leaves its channels unmeasured.
                for (i, measured) in h.join().unwrap_or_default() {
                    done[i] = Some(measured);
                }
            }
        });
        let mut done = done.into_iter();
        let mut errors = Vec::new();
        let mut take = |id: &String, done: Option<(Option<f64>, Vec<ClipError>)>| {
            let (loudness, mut failed) = done.unwrap_or_default();
            errors.append(&mut failed);
            (id.clone(), loudness)
        };
        let parts = self
            .parts
            .iter()
            .map(|(id, _)| take(id, done.next().flatten()))
            .collect();
        let tracks = self
            .tracks
            .iter()
            .map(|track| take(&track.id, done.next().flatten()))
            .collect();
        Measured {
            parts,
            tracks,
            errors,
        }
    }

    /// Task `i`: the parts, then the tracks.
    fn measure(&self, i: usize) -> (Option<f64>, Vec<ClipError>) {
        let mut cells = Cells::default();
        if let Some((_, part)) = self.parts.get(i) {
            render_part(part, self.bpm, &mut cells);
            return (cells.integrated(), Vec::new());
        }
        let track = &self.tracks[i - self.parts.len()];
        if let Some(notes) = &track.notes {
            render_part(notes, self.bpm, &mut cells);
        }
        let errors = track
            .clips
            .iter()
            .filter_map(|(clip, source)| {
                let read = read_clip(source, self.bpm, &mut cells);
                read.err().map(|why| (track.id.clone(), clip.clone(), why))
            })
            .collect();
        (cells.integrated(), errors)
    }
}

/// A clip that could not be read: (track, clip, why).
pub type ClipError = (String, String, String);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clip::Curve;
    use crate::mix::Note;
    use crate::synth::Instrument;
    use crate::wav;
    use std::f64::consts::TAU;
    use std::path::PathBuf;

    fn sine(cells: &mut Cells, start: f64, seconds: f64, amplitude: f64, both: bool) {
        let rate = 48_000.0;
        let mut feed = cells.feed(start, rate, 1.0);
        for i in 0..(seconds * rate) as usize {
            let v = (amplitude * (TAU * 997.0 * i as f64 / rate).sin()) as f32;
            feed.push(v, if both { v } else { 0.0 });
        }
    }

    fn close(a: f64, b: f64, within: f64) {
        assert!((a - b).abs() <= within, "{a} is not {b} ± {within}");
    }

    #[test]
    fn a_full_scale_sine_in_one_channel_is_minus_three_lufs() {
        // BS.1770: a 0 dBFS 997 Hz sine in one channel reads −3.01 LUFS.
        let mut cells = Cells::default();
        sine(&mut cells, 0.0, 5.0, 1.0, false);
        close(cells.integrated().unwrap(), -3.01, 0.05);
        // On both sides, 3 dB more.
        let mut both = Cells::default();
        sine(&mut both, 0.0, 5.0, 1.0, true);
        close(both.integrated().unwrap(), 0.0, 0.05);
    }

    #[test]
    fn silence_and_quiet_stretches_are_gated_out() {
        assert_eq!(Cells::default().integrated(), None);
        let mut silent = Cells::default();
        sine(&mut silent, 0.0, 2.0, 0.0, true);
        assert_eq!(silent.integrated(), None);
        // −20 dBFS for 10 s with 20 s of silence and 10 s of −50 dBFS (more
        // than 10 LU quieter): only the loud part counts.
        let mut gated = Cells::default();
        sine(&mut gated, 0.0, 10.0, 0.1, true);
        sine(&mut gated, 30.0, 10.0, 0.003_16, true);
        close(gated.integrated().unwrap(), -20.0, 0.1);
    }

    #[test]
    fn skipped_silence_still_counts_the_filters_ring_on_both_sides() {
        let rate = 48_000.0;
        let burst = |feed: &mut Feed<'_>| {
            for i in 0..4_800 {
                feed.push_both(if i % 2 == 0 { 0.9 } else { -0.9 });
            }
        };
        let mut skipped = Cells::default();
        let mut feed = skipped.feed(0.0, rate, 1.0);
        burst(&mut feed);
        feed.skip_to(48_000 * 30);
        assert_eq!(feed.frame, 48_000 * 30);
        let mut pushed = Cells::default();
        let mut feed = pushed.feed(0.0, rate, 1.0);
        burst(&mut feed);
        for _ in 4_800..48_000 * 30 {
            feed.push_both(0.0);
        }
        let n = skipped.0.len();
        assert!(n < 300, "the silence is not pushed: {n} cells");
        assert_eq!(skipped.0[..], pushed.0[..n]);
        assert!(pushed.0[n..].iter().all(|z| *z == 0.0));
        // Nothing rings at first: nothing is pushed.
        let mut quiet = Cells::default();
        quiet.feed(0.0, rate, 1.0).skip_to(1_000_000);
        assert!(quiet.0.is_empty());
    }

    #[test]
    fn samples_that_are_not_numbers_count_as_silence() {
        let mut cells = Cells::default();
        sine(&mut cells, 0.0, 4.0, 0.5, true);
        let alone = cells.integrated().unwrap();
        let mut feed = cells.feed(1.0, 48_000.0, 1.0);
        for _ in 0..48_000 {
            feed.push(f32::NAN, f32::INFINITY);
            feed.push_both(f32::NEG_INFINITY);
        }
        assert_eq!(cells.integrated(), Some(alone));
    }

    #[test]
    fn a_source_shorter_than_a_block_is_measured_over_one_block() {
        let mut cells = Cells::default();
        sine(&mut cells, 0.0, 0.2, 1.0, true);
        // Half of a 400 ms block: 3 dB under.
        close(cells.integrated().unwrap(), -3.0, 0.2);
    }

    #[test]
    fn overlapping_sources_add_their_powers_and_keep_their_places() {
        let mut one = Cells::default();
        sine(&mut one, 1.0, 4.0, 0.5, true);
        let alone = one.integrated().unwrap();
        // The same again at the same place: twice the power.
        sine(&mut one, 1.0, 4.0, 0.5, true);
        close(one.integrated().unwrap(), alone + 3.01, 0.05);
        assert_eq!(one.0.iter().take(10).filter(|z| **z != 0.0).count(), 0);
        assert!(one.0[10] > 0.0);
    }

    #[test]
    fn a_rate_of_its_own_measures_the_same() {
        let mut a = Cells::default();
        sine(&mut a, 0.0, 4.0, 0.25, true);
        let mut b = Cells::default();
        let rate = 44_100.0;
        let mut feed = b.feed(0.0, rate, 1.0);
        for i in 0..(4.0 * rate) as usize {
            let v = (0.25 * (TAU * 997.0 * i as f64 / rate).sin()) as f32;
            feed.push(v, v);
        }
        close(a.integrated().unwrap(), b.integrated().unwrap(), 0.05);
    }

    fn notes(instrument: Instrument, keys: &[(u64, u8)], velocity: u8) -> PartData {
        PartData {
            instrument,
            notes: keys
                .iter()
                .map(|&(tick, key)| Note {
                    tick,
                    ticks: 480,
                    key,
                    velocity,
                })
                .collect(),
        }
    }

    #[test]
    fn a_part_is_measured_as_the_synth_plays_it() {
        let q = u64::from(TICKS_PER_QUARTER);
        let bass: Vec<_> = (0..32).map(|i| (i * q, 40)).collect();
        let loud = notes(Instrument::Bass, &bass, 120);
        let quiet = notes(Instrument::Bass, &bass, 40);
        let mut a = Cells::default();
        render_part(&loud, 120.0, &mut a);
        let mut b = Cells::default();
        render_part(&quiet, 120.0, &mut b);
        let (a, b) = (a.integrated().unwrap(), b.integrated().unwrap());
        assert!((-40.0..-3.0).contains(&a), "{a}");
        // Velocity ^1.5: 3^1.5 in amplitude ≈ 14.3 dB.
        close(a - b, 14.3, 0.5);
        // Nothing to play: silence.
        let mut none = Cells::default();
        render_part(&notes(Instrument::Lead, &[], 100), 120.0, &mut none);
        assert_eq!(none.integrated(), None);
    }

    #[test]
    fn a_part_far_into_the_song_skips_the_silence_before_it() {
        let q = u64::from(TICKS_PER_QUARTER);
        // Bar 600 at 120 bpm: 20 minutes in.
        let late: Vec<_> = (0..8).map(|i| (2400 * q + i * q, 60)).collect();
        let mut cells = Cells::default();
        let started = std::time::Instant::now();
        render_part(&notes(Instrument::Lead, &late, 100), 120.0, &mut cells);
        assert!(started.elapsed().as_secs_f64() < 2.0);
        assert!(cells.integrated().is_some());
        // Its cells start where it plays.
        let first = cells.0.iter().position(|z| *z != 0.0).unwrap();
        close(first as f64 * CELL_SECONDS, 1200.0, 0.11);
    }

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ice-measure-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn clips_are_read_in_their_range_at_their_gain() {
        let dir = temp();
        let rate = 44_100u32;
        // Mono: 2 s of a −6 dBFS sine, then 2 s of a full-scale one.
        let samples: Vec<f32> = (0..rate as usize * 4)
            .map(|i| {
                let a = if i < rate as usize * 2 { 0.5 } else { 1.0 };
                (a * (TAU * 997.0 * i as f64 / f64::from(rate)).sin()) as f32
            })
            .collect();
        let path = dir.join("take.wav");
        let mut file = std::fs::File::create(&path).unwrap();
        wav::write_f32(&mut file, rate, 1, &samples).unwrap();
        let clip = |start: u64, gain: f32| ClipSource {
            range: Range {
                path: path.clone(),
                start,
                len: u64::from(rate) * 2,
                reverse: false,
            },
            tick: 0,
            gain,
            edges: (Edge::Plain, Edge::Plain),
        };
        let measure = |c: ClipSource| {
            let mut cells = Cells::default();
            read_clip(&c, 120.0, &mut cells).unwrap();
            cells.integrated().unwrap()
        };
        // Mono on both sides: a full-scale sine reads 0 LUFS.
        close(measure(clip(u64::from(rate) * 2, 1.0)), 0.0, 0.1);
        close(measure(clip(0, 1.0)), -6.02, 0.1);
        close(measure(clip(0, 0.5)), -12.04, 0.1);
        // Past the file's end: what it has.
        let mut long = clip(u64::from(rate) * 3, 1.0);
        long.range.len = u64::from(rate) * 10;
        close(measure(long), 0.0, 0.2);
        // Backwards the quiet half comes last, and a fade counts.
        let mut whole = clip(0, 1.0);
        whole.range.len = u64::from(rate) * 4;
        let powers = |c: &ClipSource| {
            let mut cells = Cells::default();
            read_clip(c, 120.0, &mut cells).unwrap();
            (cells.0[5], cells.0[35])
        };
        let (first, last) = powers(&whole);
        whole.range.reverse = true;
        let (first_back, last_back) = powers(&whole);
        close(first_back / last, 1.0, 0.01);
        close(last_back / first, 1.0, 0.01);
        whole.edges.0 = Edge::Fade {
            frames: u64::from(rate) * 2,
            curve: Curve::Line,
        };
        let (faded, _) = powers(&whole);
        close((faded / first_back).sqrt(), 0.55 / 2.0, 0.02);
        // A job says which clips it could not read, and measures the rest.
        let job = Job {
            bpm: 120.0,
            parts: Vec::new(),
            tracks: vec![
                Track {
                    id: "vox".into(),
                    clips: vec![
                        ("c1".into(), clip(0, 1.0)),
                        (
                            "c2".into(),
                            ClipSource {
                                range: Range {
                                    path: dir.join("missing.wav"),
                                    ..clip(0, 1.0).range
                                },
                                ..clip(0, 1.0)
                            },
                        ),
                    ],
                    notes: None,
                },
                Track {
                    id: "empty".into(),
                    ..Track::default()
                },
                Track {
                    id: "bass".into(),
                    notes: Some(notes(Instrument::Bass, &[(0, 40), (960, 43)], 100)),
                    ..Track::default()
                },
            ],
        };
        let measured = job.run();
        close(measured.tracks[0].1.unwrap(), -6.02, 0.1);
        assert_eq!(measured.tracks[1], ("empty".into(), None));
        // A MIDI track measures as a part of the same notes.
        let part = Job {
            bpm: 120.0,
            parts: vec![("bass".into(), job.tracks[2].notes.clone().unwrap())],
            ..Job::default()
        };
        assert!(measured.tracks[2].1.is_some());
        assert_eq!(measured.tracks[2], part.run().parts[0]);
        assert_eq!(measured.errors.len(), 1);
        assert_eq!(measured.errors[0].1, "c2");
        assert!(measured.errors[0].2.contains("missing.wav"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
