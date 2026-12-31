//! Editing a MIDI clip (issue #340, D11, docs/midi-design.md §3): what the
//! piano roll and the drum grid do to it, one [`Edit`] for one step of undo.
//! Notes keep a number of their own while the clip is open, so that what is
//! chosen stays chosen. Desktop only, like [`crate::midi_clip`].

use std::collections::{HashMap, HashSet};
use std::mem;

use serde::Deserialize;

use crate::midi_clip::{Change, Event, MidiClip, Note, RELEASE, TICKS_PER_QUARTER};
use crate::play::Kit;

const UNDOS: usize = 200;
/// The last tick a note can begin at in a [`MidiClip`].
const LAST: i64 = (1 << 28) - 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Held {
    id: u32,
    note: Note,
    /// The value of the kit's controller this hi-hat hit was played with: it
    /// goes where the hit goes (told only while it is on a hi-hat's key).
    /// None = none was: closed.
    opening: Option<u8>,
}

/// A note to put in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub struct NewNote {
    pub at: u32,
    pub len: u32,
    pub key: u8,
    pub velocity: u8,
}

/// One action. Ticks are the file's. A note that is not there (any more) is
/// passed over.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Edit {
    Add {
        notes: Vec<NewNote>,
    },
    Remove {
        ids: Vec<u32>,
    },
    /// All of them as far as the first one that would leave the clip or the
    /// keyboard.
    Move {
        ids: Vec<u32>,
        ticks: i64,
        keys: i32,
    },
    /// Their beginnings and ends, each by so much; a tick stays at least.
    Stretch {
        ids: Vec<u32>,
        start: i64,
        end: i64,
    },
    /// (id, 1–127) each.
    Velocity {
        values: Vec<(u32, u8)>,
    },
    /// Hits onto other pads: (id, its key) each, and all of them `ticks` on
    /// like `Move`.
    Keys {
        values: Vec<(u32, u8)>,
        ticks: i64,
    },
    /// How open the hi-hat is at a hit: (id, 0–1) each. Another pad's hit is
    /// passed over.
    Opening {
        values: Vec<(u32, f32)>,
    },
    /// Copies, moved like `Move`.
    Duplicate {
        ids: Vec<u32>,
        ticks: i64,
        keys: i32,
    },
    Quantize {
        /// Empty = every note of the clip.
        ids: Vec<u32>,
        #[serde(flatten)]
        grid: Grid,
    },
    Undo,
    Redo,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Grid {
    /// Ticks from line to line.
    pub grid: u32,
    /// How far towards its line a note goes, 0–100 %.
    pub strength: u8,
    /// Where the second line of each pair is, 50–75 % of the pair (50 =
    /// straight).
    pub swing: u8,
    /// Where the song's bars begin, in the file's ticks: each has lines of
    /// its own. In order; empty = one bar from 0.
    #[serde(default)]
    pub bars: Vec<i64>,
}

impl Grid {
    fn check(&self) -> bool {
        (1..=u32::from(TICKS_PER_QUARTER) * 16).contains(&self.grid)
            && self.strength <= 100
            && (50..=75).contains(&self.swing)
            && self.bars.is_sorted()
            && self.bars.iter().all(|bar| bar.unsigned_abs() <= 1 << 40)
    }

    /// Where a note at `at` goes, never out of `from..end`.
    fn place(&self, at: u32, from: u32, end: u32) -> u32 {
        let at = i64::from(at);
        let after = self.bars.partition_point(|bar| *bar <= at);
        let bar = match after {
            0 => self.bars.first().map_or(0, |_| i64::MIN),
            n => self.bars[n - 1],
        };
        let next = self.bars.get(after).copied();
        // Before the first bar that is known: lines counted back from it.
        let pair = i64::from(self.grid) * 2;
        let base = match (bar, next) {
            (i64::MIN, Some(next)) => next - (next - at).div_euclid(pair) * pair - pair,
            (i64::MIN, None) => 0,
            (bar, _) => bar + (at - bar).div_euclid(pair) * pair,
        };
        let swung = base + pair * i64::from(self.swing) / 100;
        let near = [Some(base), Some(swung), Some(base + pair), next]
            .into_iter()
            .flatten()
            .filter(|line| next.is_none_or(|next| *line <= next))
            .filter(|line| (i64::from(from)..i64::from(end)).contains(line))
            .min_by_key(|line| (line - at).abs());
        let Some(line) = near else {
            return at as u32;
        };
        let moved = (line - at) as f64 * f64::from(self.strength) / 100.0;
        (at + moved.round() as i64) as u32
    }
}

