//! Latency compensation (D7-3c, docs/mix-design.md §7): how long each
//! place of the mix must wait so every path is as late as the latest one.
//! Platform-free; the server gives it what each chain runs and sends the
//! answer to the audio thread as [`crate::mix::Delay`]s.
//!
//! A project's paths: a channel (a part's or a track's) → its fader → the
//! bus, and through its sends → a return → the bus; then the bus's inserts.
//! With `A` the latest channel's latency (every insert of its chain, a
//! bypassed or stopped one too, so turning one off moves nothing), `R` the
//! latest return's and `B` the bus's:
//!
//! - a channel waits `A − active` (its inserts that run give the rest), so
//!   what it sends to the returns is in time;
//! - what goes straight into the bus waits `A`, then the channels' sum
//!   waits `R` before the returns come in;
//! - a return waits `R − active`, the bus `B − active`;
//! - the project is `A + R + B` late; each bus also waits for the latest
//!   project (`T`), and the click waits `T`, so it sounds with the song.
//!
//! Only the projects of one deck line up (#240): a song loaded on the other
//! deck never moves the one that plays, so each deck has its own `T`.

use std::collections::BTreeMap;

use crate::mix::{BUS_CHAIN, DECKS, DelayAt, FIRST_RETURN, MAX_CHANNELS, MAX_PROJECTS};

/// A chain's latency in frames: every insert that loaded (`full`) and the
/// ones that run (`active`: not bypassed, not stopped).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ChainLatency {
    pub full: u64,
    pub active: u64,
}

/// One project's chains ([`BUS_CHAIN`] = the bus) and which channels can
/// sound (`present`, one bit each; only these get a delay).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectLatency {
    pub chains: [ChainLatency; MAX_CHANNELS + 1],
    pub present: u64,
}

impl Default for ProjectLatency {
    fn default() -> Self {
        Self {
            chains: [ChainLatency::default(); MAX_CHANNELS + 1],
            present: 0,
        }
    }
}

impl ProjectLatency {
    /// How late the project's sound is: its latest channel, its latest
    /// return and its bus.
    pub fn total(&self) -> u64 {
        let (a, r) = self.channels_and_returns();
        a + r + self.chains[BUS_CHAIN].full
    }

    /// How late the channels come out of their faders, and how much later
    /// the returns.
    pub fn channels_and_returns(&self) -> (u64, u64) {
        let latest = |range: std::ops::Range<usize>| {
            range
                .filter(|c| self.present & (1 << c) != 0)
                .map(|c| self.chains[c].full)
                .max()
                .unwrap_or(0)
        };
        (latest(0..FIRST_RETURN), latest(FIRST_RETURN..MAX_CHANNELS))
    }
}

