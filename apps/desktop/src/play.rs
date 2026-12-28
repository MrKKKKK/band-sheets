//! What the visualizer hears (issue #315, docs/midi-visualizer-design.md
//! §3): one MIDI port at a time, read by the core's
//! [`band_sheets_core::play`] in the port's callback (`midi.rs`, which opens
//! the ports) and kept, numbered, until the page asks (a long poll like
//! `midi_next_action`, but asking takes nothing away). Nothing is kept while
//! nobody listens, so opening the window never replays old hits.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use band_sheets_core::play::{Kit, Played, Reader};
use serde::Serialize;

/// How long one `next` waits before it answers with nothing.
const POLL: Duration = Duration::from_secs(20);
/// A page that has not asked for this long is gone (longer than [`POLL`]).
const GONE: Duration = Duration::from_secs(30);
/// What waits for the page at most; the oldest give way.
const KEPT: usize = 4096;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Event {
    /// 1, 2, 3, … since listening began.
    pub seq: u64,
    /// When it came, in µs of the app's clock.
    pub at: u64,
    #[serde(flatten)]
    pub played: Played,
}

/// The answer to `next`.
#[derive(Debug, PartialEq, Serialize)]
pub struct Heard {
    /// Listening ended (or began anew): the page has to open again.
    pub closed: bool,
    pub events: Vec<Event>,
}

struct Listening {
    id: u64,
    device: String,
    reader: Reader,
    events: VecDeque<Event>,
    seq: u64,
    asked: Instant,
}

#[derive(Default)]
struct State {
    /// How often listening began: the last one's id.
    begun: u64,
    listening: Option<Listening>,
}

pub struct Play {
    epoch: Instant,
    state: Mutex<State>,
    changed: Condvar,
}

impl Play {
    pub fn new() -> Self {
        Self {
            epoch: Instant::now(),
            state: Mutex::default(),
            changed: Condvar::new(),
        }
    }