/// Why an edit was not done.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BadEdit;

impl std::fmt::Display for BadEdit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "not an edit of a MIDI clip")
    }
}

impl std::error::Error for BadEdit {}

/// A clip that is open for editing.
pub struct Editing {
    notes: Vec<Held>,
    /// The other messages, as they were recorded: no edit changes them.
    events: Vec<Event>,
    /// A drum track's.
    kit: Option<Kit>,
    /// The controller that says how open the hi-hat is, and its value before
    /// it was told.
    opening: Option<(u8, u8)>,
    /// The keys that are read with it.
    hats: Vec<u8>,
    /// The part of the file the clip shows.
    from: u32,
    end: u32,
    next: u32,
    undo: Vec<Vec<Held>>,
    redo: Vec<Vec<Held>>,
}

impl Editing {
    /// `from` and `len` = the clip's part of the file, `kit` = a drum
    /// track's.
    pub fn new(clip: &MidiClip, from: u32, len: u32, kit: Option<&Kit>) -> Self {
        let notes = (0..).zip(clip.notes()).map(|(id, note)| Held {
            id,
            note: *note,
            opening: None,
        });
        let notes: Vec<Held> = notes.collect();
        let mut editing = Self {
            next: notes.len() as u32,
            notes,
            events: clip.events().to_vec(),
            kit: None,
            opening: None,
            hats: Vec::new(),
            from,
            end: end(from, len),
            undo: Vec::new(),
            redo: Vec::new(),
        };
        editing.set_kit(kit);
        editing
    }

    /// Another kit reads it from now on (a note was assigned to a pad). A hit
    /// that is a hi-hat's now has the opening that was told before it.
    pub fn set_kit(&mut self, kit: Option<&Kit>) {
        if self.kit.as_ref() == kit {
            return;
        }
        let opening = kit.and_then(Kit::opening_controller);
        let asks = |key: &u8| opening.is_some() && kit.is_some_and(|kit| kit.asks_opening(*key));
        let hats: Vec<u8> = (0..0x80).filter(asks).collect();
        let same = self.opening == opening;
        for notes in [&mut self.notes]
            .into_iter()
            .chain(&mut self.undo)
            .chain(&mut self.redo)
        {
            let mut events = self.events.iter().peekable();
            let mut told = opening.map(|(_, before)| before);
            for held in notes {
                while let Some(e) = events.next_if(|e| e.at <= held.note.at) {
                    told = opening_of(e, opening).or(told);
                }
                // What it was given here, or carried along, stays.
                let kept = held.opening.filter(|_| same);
                let was = same && self.hats.contains(&held.note.key);
                held.opening = kept.or(told.filter(|_| !was && hats.contains(&held.note.key)));
            }
        }
        (self.kit, self.opening, self.hats) = (kit.cloned(), opening, hats);
    }

    /// The clip was trimmed meanwhile.
    pub fn set_range(&mut self, from: u32, len: u32) {
        (self.from, self.end) = (from, end(from, len));
    }

    /// Goes on from `clip`, which an app that died had come to: one step that
    /// can be undone.
    pub fn recover(&mut self, clip: &MidiClip, kit: Option<&Kit>) {
        let there = Self::new(clip, 0, 0, kit).notes.into_iter();
        let notes = there.map(|held| Held {
            id: self.fresh(),
            ..held
        });
        let notes = notes.collect();
        self.become_(notes);
    }

    /// By place; (id, note).
    pub fn notes(&self) -> impl Iterator<Item = (u32, &Note)> {
        self.notes.iter().map(|h| (h.id, &h.note))
    }

    /// How open (0–1) the hi-hat is at each of its hits; (id, opening).
    pub fn openings(&self) -> impl Iterator<Item = (u32, f32)> {
        let read = |h: &Held| Some((h.id, self.open(h)?));
        self.notes.iter().filter_map(read)
    }