/// The delays (frames, none of 0) for the projects that are on, and how
/// late each deck's song is (`T`, its click's delay). `deck_of` = the deck
/// each project is on. Each delay is at most `cap`; `T` is not, as a song
/// may be later than that with no single delay so long.
pub fn plan(
    projects: &[Option<ProjectLatency>; MAX_PROJECTS],
    deck_of: &[usize; MAX_PROJECTS],
    cap: u64,
) -> (BTreeMap<DelayAt, u64>, [u64; DECKS]) {
    let mut latest = [0; DECKS];
    for (p, &deck) in projects.iter().zip(deck_of) {
        if let Some(p) = p {
            latest[deck] = p.total().max(latest[deck]);
        }
    }
    let mut out = BTreeMap::new();
    let mut put = |at: DelayAt, frames: u64| {
        if frames > 0 {
            out.insert(at, frames.min(cap));
        }
    };
    for (project, p) in projects.iter().enumerate() {
        let Some(p) = p else { continue };
        let (a, r) = p.channels_and_returns();
        for c in 0..MAX_CHANNELS {
            if p.present & (1 << c) == 0 {
                continue;
            }
            let wait = if c < FIRST_RETURN { a } else { r };
            put(
                DelayAt::Chain { project, chain: c },
                wait.saturating_sub(p.chains[c].active),
            );
        }
        put(DelayAt::Direct(project), a);
        put(DelayAt::Dry(project), r);
        let bus = p.chains[BUS_CHAIN];
        put(
            DelayAt::Chain {
                project,
                chain: BUS_CHAIN,
            },
            bus.full - bus.active.min(bus.full)
                + latest[deck_of[project]].saturating_sub(p.total()),
        );
    }
    for (deck, latest) in latest.into_iter().enumerate() {
        put(DelayAt::Click(deck), latest);
    }
    (out, latest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mix::{FIRST_TRACK, PART_CHANNELS};

    fn project() -> ProjectLatency {
        ProjectLatency::default()
    }

    fn chain(full: u64, active: u64) -> ChainLatency {
        ChainLatency { full, active }
    }

    #[test]
    fn no_latency_needs_no_delay() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut p = project();
        p.present = 0b111;
        projects[0] = Some(p);
        assert_eq!(
            plan(&projects, &[0; MAX_PROJECTS], 1 << 20),
            (BTreeMap::new(), [0; DECKS])
        );
    }

    #[test]
    fn every_path_waits_for_the_latest_one() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut p = project();
        let track = FIRST_TRACK;
        let ret = FIRST_RETURN;
        // Part 0: a 64-frame insert; part 1: nothing; a track: 100 frames
        // of which 30 are bypassed; a return: 50; the bus: 10.
        p.present = (1 << 0) | (1 << 1) | (1 << track) | (1 << ret);
        p.chains[0] = chain(64, 64);
        p.chains[track] = chain(100, 70);
        p.chains[ret] = chain(50, 50);
        p.chains[BUS_CHAIN] = chain(10, 10);
        // A channel that cannot sound gets nothing, whatever it holds.
        p.chains[PART_CHANNELS - 1] = chain(999, 999);
        projects[0] = Some(p);
        let (delays, late) = plan(&projects, &[0; MAX_PROJECTS], 1 << 20);
        assert_eq!(late, [100 + 50 + 10, 0]);
        let at = |chain| DelayAt::Chain { project: 0, chain };
        assert_eq!(
            delays,
            BTreeMap::from([
                (at(0), 36),
                (at(1), 100),
                (at(track), 30),
                (DelayAt::Direct(0), 100),
                (DelayAt::Dry(0), 50),
                (DelayAt::Click(0), 160),
            ])
        );
    }

    #[test]
    fn projects_line_up_and_a_bypassed_bus_insert_is_made_up() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut a = project();
        a.present = 1;
        a.chains[0] = chain(200, 200);
        let mut b = project();
        b.present = 1;
        b.chains[BUS_CHAIN] = chain(40, 0);
        projects[0] = Some(a);
        projects[3] = Some(b);
        let (delays, late) = plan(&projects, &[0; MAX_PROJECTS], 1 << 20);
        assert_eq!(late, [200, 0]);
        let bus = |project| DelayAt::Chain {
            project,
            chain: BUS_CHAIN,
        };
        assert_eq!(delays.get(&DelayAt::Direct(0)), Some(&200));
        assert_eq!(delays.get(&bus(0)), None);
        // Project 3: 40 of its own (bypassed) + 160 to meet project 0.
        assert_eq!(delays.get(&bus(3)), Some(&200));
        assert_eq!(delays.get(&DelayAt::Click(0)), Some(&200));
    }

    #[test]
    fn a_song_on_the_other_deck_moves_nothing() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut a = project();
        a.present = 1;
        a.chains[0] = chain(100, 100);
        projects[0] = Some(a);
        let alone = plan(&projects, &[0; MAX_PROJECTS], 1 << 20);
        let mut b = project();
        b.present = 1;
        b.chains[0] = chain(700, 700);
        projects[1] = Some(b);
        let mut deck_of = [0; MAX_PROJECTS];
        deck_of[1] = 1;
        let (delays, late) = plan(&projects, &deck_of, 1 << 20);
        assert_eq!(late, [100, 700]);
        for (at, frames) in &alone.0 {
            assert_eq!(delays.get(at), Some(frames));
        }
        assert_eq!(delays.get(&DelayAt::Click(1)), Some(&700));
    }

    #[test]
    fn a_song_may_be_later_than_the_longest_delay() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut p = project();
        p.present = 0b11 | (1 << FIRST_RETURN);
        p.chains[0] = chain(900, 900);
        p.chains[FIRST_RETURN] = chain(400, 400);
        p.chains[BUS_CHAIN] = chain(800, 800);
        projects[0] = Some(p);
        let (delays, late) = plan(&projects, &[0; MAX_PROJECTS], 1_000);
        assert_eq!(late, [2_100, 0]);
        assert_eq!(delays.get(&DelayAt::Direct(0)), Some(&900));
        assert_eq!(delays.get(&DelayAt::Dry(0)), Some(&400));
        assert_eq!(delays.get(&DelayAt::Click(0)), Some(&1_000));
    }

    #[test]
    fn a_delay_is_capped() {
        let mut projects: [Option<ProjectLatency>; MAX_PROJECTS] = Default::default();
        let mut p = project();
        p.present = 0b11;
        p.chains[0] = chain(5_000, 5_000);
        projects[0] = Some(p);
        let (delays, late) = plan(&projects, &[0; MAX_PROJECTS], 1_000);
        assert_eq!(late, [5_000, 0]);
        assert_eq!(
            delays.get(&DelayAt::Chain {
                project: 0,
                chain: 1
            }),
            Some(&1_000)
        );
    }
}