    /// Listens to `device` from now on (and no longer to another one);
    /// answers the number `next` asks with.
    pub fn open(&self, device: &str, reader: Reader) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.begun += 1;
        let id = state.begun;
        state.listening = Some(Listening {
            id,
            device: device.to_string(),
            reader,
            events: VecDeque::new(),
            seq: 0,
            asked: Instant::now(),
        });
        self.changed.notify_all();
        id
    }

    pub fn close(&self) {
        self.state.lock().unwrap().listening = None;
        self.changed.notify_all();
    }

    /// Ends the listening `listen`, not one begun since.
    pub fn close_listen(&self, listen: u64) {
        let mut state = self.state.lock().unwrap();
        if state.listening.as_ref().is_some_and(|l| l.id == listen) {
            state.listening = None;
            self.changed.notify_all();
        }
    }

    /// The port `device` is gone: whoever listens to it has to open again.
    pub fn close_device(&self, device: &str) {
        let mut state = self.state.lock().unwrap();
        if state.listening.as_ref().is_some_and(|l| l.device == device) {
            state.listening = None;
            self.changed.notify_all();
        }
    }

    /// The kit of `device` was changed: its next hits are read with it.
    pub fn set_kit(&self, device: &str, kit: Kit) {
        let mut state = self.state.lock().unwrap();
        if let Some(l) = state.listening.as_mut().filter(|l| l.device == device) {
            l.reader.set_kit(kit);
        }
    }

    /// A message came in on `device` (called in the port's callback).
    pub fn received(&self, device: &str, bytes: &[u8]) {
        let mut state = self.state.lock().unwrap();
        let Some(l) = state.listening.as_mut().filter(|l| l.device == device) else {
            return;
        };
        if l.asked.elapsed() > GONE {
            state.listening = None;
            self.changed.notify_all();
            return;
        }
        // Taken under the lock, so the times never go back.
        let at = self.epoch.elapsed().as_micros() as u64;
        let Some(played) = l.reader.read(at, bytes) else {
            return;
        };
        l.seq += 1;
        if l.events.len() == KEPT {
            l.events.pop_front();
        }
        l.events.push_back(Event {
            seq: l.seq,
            at,
            played,
        });
        self.changed.notify_all();
    }

    /// Everything after the event `after` (0 = from the start), waiting up
    /// to [`POLL`] for some.
    pub fn next(&self, listen: u64, after: u64) -> Heard {
        self.next_within(listen, after, POLL)
    }

    fn next_within(&self, listen: u64, after: u64, wait: Duration) -> Heard {
        let until = Instant::now() + wait;
        let mut state = self.state.lock().unwrap();
        loop {
            // Nobody asked for long, or the PC slept while this waited: what
            // is on the page is stale.
            if state
                .listening
                .as_ref()
                .is_some_and(|l| l.asked.elapsed() > GONE)
            {
                state.listening = None;
                self.changed.notify_all();
            }
            let Some(l) = state.listening.as_mut().filter(|l| l.id == listen) else {
                return Heard {
                    closed: true,
                    events: Vec::new(),
                };
            };
            l.asked = Instant::now();
            // What the page has is done with.
            while l.events.front().is_some_and(|e| e.seq <= after) {
                l.events.pop_front();
            }
            let left = until.saturating_duration_since(Instant::now());
            if !l.events.is_empty() || left.is_zero() {
                return Heard {
                    closed: false,
                    events: l.events.iter().cloned().collect(),
                };
            }
            state = self.changed.wait_timeout(state, left).unwrap().0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use band_sheets_core::play::{Kits, PlayedAs};
    use std::sync::Arc;
    use std::thread;

    fn open(play: &Play, device: &str, played_as: PlayedAs) -> u64 {
        play.open(device, Reader::new(played_as, device, &Kits::default()))
    }

    const SHORT: Duration = Duration::from_millis(10);

    fn velocities(heard: &Heard) -> Vec<(u64, u8)> {
        let velocity = |e: &Event| match e.played {
            Played::Hit { velocity, .. } => (e.seq, velocity),
            ref other => panic!("{other:?}"),
        };
        heard.events.iter().map(velocity).collect()
    }

    #[test]
    fn the_page_gets_what_came_after_what_it_has() {
        let play = Play::new();
        // Nobody listens yet.
        play.received("aD5", &[0x90, 36, 1]);
        let listen = open(&play, "aD5", PlayedAs::Drums);
        play.received("aD5", &[0x90, 36, 2]);
        play.received("UM-ONE", &[0x90, 60, 3]); // another port
        play.received("aD5", &[0x80, 36, 0]); // says nothing
        play.received("aD5", &[0x91, 38, 4]);
        let heard = play.next_within(listen, 0, SHORT);
        assert_eq!(velocities(&heard), [(1, 2), (2, 4)]);
        assert!(heard.events[0].at <= heard.events[1].at);
        // Asked again (the answer was lost): the same.
        assert_eq!(play.next_within(listen, 0, SHORT), heard);
        assert_eq!(velocities(&play.next_within(listen, 1, SHORT)), [(2, 4)]);
        // Nothing more: not closed.
        let none = play.next_within(listen, 2, SHORT);
        assert!(!none.closed && none.events.is_empty());
        let json = serde_json::to_value(&heard.events[0]).unwrap();
        assert_eq!(
            (&json["seq"], &json["type"], &json["pad"]),
            (&1.into(), &"hit".into(), &"kick".into())
        );
    }

    #[test]
    fn a_waiting_page_hears_a_hit_and_an_end_at_once() {
        let play = Arc::new(Play::new());
        let listen = open(&play, "aD5", PlayedAs::Drums);
        let wait = |after| {
            let play = Arc::clone(&play);
            thread::spawn(move || play.next(listen, after))
        };
        let began = Instant::now();
        let waiting = wait(0);
        thread::sleep(SHORT);
        play.received("aD5", &[0x90, 36, 90]);
        assert_eq!(velocities(&waiting.join().unwrap()), [(1, 90)]);
        // Another view opens: the old wait ends, and stays ended.
        let waiting = wait(1);
        thread::sleep(SHORT);
        let keys = open(&play, "UM-ONE", PlayedAs::Keys);
        assert!(waiting.join().unwrap().closed);
        assert!(play.next(listen, 1).closed);
        assert!(!play.next_within(keys, 0, SHORT).closed);
        play.close();
        assert!(play.next(keys, 0).closed);
        assert!(began.elapsed() < POLL);
    }

    #[test]
    fn a_page_that_is_gone_is_no_longer_listened_for() {
        let Some(long_ago) = Instant::now().checked_sub(GONE * 2) else {
            return; // the PC has only just started
        };
        for hit in [true, false] {
            let play = Play::new();
            let listen = open(&play, "aD5", PlayedAs::Drums);
            play.state.lock().unwrap().listening.as_mut().unwrap().asked = long_ago;
            if hit {
                play.received("aD5", &[0x90, 36, 90]);
                assert!(play.state.lock().unwrap().listening.is_none());
            }
            assert!(play.next_within(listen, 0, SHORT).closed);
        }
    }

    #[test]
    fn the_oldest_give_way() {
        let play = Play::new();
        let listen = open(&play, "aD5", PlayedAs::Drums);
        for _ in 0..KEPT + 5 {
            play.received("aD5", &[0x90, 36, 90]);
        }
        let heard = play.next_within(listen, 0, SHORT);
        assert_eq!(heard.events.len(), KEPT);
        assert_eq!(heard.events[0].seq, 6);
    }

    #[test]
    fn a_port_that_goes_away_ends_only_its_own_listening() {
        let play = Play::new();
        let listen = open(&play, "aD5", PlayedAs::Drums);
        play.close_device("UM-ONE");
        assert!(!play.next_within(listen, 0, SHORT).closed);
        play.close_device("aD5");
        assert!(play.next_within(listen, 0, SHORT).closed);
    }

    #[test]
    fn a_late_close_leaves_the_next_listening_alone() {
        let play = Play::new();
        let first = open(&play, "aD5", PlayedAs::Drums);
        let second = open(&play, "UM-ONE", PlayedAs::Drums);
        play.close_listen(first);
        assert!(!play.next_within(second, 0, SHORT).closed);
        play.close_listen(second);
        assert!(play.next_within(second, 0, SHORT).closed);
    }
}