    fn open(&self, held: &Held) -> Option<f32> {
        let told = held.opening.or(self.opening.map(|(_, before)| before));
        self.kit.as_ref()?.opening(held.note.key, told)
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// The clip as it is now. A hi-hat hit that is not where it was played
    /// gets its opening told again.
    pub fn clip(&self) -> MidiClip {
        let mut events = Vec::with_capacity(self.events.len());
        let mut played = self.events.iter().peekable();
        let mut told = self.opening.map(|(_, before)| before);
        for held in &self.notes {
            while let Some(e) = played.next_if(|e| e.at <= held.note.at) {
                told = opening_of(e, self.opening).or(told);
                events.push(*e);
            }
            if let Some((number, closed)) = self.opening
                && let value = held.opening.unwrap_or(closed)
                && told != Some(value)
                && self.hats.contains(&held.note.key)
            {
                told = Some(value);
                // In place of what was told right there.
                let there = events.iter().rposition(|e: &Event| {
                    e.at == held.note.at && opening_of(e, self.opening).is_some()
                });
                let channel = there.map_or(held.note.channel, |i| events.remove(i).channel);
                events.push(Event {
                    at: held.note.at,
                    channel,
                    change: Change::Control { number, value },
                });
            }
        }
        events.extend(played);
        MidiClip::new(self.notes.iter().map(|h| h.note).collect(), events)
    }

    /// Does it; the notes it made. Without an effect it is no step of undo.
    pub fn apply(&mut self, edit: &Edit) -> Result<Vec<u32>, BadEdit> {
        let mut notes = self.notes.clone();
        let chosen = |ids: &[u32]| ids.iter().copied().collect::<HashSet<u32>>();
        let mut made = Vec::new();
        let touched = match edit {
            Edit::Undo => {
                if let Some(was) = self.undo.pop() {
                    self.redo.push(mem::replace(&mut self.notes, was));
                }
                return Ok(made);
            }
            Edit::Redo => {
                if let Some(next) = self.redo.pop() {
                    self.undo.push(mem::replace(&mut self.notes, next));
                }
                return Ok(made);
            }
            Edit::Add { notes: new } => {
                let fits = |n: &NewNote| {
                    (self.from..self.end).contains(&n.at)
                        && i64::from(n.at) <= LAST
                        && n.len > 0
                        && n.key < 0x80
                        && (1..0x80).contains(&n.velocity)
                };
                if !new.iter().all(fits) {
                    return Err(BadEdit);
                }
                let channel = notes.first().map_or(0, |h| h.note.channel);
                for n in new {
                    made.push(self.fresh());
                    notes.push(Held {
                        id: self.next - 1,
                        note: Note {
                            at: n.at,
                            len: n.len,
                            channel,
                            key: n.key,
                            velocity: n.velocity,
                            release: RELEASE,
                        },
                        opening: None,
                    });
                }
                made.iter().copied().collect()
            }
            Edit::Remove { ids } => {
                let ids = chosen(ids);
                notes.retain(|h| !ids.contains(&h.id));
                HashSet::new()
            }
            Edit::Move { ids, ticks, keys } => {
                let ids = chosen(ids);
                let mut moved: Vec<_> = notes.iter_mut().filter(|h| ids.contains(&h.id)).collect();
                self.shift(&mut moved, *ticks, *keys);
                ids
            }
            Edit::Keys { values, ticks } => {
                if values.iter().any(|(_, key)| *key >= 0x80) {
                    return Err(BadEdit);
                }
                let values: HashMap<u32, u8> = values.iter().copied().collect();
                let there = |h: &&mut Held| values.contains_key(&h.id);
                let mut moved: Vec<_> = notes.iter_mut().filter(there).collect();
                self.shift(&mut moved, *ticks, 0);
                for h in moved {
                    h.note.key = values[&h.id];
                }
                values.into_keys().collect()
            }
            Edit::Opening { values } => {
                if values.iter().any(|(_, open)| !(0.0..=1.0).contains(open)) {
                    return Err(BadEdit);
                }
                let values: HashMap<u32, f32> = values.iter().copied().collect();
                for h in &mut notes {
                    let (Some(open), Some(kit)) = (values.get(&h.id), &self.kit) else {
                        continue;
                    };
                    let Some(now) = self.open(h) else { continue };
                    // The controller has steps of its own.
                    if (now - open).abs() < 0.005 {
                        continue;
                    }
                    if let Some(key) = kit.opened(h.note.key, *open) {
                        h.note.key = key;
                    } else {
                        h.opening = kit.opening_value(*open);
                    }
                }
                values.into_keys().collect()
            }
            Edit::Duplicate { ids, ticks, keys } => {
                let ids = chosen(ids);
                let mut copies: Vec<Held> = Vec::new();
                for h in notes.iter().filter(|h| ids.contains(&h.id)) {
                    made.push(self.fresh());
                    copies.push(Held {
                        id: self.next - 1,
                        ..*h
                    });
                }
                if !self.shift(&mut copies.iter_mut().collect::<Vec<_>>(), *ticks, *keys) {
                    // No room: they would only take the place of the others.
                    return Ok(Vec::new());
                }
                notes.extend(copies);
                made.iter().copied().collect()
            }
            Edit::Stretch { ids, start, end } => {
                let ids = chosen(ids);
                for Held { note, .. } in notes.iter_mut().filter(|h| ids.contains(&h.id)) {
                    let (at, ends) = (i64::from(note.at), i64::from(note.at) + i64::from(note.len));
                    let ends = ends.saturating_add(*end).clamp(at + 1, LAST + 1);
                    // One that begins outside of the clip goes no farther out.
                    let first = i64::from(self.from).min(at);
                    let last = (i64::from(self.end) - 1).max(at).min(ends - 1);
                    let at = at.saturating_add(*start).clamp(first, last);
                    (note.at, note.len) = (at as u32, (ends - at) as u32);
                }
                ids
            }
            Edit::Velocity { values } => {
                if values.iter().any(|(_, v)| !(1..0x80).contains(v)) {
                    return Err(BadEdit);
                }
                let values: HashMap<u32, u8> = values.iter().copied().collect();
                for h in &mut notes {
                    if let Some(v) = values.get(&h.id) {
                        h.note.velocity = *v;
                    }
                }
                values.into_keys().collect()
            }
            Edit::Quantize { ids, grid } => {
                if !grid.check() {
                    return Err(BadEdit);
                }
                let ids = chosen(ids);
                let mut moved = HashSet::new();
                for h in &mut notes {
                    let here = (self.from..self.end).contains(&h.note.at);
                    if here && (ids.is_empty() || ids.contains(&h.id)) {
                        h.note.at = grid.place(h.note.at, self.from, self.end);
                        moved.insert(h.id);
                    }
                }
                moved
            }
        };
        // One that got to the hi-hat here is closed, whatever becomes of the
        // kit later.
        if let Some((_, closed)) = self.opening {
            let hats = |h: &&mut Held| touched.contains(&h.id) && self.hats.contains(&h.note.key);
            for h in notes.iter_mut().filter(hats) {
                h.opening.get_or_insert(closed);
            }
        }
        self.become_(apart(notes, &touched));
        // One that begins where another made one does is gone already.
        made.retain(|id| self.notes.iter().any(|h| h.id == *id));
        Ok(made)
    }

    fn become_(&mut self, notes: Vec<Held>) {
        if notes == self.notes {
            return;
        }
        self.undo.push(mem::replace(&mut self.notes, notes));
        if self.undo.len() > UNDOS {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    fn fresh(&mut self) -> u32 {
        self.next += 1;
        self.next - 1
    }

    /// Together, so that they stay as far from each other as they are;
    /// whether there was room to move at all.
    fn shift(&self, notes: &mut [&mut Held], ticks: i64, keys: i32) -> bool {
        let places = || notes.iter().map(|h| i64::from(h.note.at));
        let pitches = || notes.iter().map(|h| i32::from(h.note.key));
        let (Some(first), Some(last), Some(low), Some(high)) = (
            places().min(),
            places().max(),
            pitches().min(),
            pitches().max(),
        ) else {
            return false;
        };
        // One that is out of the clip already goes no farther.
        let back = (i64::from(self.from) - first).min(0);
        let on = (i64::from(self.end) - 1 - last).max(0);
        let ticks = ticks.clamp(back, on);
        let keys = keys.clamp(-low, 0x7F - high);
        for h in notes {
            h.note.at = (i64::from(h.note.at) + ticks) as u32;
            h.note.key = (i32::from(h.note.key) + keys) as u8;
        }
        ticks != 0 || keys != 0
    }
}

/// Where a clip ends that shows `len` from `from`.
fn end(from: u32, len: u32) -> u32 {
    from.saturating_add(len).min(LAST as u32 + 1)
}

/// What `event` says of the hi-hat.
fn opening_of(event: &Event, opening: Option<(u8, u8)>) -> Option<u8> {
    match event.change {
        Change::Control { number, value } if opening.is_some_and(|(n, _)| n == number) => {
            Some(value)
        }
        _ => None,
    }
}

/// In order, two of one channel and key never together, as in a
/// [`MidiClip`]; but of two that begin together the one just edited stays.
fn apart(mut notes: Vec<Held>, touched: &HashSet<u32>) -> Vec<Held> {
    for Held { note, .. } in &mut notes {
        note.len = note.len.min(LAST as u32 + 1 - note.at);
    }
    notes.sort_by_key(|h| {
        let n = &h.note;
        let edited = touched.contains(&h.id);
        (n.channel, n.key, n.at, edited, n.velocity, n.len, h.id)
    });
    let mut out: Vec<Held> = Vec::with_capacity(notes.len());
    for held in notes {
        let note = held.note;
        if let Some(Held { note: last, .. }) = out.last_mut()
            && (last.channel, last.key) == (note.channel, note.key)
        {
            if last.at == note.at {
                out.pop();
            } else {
                last.len = last.len.min(note.at - last.at);
            }
        }
        out.push(held);
    }
    out.sort_by_key(|h| (h.note.at, h.note.channel, h.note.key));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(at: u32, len: u32, key: u8, velocity: u8) -> Note {
        Note {
            at,
            len,
            channel: 2,
            key,
            velocity,
            release: 30,
        }
    }

    fn open(notes: &[Note]) -> Editing {
        Editing::new(&MidiClip::new(notes.to_vec(), vec![]), 0, 3840, None)
    }

    /// (id, at, len, key, velocity) each.
    fn seen(e: &Editing) -> Vec<(u32, u32, u32, u8, u8)> {
        let notes = e.notes();
        notes
            .map(|(id, n)| (id, n.at, n.len, n.key, n.velocity))
            .collect()
    }

    fn edit(json: serde_json::Value) -> Edit {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn notes_are_put_in_changed_and_taken_out() {
        use serde_json::json;
        let mut e = open(&[note(0, 480, 60, 90), note(960, 480, 64, 80)]);
        let made = e
            .apply(&edit(json!({ "op": "add", "notes":
                [{ "at": 480, "len": 240, "key": 62, "velocity": 70 }] })))
            .unwrap();
        assert_eq!(made, [2]);
        assert_eq!(e.clip().notes()[1].channel, 2);
        e.apply(&edit(
            json!({ "op": "stretch", "ids": [2, 9], "start": 60, "end": -500 }),
        ))
        .unwrap();
        // The end first, so a note never turns round.
        assert_eq!(seen(&e)[1], (2, 480, 1, 62, 70));
        e.apply(&edit(
            json!({ "op": "velocity", "values": [[0, 1], [1, 127]] }),
        ))
        .unwrap();
        e.apply(&edit(json!({ "op": "remove", "ids": [2] })))
            .unwrap();
        let end = vec![(0, 0, 480, 60, 1), (1, 960, 480, 64, 127)];
        assert_eq!(seen(&e), end);

        // Back to the beginning, and all of it again with the same numbers.
        for _ in 0..5 {
            e.apply(&Edit::Undo).unwrap();
        }
        assert_eq!(seen(&e), [(0, 0, 480, 60, 90), (1, 960, 480, 64, 80)]);
        assert!(!e.can_undo() && e.can_redo());
        for _ in 0..5 {
            e.apply(&Edit::Redo).unwrap();
        }
        assert_eq!(seen(&e), end);
        assert!(e.can_undo() && !e.can_redo());

        // No effect, no step; what cannot be is refused whole.
        e.apply(&Edit::Undo).unwrap();
        e.apply(&edit(
            json!({ "op": "move", "ids": [0], "ticks": -10, "keys": 0 }),
        ))
        .unwrap();
        assert!(e.can_redo());
        let before = seen(&e);
        for bad in [
            json!({ "op": "velocity", "values": [[0, 5], [1, 0]] }),
            json!({ "op": "add", "notes": [{ "at": 3840, "len": 1, "key": 1, "velocity": 1 }] }),
            json!({ "op": "quantize", "ids": [], "grid": 0, "strength": 100, "swing": 50 }),
            json!({ "op": "quantize", "ids": [], "grid": 240, "strength": 100, "swing": 50,
                "bars": [i64::MIN + 1] }),
        ] {
            assert_eq!(e.apply(&edit(bad)), Err(BadEdit));
        }
        assert_eq!(seen(&e), before);
    }

    #[test]
    fn notes_move_together_and_stay_in_the_clip() {
        let clip = MidiClip::new(
            vec![
                note(100, 50, 50, 90),
                note(960, 480, 60, 90),
                note(1920, 480, 125, 90),
            ],
            vec![],
        );
        // The clip shows the second and third quarter of the bar.
        let mut e = Editing::new(&clip, 960, 1920, None);
        let ids = vec![1, 2];
        let (up, back) = ((10, 5), (-50, 0));
        for (ticks, keys) in [up, back] {
            let ids = ids.clone();
            e.apply(&Edit::Move { ids, ticks, keys }).unwrap();
        }
        assert_eq!(
            seen(&e)[1..],
            [(1, 960, 480, 62, 90), (2, 1920, 480, 127, 90)]
        );
        // Copies as far as there is room.
        let made = e.apply(&Edit::Duplicate {
            ids,
            ticks: 5000,
            keys: -2,
        });
        assert_eq!(made, Ok(vec![3, 4]));
        assert_eq!(
            seen(&e)[2..],
            [
                (3, 1919, 480, 60, 90),
                (2, 1920, 480, 127, 90),
                (4, 2879, 480, 125, 90)
            ]
        );
    }

    #[test]
    fn the_ends_of_the_clip_and_of_the_file_hold() {
        // Over the clip's end: its beginning stays in the clip.
        let mut e = open(&[note(3000, 2000, 60, 90)]);
        let ids = vec![0];
        e.apply(&Edit::Stretch {
            ids: ids.clone(),
            start: 1500,
            end: 0,
        })
        .unwrap();
        assert_eq!(seen(&e), [(0, 3839, 1161, 60, 90)]);
        // No room for a copy: nothing happens.
        e.apply(&Edit::Undo).unwrap();
        let far = open(&[note(3839, 1, 127, 90)]);
        for (e, ticks, keys) in [(&mut e, 0, 0), (&mut { far }, 5, 5)] {
            let before = (seen(e), e.can_undo());
            let ids = ids.clone();
            assert_eq!(e.apply(&Edit::Duplicate { ids, ticks, keys }), Ok(vec![]));
            assert_eq!((seen(e), e.can_undo()), before);
        }

        // The last tick there is, with every number as far as it goes.
        let last = LAST as u32;
        let clip = MidiClip::new(vec![note(last - 3, 100, 60, 90)], vec![]);
        let mut e = Editing::new(&clip, 0, u32::MAX, None);
        let grid = Grid {
            grid: 16,
            strength: 100,
            swing: 50,
            bars: vec![],
        };
        for edit in [
            Edit::Quantize { ids: vec![], grid },
            Edit::Move {
                ids: ids.clone(),
                ticks: i64::MAX,
                keys: i32::MAX,
            },
            Edit::Stretch {
                ids: ids.clone(),
                start: i64::MAX,
                end: i64::MAX,
            },
            Edit::Stretch {
                ids,
                start: i64::MIN,
                end: i64::MIN,
            },
        ] {
            e.apply(&edit).unwrap();
            let (clip, seen) = (e.clip(), seen(&e)[0]);
            assert_eq!((clip.notes()[0].at, clip.notes()[0].len), (seen.1, seen.2));
        }
    }

    #[test]
    fn an_edited_note_takes_the_place_of_another() {
        let mut e = open(&[note(0, 960, 60, 127), note(960, 480, 60, 20)]);
        e.apply(&Edit::Move {
            ids: vec![1],
            ticks: -960,
            keys: 0,
        })
        .unwrap();
        assert_eq!(seen(&e), [(1, 0, 480, 60, 20)]);
        // The file agrees.
        assert_eq!(e.clip().notes().len(), 1);
        e.apply(&Edit::Undo).unwrap();
        e.apply(&Edit::Move {
            ids: vec![1],
            ticks: -480,
            keys: 0,
        })
        .unwrap();
        assert_eq!(seen(&e), [(0, 0, 480, 60, 127), (1, 480, 480, 60, 20)]);
    }

    #[test]
    fn quantizing_goes_by_the_songs_bars() {
        let grid = |grid, strength, swing, bars: &[i64]| Grid {
            grid,
            strength,
            swing,
            bars: bars.to_vec(),
        };
        let place = |g: &Grid, at| g.place(at, 0, 10_000);
        let straight = grid(240, 100, 50, &[]);
        assert_eq!(
            [0, 119, 121, 470, 700].map(|at| place(&straight, at)),
            [0, 0, 240, 480, 720]
        );
        let half = grid(240, 50, 50, &[]);
        assert_eq!([100, 200].map(|at| place(&half, at)), [50, 220]);
        let swung = grid(240, 100, 66, &[]);
        assert_eq!([240, 310, 420].map(|at| place(&swung, at)), [316, 316, 480]);
        // Quarters in a bar of 7/8, which begins before the file.
        let odd = grid(960, 100, 50, &[-960, 2400, 5760]);
        assert_eq!(
            [900, 2000, 2300, 3300].map(|at| place(&odd, at)),
            [960, 1920, 2400, 3360]
        );
        // Before the first bar: back from it.
        let early = grid(240, 100, 50, &[1000]);
        assert_eq!(
            [500, 990, 1100].map(|at| place(&early, at)),
            [520, 1000, 1000]
        );
        // The line after the last note is the next clip's.
        assert_eq!(straight.place(950, 0, 960), 720);

        let mut e = open(&[note(10, 100, 60, 90), note(250, 100, 60, 90)]);
        let ids = vec![1];
        let grid = grid(240, 100, 50, &[]);
        e.apply(&Edit::Quantize {
            ids,
            grid: grid.clone(),
        })
        .unwrap();
        assert_eq!(seen(&e)[0].1, 10);
        assert_eq!(seen(&e)[1].1, 240);
        e.apply(&Edit::Quantize { ids: vec![], grid }).unwrap();
        assert_eq!(seen(&e)[0].1, 0);
    }

    #[test]
    fn hits_go_to_other_pads_and_the_hi_hat_is_opened() {
        let ad5 = Kit::ad5();
        let told = |at, value| Event {
            at,
            channel: 2,
            change: Change::Control { number: 1, value },
        };
        let hits = vec![
            note(0, 10, 46, 90),
            note(480, 10, 46, 90),
            note(960, 10, 38, 90),
            note(1440, 10, 31, 90),
        ];
        let clip = MidiClip::new(hits, vec![told(0, 127), told(1200, 32)]);
        let mut e = Editing::new(&clip, 0, 3840, Some(&ad5));
        let open = |e: &Editing| e.openings().collect::<Vec<_>>();
        let sounds = |e: &Editing, kit: &Kit| {
            let sound = crate::midi_clip::Sound::Drums(kit);
            let hits = e.clip().sounding(&sound);
            hits.iter().map(|h| (h.at, h.key)).collect::<Vec<_>>()
        };
        assert_eq!(open(&e), [(0, 0.0), (1, 0.0)]);
        // The first one only: the second stays closed. No other pad's.
        e.apply(&Edit::Opening {
            values: vec![(0, 1.0), (2, 1.0)],
        })
        .unwrap();
        assert_eq!(open(&e), [(0, 1.0), (1, 0.0)]);
        assert_eq!(sounds(&e, &ad5), [(0, 46), (480, 42), (960, 38)]);
        let again = Editing::new(&e.clip(), 0, 3840, Some(&ad5));
        assert_eq!(open(&again), [(0, 1.0), (1, 0.0)]);
        // The same once more is no step.
        e.apply(&Edit::Opening {
            values: vec![(0, 1.0)],
        })
        .unwrap();
        e.apply(&Edit::Undo).unwrap();
        assert_eq!(e.clip(), clip);
        assert!(!e.can_undo());

        // The snare onto the hi-hat (closed there), the first to the snare.
        let onto = edit(serde_json::json!({ "op": "keys",
            "values": [[2, 46], [0, 38]], "ticks": 480 }));
        e.apply(&onto).unwrap();
        assert_eq!(sounds(&e, &ad5), [(480, 38), (480, 42), (1440, 42)]);
        e.apply(&Edit::Undo).unwrap();

        // Put in behind an open one: closed.
        e.apply(&edit(serde_json::json!({ "op": "add", "notes":
            [{ "at": 1920, "len": 60, "key": 46, "velocity": 90 }] })))
            .unwrap();
        assert_eq!(open(&e).last(), Some(&(4, 0.0)));
        assert_eq!(sounds(&e, &ad5).last(), Some(&(1920, 42)));

        // Half open sounds open; told once, in place of the old value.
        e.apply(&Edit::Opening {
            values: vec![(0, 0.5)],
        })
        .unwrap();
        assert_eq!(sounds(&e, &ad5)[0], (0, 46));
        assert_eq!(e.clip().events().iter().filter(|e| e.at == 0).count(), 1);
        e.apply(&Edit::Undo).unwrap();
        // The pedal says nothing of the opening.
        let events = e.clip().events().len();
        e.apply(&edit(serde_json::json!({ "op": "add", "notes":
            [{ "at": 1300, "len": 60, "key": 44, "velocity": 90 }] })))
            .unwrap();
        assert_eq!(e.clip().events().len(), events);
        e.apply(&Edit::Undo).unwrap();
        // Another pad's for a while: closed all the same.
        e.set_kit(Some(&Kit::from_text("ad5, 46=tom1")));
        assert_eq!(open(&e), []);
        e.set_kit(Some(&ad5));
        assert_eq!(open(&e).last(), Some(&(4, 0.0)));

        // Note 31 becomes the hi-hat's: as open as it was told.
        let kit = Kit::from_text("ad5, 31=hiHat.edge");
        e.set_kit(Some(&kit));
        assert_eq!(open(&e), [(0, 0.0), (1, 0.0), (3, 1.0), (4, 0.0)]);
        e.apply(&Edit::Undo).unwrap();
        assert_eq!(open(&e), [(0, 0.0), (1, 0.0), (3, 1.0)]);
        assert_eq!(e.clip(), clip);

        // General MIDI has a note for each; its pedal has no opening.
        let gm = Kit::gm();
        let clip = MidiClip::new(vec![note(0, 10, 42, 90), note(480, 10, 44, 90)], vec![]);
        let mut e = Editing::new(&clip, 0, 3840, Some(&gm));
        assert_eq!(open(&e), [(0, 0.0)]);
        e.apply(&Edit::Opening {
            values: vec![(0, 0.5), (1, 1.0)],
        })
        .unwrap();
        assert_eq!((seen(&e)[0].3, seen(&e)[1].3), (46, 44));
        assert_eq!(open(&e), [(0, 1.0)]);
        for bad in [
            serde_json::json!({ "op": "opening", "values": [[0, 1.5]] }),
            serde_json::json!({ "op": "keys", "values": [[0, 128]], "ticks": 0 }),
        ] {
            assert_eq!(e.apply(&edit(bad)), Err(BadEdit));
        }
    }

    #[test]
    fn a_hi_hat_hit_keeps_its_opening() {
        let kit = Kit::ad5();
        let told = |at, value| Event {
            at,
            channel: 2,
            change: Change::Control { number: 1, value },
        };
        // Closed, then open, each told just before it.
        let clip = MidiClip::new(
            vec![
                note(5, 10, 46, 90),
                note(500, 10, 46, 90),
                note(1000, 10, 38, 90),
            ],
            vec![told(0, 127), told(495, 32)],
        );
        let sound = crate::midi_clip::Sound::Drums(&kit);
        let keys = |e: &Editing| {
            let hits = e.clip().sounding(&sound);
            hits.iter().map(|h| (h.at, h.key)).collect::<Vec<_>>()
        };
        let mut e = Editing::new(&clip, 0, 3840, Some(&kit));
        assert_eq!(e.clip(), clip);
        assert_eq!(keys(&e), [(5, 42), (500, 46), (1000, 38)]);
        e.apply(&Edit::Quantize {
            ids: vec![],
            grid: Grid {
                grid: 480,
                strength: 100,
                swing: 50,
                bars: vec![],
            },
        })
        .unwrap();
        // Before the controller that told it.
        assert_eq!(keys(&e)[..2], [(0, 42), (480, 46)]);
        e.apply(&Edit::Duplicate {
            ids: vec![0],
            ticks: 1920,
            keys: 0,
        })
        .unwrap();
        assert_eq!(keys(&e).last(), Some(&(1920, 42)));

        // On another drum's key it says nothing of the hi-hat.
        let events = e.clip().events().len();
        e.apply(&Edit::Duplicate {
            ids: vec![1],
            ticks: 2400,
            keys: -8,
        })
        .unwrap();
        assert_eq!(e.clip().events().len(), events);
        e.apply(&Edit::Undo).unwrap();

        // Played before anything was told (closed), copied behind an open one.
        let first = MidiClip::new(
            vec![note(5, 10, 46, 90), note(500, 10, 46, 90)],
            vec![told(495, 32)],
        );
        let mut early = Editing::new(&first, 0, 3840, Some(&kit));
        assert_eq!(early.clip(), first);
        early
            .apply(&Edit::Duplicate {
                ids: vec![0],
                ticks: 955,
                keys: 0,
            })
            .unwrap();
        assert_eq!(keys(&early), [(5, 42), (500, 46), (960, 42)]);

        // An app that died had come to this: one step from the file.
        let came = e.clip();
        let mut again = Editing::new(&clip, 0, 3840, Some(&kit));
        again.recover(&came, Some(&kit));
        assert_eq!(keys(&again), keys(&e));
        again.apply(&Edit::Undo).unwrap();
        assert_eq!(again.clip(), clip);
        assert!(!again.can_undo());
    }
}
