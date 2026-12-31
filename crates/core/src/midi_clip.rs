//! What a MIDI clip holds (issue #340, D11, docs/midi-design.md §3): notes
//! and the other messages, in ticks from the clip's start. Kept as a
//! Standard MIDI File in `blobs/<sha256>.mid`; the same content always
//! gives the same bytes. Desktop only: not in the WebAssembly.

use std::collections::{BTreeMap, HashMap};

use midly::num::{u4, u7, u14, u15, u28};
use midly::{Format, Header, MidiMessage, PitchBend, Smf, Timing, TrackEvent, TrackEventKind};
use serde::{Deserialize, Serialize};

use crate::play::{Kit, Played, Reader, shocks};

/// As the engine's (`TICKS_PER_QUARTER`).
pub const TICKS_PER_QUARTER: u16 = 960;

/// A note played up to this much before the clip (a sixteenth) is its first.
const EARLY: i64 = TICKS_PER_QUARTER as i64 / 4;

/// In a loop, a note played up to this much before a pass begins (a 64th) is
/// that pass's first: a sixteenth would take the last one of the pattern.
const EARLY_PASS: i64 = TICKS_PER_QUARTER as i64 / 16;

/// The bend of a wheel at rest.
const NO_BEND: u16 = 0x2000;

/// The last tick a file can hold in one step.
const MAX_TICK: u32 = (1 << 28) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub at: u32,
    /// At least 1.
    pub len: u32,
    /// 0–15.
    pub channel: u8,
    pub key: u8,
    /// 1–127.
    pub velocity: u8,
    /// How fast the key was let go of.
    pub release: u8,
}

/// What a message that is no note says.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Change {
    Control {
        number: u8,
        value: u8,
    },
    Program {
        program: u8,
    },
    /// 0–16383, 8192 = none.
    Bend {
        value: u16,
    },
    /// One key's aftertouch.
    KeyPressure {
        key: u8,
        value: u8,
    },
    ChannelPressure {
        value: u8,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub at: u32,
    pub channel: u8,
    pub change: Change,
}

impl Event {
    /// Two events of one slot: the later value takes the earlier's place.
    fn slot(&self) -> (u8, u8, u8) {
        let (kind, number) = match self.change {
            Change::Control { number, .. } => (0, number),
            Change::Program { .. } => (1, 0),
            Change::Bend { .. } => (2, 0),
            Change::KeyPressure { key, .. } => (3, key),
            Change::ChannelPressure { .. } => (4, 0),
        };
        (self.channel, kind, number)
    }

    /// The message, status byte first (a program or a channel's pressure
    /// has no third byte: 0).
    fn bytes(&self) -> [u8; 3] {
        let [status, a, b] = match self.change {
            Change::Control { number, value } => [0xB0, number, value],
            Change::Program { program } => [0xC0, program, 0],
            Change::Bend { value } => [0xE0, (value & 0x7F) as u8, (value >> 7) as u8],
            Change::KeyPressure { key, value } => [0xA0, key, value],
            Change::ChannelPressure { value } => [0xD0, value, 0],
        };
        [status | self.channel, a, b]
    }
}

/// The values that hold where a clip starts: the last of each slot, in the
/// order they came.
#[derive(Default)]
struct Held(Vec<Event>);

impl Held {
    fn put(&mut self, event: Event) {
        self.0.retain(|e| e.slot() != event.slot());
        self.0.push(Event { at: 0, ..event });
    }
}

/// One message as it was played.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Recorded {
    /// When it came, in µs of a clock that never goes back.
    pub us: u64,
    /// Where in the song, from the clip's start.
    pub tick: i64,
    /// Status byte first; a message of two bytes ends with a 0.
    pub bytes: [u8; 3],
}

/// Which messages are hits that only the pedal's shock made.
fn shock_flags(messages: &[Recorded], kit: Option<&Kit>) -> Vec<bool> {
    let mut shock = vec![false; messages.len()];
    let Some(kit) = kit else {
        return shock;
    };
    let is_on = |b: &[u8; 3]| b[0] & 0xF0 == 0x90 && b[1] < 0x80 && (1..0x80).contains(&b[2]);
    let hits: Vec<usize> = (0..messages.len())
        .filter(|&i| is_on(&messages[i].bytes))
        .collect();
    let played: Vec<_> = (hits.iter())
        .map(|&i| (messages[i].us, messages[i].bytes[1]))
        .collect();
    for n in shocks(kit, &played) {
        shock[hits[n]] = true;
    }
    shock
}

/// What a track's notes sound as.
#[derive(Clone, Debug)]
pub enum Sound<'a> {
    /// Drums, read with their kit.
    Drums(&'a Kit),
    /// Keys, this many semitones higher.
    Keys(i32),
}

/// A note for the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sounding {
    pub at: u32,
    pub len: u32,
    /// The General MIDI key for drums.
    pub key: u8,
    pub velocity: u8,
}

/// A file that is no MIDI clip.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotMidi(pub String);

impl std::fmt::Display for NotMidi {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "not a MIDI file: {}", self.0)
    }
}

impl std::error::Error for NotMidi {}

/// A clip as it is read: nothing about it is sure yet.
#[derive(Deserialize)]
struct Given {
    notes: Vec<Note>,
    events: Vec<Event>,
}

impl From<Given> for MidiClip {
    fn from(given: Given) -> Self {
        Self::new(given.notes, given.events)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "Given")]
pub struct MidiClip {
    /// By start, then channel and key; two of one channel and key never
    /// overlap.
    notes: Vec<Note>,
    /// By start; at one tick in the order they came.
    events: Vec<Event>,
}

impl MidiClip {
    pub fn new(notes: Vec<Note>, events: Vec<Event>) -> Self {
        let notes = notes.into_iter().map(|n| {
            let at = n.at.min(MAX_TICK - 1);
            Note {
                at,
                len: n.len.clamp(1, MAX_TICK - at),
                channel: n.channel & 0xF,
                key: n.key & 0x7F,
                velocity: n.velocity.clamp(1, 0x7F),
                release: n.release & 0x7F,
            }
        });
        let events = events.into_iter().map(|e| Event {
            at: e.at.min(MAX_TICK),
            channel: e.channel & 0xF,
            change: match e.change {
                Change::Control { number, value } => Change::Control {
                    number: number & 0x7F,
                    value: value & 0x7F,
                },
                Change::Program { program } => Change::Program {
                    program: program & 0x7F,
                },
                Change::Bend { value } => Change::Bend {
                    value: value.min(0x3FFF),
                },
                Change::KeyPressure { key, value } => Change::KeyPressure {
                    key: key & 0x7F,
                    value: value & 0x7F,
                },
                Change::ChannelPressure { value } => Change::ChannelPressure {
                    value: value & 0x7F,
                },
            },
        });
        let mut events: Vec<_> = events.collect();
        events.sort_by_key(|e| e.at);
        Self {
            notes: apart(notes.collect()),
            events,
        }
    }

    pub fn notes(&self) -> &[Note] {
        &self.notes
    }

    pub fn events(&self) -> &[Event] {
        &self.events
    }

    /// Where its last note ends.
    pub fn end(&self) -> u32 {
        self.notes.iter().map(|n| n.at + n.len).max().unwrap_or(0)
    }

    /// A take of `len` ticks. A note up to a sixteenth early goes to the
    /// start, an earlier one is left out; the controllers begin with their
    /// values at the start; what still sounds at the end is cut there. A
    /// drum `kit`'s hits that are only the shock of the pedal go now: later
    /// the clip has no real time to tell them by.
    pub fn from_take(messages: &[Recorded], len: u32, kit: Option<&Kit>) -> Self {
        if len == 0 {
            return Self::default();
        }
        let end = i64::from(len);
        let shock = shock_flags(messages, kit);
        let mut notes: Vec<Note> = Vec::new();
        let mut held = Held::default();
        let mut events = Vec::new();
        // The keys that are down: the tick they were pressed at, the
        // velocity.
        let mut down: HashMap<(u8, u8), (i64, u8)> = HashMap::new();
        let mut close = |(channel, key), (from, velocity): (i64, u8), to: i64, release| {
            let to = to.min(end);
            if from < -EARLY || from >= end {
                return;
            }
            let at = from.max(0);
            // One moved to the start keeps a length to be heard by.
            let to = to.max((to - from).min(EARLY)).min(end);
            notes.push(Note {
                at: at as u32,
                len: (to - at).max(1) as u32,
                channel,
                key,
                velocity,
                release,
            });
        };
        for (i, &Recorded { tick, bytes, .. }) in messages.iter().enumerate() {
            let [status, a, b] = bytes;
            if a >= 0x80 || b >= 0x80 || tick >= end {
                continue;
            }
            let channel = status & 0xF;
            match status & 0xF0 {
                0x90 if b > 0 => {
                    if shock[i] {
                        continue;
                    }
                    // Pressed again without being let go of.
                    if let Some(was) = down.insert((channel, a), (tick, b)) {
                        close((channel, a), was, tick, RELEASE);
                    }
                }
                0x80 | 0x90 => {
                    if let Some(was) = down.remove(&(channel, a)) {
                        let release = if status & 0xF0 == 0x80 { b } else { RELEASE };
                        close((channel, a), was, tick, release);
                    }
                }
                kind => {
                    let Some(change) = change(kind, a, b) else {
                        continue;
                    };
                    let event = Event {
                        at: tick.max(0) as u32,
                        channel,
                        change,
                    };
                    if tick <= 0 {
                        held.put(event);
                    } else {
                        events.push(event);
                    }
                }
            }
        }
        for (key, was) in down {
            close(key, was, end, RELEASE);
        }
        held.0.extend(events);
        Self::new(notes, held.0)
    }

    /// A take of `len` ticks played over a loop of `lap`: the clip of each
    /// pass in which a note was played, with its number from 0. A note goes
    /// to the pass it began in and ends with it. Each pass begins with the
    /// controllers as they were, unless they are laid over each other
    /// (`over`): one pass's would change what the others' notes sound as.
    pub fn passes(
        messages: &[Recorded],
        len: u32,
        lap: u32,
        kit: Option<&Kit>,
        over: bool,
    ) -> Vec<(u32, Self)> {
        if len == 0 || lap == 0 {
            return Vec::new();
        }
        let (whole, lap) = (i64::from(len), i64::from(lap));
        let last = (whole - 1) / lap;
        let pass_of = |tick: i64| tick.div_euclid(lap).clamp(0, last);
        let mut passes: Vec<Vec<Recorded>> = vec![Vec::new(); last as usize + 1];
        let mut played = vec![false; passes.len()];
        // Where each key's last press went: its end goes there too.
        let mut down: HashMap<(u8, u8), i64> = HashMap::new();
        // What the controllers say, the latest of each last.
        let mut held: Vec<[u8; 3]> = Vec::new();
        // The pass that is on, and the one a note played now goes to: before
        // a pass begins its first notes come, so it gets the controllers then.
        let (mut now, mut next) = (0, 0);
        // Laid over each other: controllers for the next pass, if a note of
        // its own comes with them.
        let mut waiting: Vec<Recorded> = Vec::new();
        // The shock is told by the pedal before it, maybe in another pass.
        let shock = shock_flags(messages, kit);
        for (m, _) in messages.iter().zip(shock).filter(|(_, shock)| !shock) {
            let [status, a, b] = m.bytes;
            let key = (status & 0xF, a);
            let kind = status & 0xF0;
            if pass_of(m.tick) > now {
                now = pass_of(m.tick);
                waiting.clear();
            }
            while next < pass_of(m.tick + EARLY_PASS) {
                next += 1;
                if !over {
                    let base = next * lap;
                    passes[next as usize].extend(held.iter().map(|&bytes| Recorded {
                        us: m.us,
                        tick: base,
                        bytes,
                    }));
                }
            }
            match kind {
                0x90 if b > 0 => {
                    // One before the count-in's last sixteenth is no note.
                    played[next as usize] |= m.tick >= -EARLY;
                    passes[next as usize].append(&mut waiting);
                    down.insert(key, next);
                    passes[next as usize].push(*m);
                }
                0x80 | 0x90 => {
                    let pass = down.remove(&key).unwrap_or(now);
                    passes[pass as usize].push(*m);
                }
                _ => {
                    let slot = |x: &[u8; 3]| {
                        let by_key = matches!(kind, 0xA0 | 0xB0);
                        x[0] == status && (!by_key || x[1] == a)
                    };
                    held.retain(|x| !slot(x));
                    held.push(m.bytes);
                    // After a note that was early, and is moved to the start,
                    // it must not change that note.
                    let start = next * lap + i64::from(played[next as usize]);
                    if next > now {
                        passes[now as usize].push(*m);
                    }
                    let tick = m.tick.max(start);
                    let to = if over && next > now && !played[next as usize] {
                        &mut waiting
                    } else {
                        &mut passes[next as usize]
                    };
                    to.push(Recorded { tick, ..*m });
                }
            }
        }
        let taken = passes.into_iter().zip(played).enumerate();
        taken
            .filter(|(_, (_, played))| *played)
            .map(|(n, (mut messages, _))| {
                let base = n as i64 * lap;
                messages.iter_mut().for_each(|m| m.tick -= base);
                let len = (whole - base).min(lap) as u32;
                (n as u32, Self::from_take(&messages, len, None))
            })
            .filter(|(_, clip)| !clip.notes.is_empty())
            .collect()
    }

    /// Its ticks `start..start + len` as a clip of their own: a note that
    /// began before is left out, one that goes on is cut, the controllers
    /// begin with their values at `start`.
    pub fn cut(&self, start: u32, len: u32) -> Self {
        if len == 0 {
            return Self::default();
        }
        let end = start.saturating_add(len);
        let notes = (self.notes.iter())
            .filter(|n| n.at >= start && n.at < end)
            .map(|n| Note {
                at: n.at - start,
                len: n.len.min(end - n.at),
                ..*n
            });
        let mut held = Held::default();
        let mut events = Vec::new();
        for &event in self.events.iter().filter(|e| e.at < end) {
            if event.at <= start {
                held.put(event);
            } else {
                events.push(Event {
                    at: event.at - start,
                    ..event
                });
            }
        }
        held.0.extend(events);
        Self::new(notes.collect(), held.0)
    }

    /// With `other` recorded over it, `at` ticks from its start.
    pub fn with(&self, other: &Self, at: u32) -> Self {
        let notes = other.notes.iter().map(|n| Note {
            at: n.at.saturating_add(at),
            ..*n
        });
        let events = other.events.iter().map(|e| Event {
            at: e.at.saturating_add(at),
            ..*e
        });
        Self::new(
            self.notes.iter().copied().chain(notes).collect(),
            self.events.iter().copied().chain(events).collect(),
        )
    }

    /// The notes as they sound. A drum the kit does not know, or a key that
    /// is moved off the keyboard, is silent.
    pub fn sounding(&self, sound: &Sound) -> Vec<Sounding> {
        let mut reader = match sound {
            Sound::Drums(kit) => Some(Reader::recorded(kit)),
            Sound::Keys(_) => None,
        };
        let mut events = self.events.iter().peekable();
        let mut out = Vec::with_capacity(self.notes.len());
        for note in &self.notes {
            let key = match (&mut reader, sound) {
                (Some(reader), _) => {
                    while let Some(e) = events.next_if(|e| e.at <= note.at) {
                        reader.read(0, &e.bytes());
                    }
                    let hit = reader.read(0, &[0x90, note.key, note.velocity]);
                    hit.as_ref().and_then(Played::gm_key)
                }
                (None, Sound::Keys(up)) => u8::try_from(i32::from(note.key) + up)
                    .ok()
                    .filter(|key| *key < 0x80),
                (None, Sound::Drums(_)) => None,
            };
            if let Some(key) = key {
                out.push(Sounding {
                    at: note.at,
                    len: note.len,
                    key,
                    velocity: note.velocity,
                });
            }
        }
        out
    }

    /// Its first `len` ticks for another program's file, on `channel`: drums
    /// as the General MIDI keys they sound as, and without the kit's own
    /// controllers; keys as they are.
    pub(crate) fn for_others(&self, len: u32, channel: u8, kit: Option<&Kit>) -> Self {
        let clip = self.cut(0, len);
        if let Some(kit) = kit {
            let hits = clip.sounding(&Sound::Drums(kit)).into_iter();
            let notes = hits.map(|h| Note {
                at: h.at,
                len: h.len,
                channel,
                key: h.key,
                velocity: h.velocity,
                release: RELEASE,
            });
            return Self::new(notes.collect(), Vec::new());
        }
        let notes = clip.notes.iter().map(|n| Note { channel, ..*n });
        let events = clip.events.iter().map(|e| Event { channel, ..*e });
        Self::new(notes.collect(), events.collect())
    }

    /// What a controller of its one channel still holds is let go of at
    /// `at`: a pedal must not reach into what comes later.
    pub(crate) fn let_go(mut self, at: u32) -> Self {
        let mut held = Held::default();
        self.events.iter().for_each(|e| held.put(*e));
        let rest = held.0.iter().filter_map(|e| {
            let change = match e.change {
                // The modulation wheel and the pedals.
                Change::Control {
                    number: number @ (1 | 64..=69),
                    value: 1..,
                } => Some(Change::Control { number, value: 0 }),
                Change::Bend { value } if value != NO_BEND => Some(Change::Bend { value: NO_BEND }),
                Change::ChannelPressure { value: 1.. } => {
                    Some(Change::ChannelPressure { value: 0 })
                }
                _ => None,
            };
            change.map(|change| Event {
                at,
                channel: e.channel,
                change,
            })
        });
        self.events.extend(rest);
        Self::new(self.notes, self.events)
    }

    /// The Standard MIDI File (format 0).
    pub fn to_smf(&self) -> Vec<u8> {
        let mut track = self.track_events();
        track.push(end_of_track());
        let mut out = Vec::new();
        let smf = Smf {
            header: Header::new(
                Format::SingleTrack,
                Timing::Metrical(u15::new(TICKS_PER_QUARTER)),
            ),
            tracks: vec![track],
        };
        smf.write(&mut out).expect("a Vec takes every byte");
        out
    }

    /// As a file's track, without its end. At one tick the ends of notes
    /// come first, then the other messages, then the notes, so that a
    /// controller sent just before a note is there when it begins.
    pub(crate) fn track_events(&self) -> Vec<TrackEvent<'static>> {
        let mut messages: Vec<(u32, u8, u8, MidiMessage)> = Vec::new();
        for n in &self.notes {
            let key = u7::new(n.key);
            let on = MidiMessage::NoteOn {
                key,
                vel: u7::new(n.velocity),
            };
            let off = MidiMessage::NoteOff {
                key,
                vel: u7::new(n.release),
            };
            messages.push((n.at, 2, n.channel, on));
            messages.push((n.at + n.len, 0, n.channel, off));
        }
        for e in &self.events {
            let message = match e.change {
                Change::Control { number, value } => MidiMessage::Controller {
                    controller: u7::new(number),
                    value: u7::new(value),
                },
                Change::Program { program } => MidiMessage::ProgramChange {
                    program: u7::new(program),
                },
                Change::Bend { value } => MidiMessage::PitchBend {
                    bend: PitchBend(u14::new(value)),
                },
                Change::KeyPressure { key, value } => MidiMessage::Aftertouch {
                    key: u7::new(key),
                    vel: u7::new(value),
                },
                Change::ChannelPressure { value } => MidiMessage::ChannelAftertouch {
                    vel: u7::new(value),
                },
            };
            messages.push((e.at, 1, e.channel, message));
        }
        // Stable: the order above holds within one kind.
        messages.sort_by_key(|(at, rank, ..)| (*at, *rank));
        let mut last = 0;
        messages
            .into_iter()
            .map(|(at, _, channel, message)| TrackEvent {
                delta: u28::new(at - std::mem::replace(&mut last, at)),
                kind: TrackEventKind::Midi {
                    channel: u4::new(channel),
                    message,
                },
            })
            .collect()
    }

    /// Reads a file of any resolution, all its tracks together. A file cut
    /// short is an error, never a clip that lacks its end.
    pub fn from_smf(bytes: &[u8]) -> Result<Self, NotMidi> {
        let (smf, per_quarter) = open(bytes)?;
        let mut notes = Vec::new();
        let mut events = Vec::new();
        for track in &smf.tracks {
            let read = read_track(track, per_quarter);
            notes.extend(read.0);
            events.extend(read.1);
        }
        Ok(Self::new(notes, events))
    }

    /// The first instrument it asks for.
    pub(crate) fn first_program(&self) -> Option<u8> {
        self.events.iter().find_map(|e| match e.change {
            Change::Program { program } => Some(program),
            _ => None,
        })
    }
}

pub(crate) fn end_of_track() -> TrackEvent<'static> {
    TrackEvent {
        delta: u28::new(0),
        kind: TrackEventKind::Meta(midly::MetaMessage::EndOfTrack),
    }
}

/// A whole file and its ticks a quarter.
pub(crate) fn open(bytes: &[u8]) -> Result<(Smf<'_>, u64), NotMidi> {
    let smf = Smf::parse(bytes).map_err(|e| NotMidi(e.to_string()))?;
    let Timing::Metrical(per_quarter) = smf.header.timing else {
        return Err(NotMidi("its time is not in beats".into()));
    };
    let per_quarter = u64::from(per_quarter.as_int());
    if per_quarter == 0 {
        return Err(NotMidi("it says no resolution".into()));
    }
    // The parser passes over what it cannot read.
    let ended = |track: &Vec<TrackEvent>| {
        let end = TrackEventKind::Meta(midly::MetaMessage::EndOfTrack);
        track.last().is_some_and(|e| e.kind == end)
    };
    if !is_whole(bytes) || !smf.tracks.iter().all(ended) {
        return Err(NotMidi("it is cut short".into()));
    }
    Ok((smf, per_quarter))
}

/// A place in a file of `per_quarter`, in our ticks.
pub(crate) fn file_tick(ticks: u64, per_quarter: u64) -> u32 {
    let scaled = ticks.saturating_mul(u64::from(TICKS_PER_QUARTER)) / per_quarter;
    u32::try_from(scaled).unwrap_or(MAX_TICK).min(MAX_TICK)
}

pub(crate) fn read_track(track: &[TrackEvent], per_quarter: u64) -> (Vec<Note>, Vec<Event>) {
    let mut notes = Vec::new();
    let mut events = Vec::new();
    let mut ticks = 0u64;
    // The notes that sound, oldest first, by channel and key.
    let mut down: BTreeMap<(u8, u8), Vec<(u32, u8)>> = BTreeMap::new();
    let mut now = 0;
    for event in track {
        ticks += u64::from(event.delta.as_int());
        now = file_tick(ticks, per_quarter);
        let TrackEventKind::Midi { channel, message } = event.kind else {
            continue;
        };
        let channel = channel.as_int();
        let (key, release) = match message {
            MidiMessage::NoteOn { key, vel } if vel.as_int() > 0 => {
                let on = down.entry((channel, key.as_int())).or_default();
                on.push((now, vel.as_int()));
                continue;
            }
            MidiMessage::NoteOn { key, .. } => (key, RELEASE),
            MidiMessage::NoteOff { key, vel } => (key, vel.as_int()),
            other => {
                events.push(Event {
                    at: now,
                    channel,
                    change: changed(other),
                });
                continue;
            }
        };
        let key = key.as_int();
        let on = down.entry((channel, key)).or_default();
        if !on.is_empty() {
            notes.push(note((channel, key), on.remove(0), now, release));
        }
    }
    for (key, on) in down {
        notes.extend(on.into_iter().map(|on| note(key, on, now, RELEASE)));
    }
    (notes, events)
}

/// Whether every track the header counts is there to its last byte.
fn is_whole(bytes: &[u8]) -> bool {
    let Some(&[high, low]) = bytes.get(10..12) else {
        return false;
    };
    let mut tracks = u16::from_be_bytes([high, low]);
    let mut rest = bytes;
    while tracks > 0 {
        let Some((head, after)) = rest.split_at_checked(8) else {
            return false;
        };
        let len = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
        let Some(after) = after.get(len as usize..) else {
            return false;
        };
        rest = after;
        if head.starts_with(b"MTrk") {
            tracks -= 1;
        }
    }
    true
}

/// The release velocity of a note whose end does not say one.
pub(crate) const RELEASE: u8 = 64;

fn note((channel, key): (u8, u8), (at, velocity): (u32, u8), end: u32, release: u8) -> Note {
    Note {
        at,
        len: end - at,
        channel,
        key,
        velocity,
        release,
    }
}

fn change(kind: u8, a: u8, b: u8) -> Option<Change> {
    Some(match kind {
        0xA0 => Change::KeyPressure { key: a, value: b },
        0xB0 => Change::Control {
            number: a,
            value: b,
        },
        0xC0 => Change::Program { program: a },
        0xD0 => Change::ChannelPressure { value: a },
        0xE0 => Change::Bend {
            value: u16::from(b) << 7 | u16::from(a),
        },
        _ => return None,
    })
}

/// A message that is no note.
fn changed(message: MidiMessage) -> Change {
    match message {
        MidiMessage::Controller { controller, value } => Change::Control {
            number: controller.as_int(),
            value: value.as_int(),
        },
        MidiMessage::ProgramChange { program } => Change::Program {
            program: program.as_int(),
        },
        MidiMessage::PitchBend { bend } => Change::Bend {
            value: bend.0.as_int(),
        },
        MidiMessage::Aftertouch { key, vel } | MidiMessage::NoteOn { key, vel } => {
            Change::KeyPressure {
                key: key.as_int(),
                value: vel.as_int(),
            }
        }
        MidiMessage::NoteOff { key, .. } => Change::KeyPressure {
            key: key.as_int(),
            value: 0,
        },
        MidiMessage::ChannelAftertouch { vel } => Change::ChannelPressure {
            value: vel.as_int(),
        },
    }
}

/// The notes in order, two of one channel and key never together: a file
/// could not tell their ends apart. The earlier ends where the next begins;
/// of two that begin together the stronger stays.
fn apart(mut notes: Vec<Note>) -> Vec<Note> {
    notes.sort_by_key(|n| (n.channel, n.key, n.at, n.velocity, n.len, n.release));
    let mut out: Vec<Note> = Vec::with_capacity(notes.len());
    for note in notes {
        if let Some(last) = out.last_mut()
            && (last.channel, last.key) == (note.channel, note.key)
        {
            if last.at == note.at {
                *last = note;
                continue;
            }
            last.len = last.len.min(note.at - last.at);
        }
        out.push(note);
    }
    out.sort_by_key(|n| (n.at, n.channel, n.key));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn n(at: u32, len: u32, key: u8, velocity: u8) -> Note {
        Note {
            at,
            len,
            channel: 0,
            key,
            velocity,
            release: RELEASE,
        }
    }

    fn cc(at: u32, number: u8, value: u8) -> Event {
        Event {
            at,
            channel: 0,
            change: Change::Control { number, value },
        }
    }

    fn played(messages: &[(i64, [u8; 3])]) -> Vec<Recorded> {
        // 120 bpm: a tick is about 521 µs.
        let one = |&(tick, bytes): &(i64, [u8; 3])| Recorded {
            us: ((tick + 10_000) * 521) as u64,
            tick,
            bytes,
        };
        messages.iter().map(one).collect()
    }

    #[test]
    fn a_loops_passes_are_clips_of_their_own() {
        let take = played(&[
            (-100, [0x90, 60, 70]),
            (200, [0x80, 60, 64]),
            (300, [0xB0, 64, 127]),
            // The pattern's last sixteenth stays, a hit just before the
            // next beat 1 is the next pass's, with its end.
            (1_680, [0x90, 61, 80]),
            (1_700, [0x80, 61, 64]),
            (1_880, [0x90, 62, 90]),
            (1_900, [0x80, 62, 64]),
            // Held over the end: cut there.
            (3_000, [0x90, 64, 90]),
            (4_000, [0x80, 64, 64]),
            // Nothing in the third pass but a pedal; the fourth is cut short.
            (4_200, [0xB0, 64, 0]),
            (5_800, [0x90, 65, 90]),
            (5_990, [0x90, 66, 90]),
        ]);
        let passes = MidiClip::passes(&take, 6_000, 1_920, None, false);
        let notes = |i: usize| -> Vec<(u32, u32, u8)> {
            let notes = passes[i].1.notes().iter();
            notes.map(|n| (n.at, n.len, n.key)).collect()
        };
        let numbers: Vec<u32> = passes.iter().map(|p| p.0).collect();
        assert_eq!(numbers, [0, 1, 3]);
        assert_eq!(notes(0), [(0, 240, 60), (1_680, 20, 61)]);
        assert_eq!(notes(1), [(0, 20, 62), (1_080, 840, 64)]);
        assert_eq!(notes(2), [(40, 200, 65), (230, 10, 66)]);
        assert_eq!(passes[0].1.events(), [cc(300, 64, 127)]);
        assert_eq!(passes[1].1.events(), [cc(0, 64, 127)]);
        assert_eq!(passes[2].1.events(), [cc(0, 64, 0)]);

        // Shorter than a pass, and stopped before the next beat 1.
        let one = MidiClip::passes(&take, 1_890, 1_920, None, false);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].1.notes().last().unwrap().key, 62);
        assert!(MidiClip::passes(&[], 6_000, 1_920, None, false).is_empty());
    }

    #[test]
    fn a_pass_begins_with_the_controllers_of_its_early_note() {
        // An aD5 at the edge of a pass: the pedal shut, a hit just before
        // beat 1, open again before it.
        let take = played(&[
            (0, [0x90, 46, 80]),
            (900, [0xB0, 1, 127]),
            (1_890, [0xB0, 1, 120]),
            (1_890, [0x90, 46, 90]),
            (1_900, [0xB0, 1, 30]),
            (1_920, [0xB0, 1, 20]),
            (2_400, [0x90, 46, 91]),
        ]);
        for over in [false, true] {
            let passes = MidiClip::passes(&take, 3_840, 1_920, None, over);
            assert_eq!(passes.len(), 2);
            let sounding = (passes[1].1).sounding(&Sound::Drums(&Kit::from_text("ad5")));
            let keys: Vec<_> = sounding.iter().map(|s| (s.at, s.key)).collect();
            assert_eq!(keys, [(0, 42), (480, 46)]);
            // What came between the early note and beat 1 stays too.
            assert!(passes[1].1.events().contains(&cc(1, 1, 30)));
        }

        // A pass with only an early note has them too.
        let one = MidiClip::passes(&take, 1_925, 1_920, None, false);
        assert!(one[1].1.events().contains(&cc(0, 1, 120)));

        // Laid over each other, what was held from the pass before stays out.
        let take = played(&[
            (0, [0x90, 46, 80]),
            (900, [0xB0, 1, 0]),
            (1_890, [0xB0, 64, 0]),
            (2_400, [0x90, 36, 91]),
        ]);
        let events = |over| {
            MidiClip::passes(&take, 3_840, 1_920, None, over)[1]
                .1
                .events()
                .to_vec()
        };
        assert_eq!(events(false), [cc(0, 1, 0), cc(0, 64, 0)]);
        assert_eq!(events(true), []);

        // A note in the count-in is none: the pedal after it is still held.
        let take = played(&[
            (-500, [0x90, 60, 80]),
            (-400, [0xB0, 64, 127]),
            (0, [0x90, 62, 80]),
        ]);
        let first = &MidiClip::passes(&take, 1_920, 1_920, None, false)[0].1;
        assert_eq!(first.events(), [cc(0, 64, 127)]);
        assert_eq!(first.notes().len(), 1);
        assert!(MidiClip::passes(&take, 3_840, 0, None, true).is_empty());
        assert!(MidiClip::passes(&take, 0, 1_920, None, true).is_empty());
    }

    #[test]
    fn a_clip_comes_back_from_its_file() {
        let events = [
            Change::Control {
                number: 64,
                value: 127,
            },
            Change::Program { program: 5 },
            Change::Bend { value: 0 },
            Change::Bend { value: 16_383 },
            Change::KeyPressure { key: 49, value: 9 },
            Change::ChannelPressure { value: 127 },
        ];
        let events = events.iter().enumerate().map(|(i, &change)| Event {
            at: 480 * (i as u32 / 2),
            channel: i as u8 * 3,
            change,
        });
        let mut low = n(0, 1, 0, 1);
        low.release = 0;
        let mut high = n(960, 100_000, 127, 127);
        high.channel = 15;
        let clip = MidiClip::new(
            vec![high, low, n(480, 480, 60, 64), n(960, 960, 60, 80)],
            events.collect(),
        );
        let bytes = clip.to_smf();
        assert_eq!(MidiClip::from_smf(&bytes).unwrap(), clip);
        assert_eq!(MidiClip::from_smf(&bytes).unwrap().to_smf(), bytes);
        assert_eq!(clip.end(), 100_960);
        let empty = MidiClip::default();
        assert_eq!(MidiClip::from_smf(&empty.to_smf()).unwrap(), empty);
    }

    #[test]
    fn the_bytes_of_a_file_stay_as_they_are() {
        // Blobs are named by their hash: another writer would make every
        // clip a new file.
        let clip = MidiClip::new(vec![n(0, 480, 60, 100)], vec![cc(0, 64, 127)]);
        assert_eq!(
            clip.to_smf(),
            [
                b"MThd\0\0\0\x06\0\0\0\x01\x03\xC0MTrk\0\0\0\x11".as_slice(),
                &[0, 0xB0, 64, 127, 0, 0x90, 60, 100],
                &[0x83, 0x60, 0x80, 60, 64, 0, 0xFF, 0x2F, 0],
            ]
            .concat()
        );
        // Two that differ in their release alone.
        let (mut a, b) = (n(0, 5, 60, 1), n(0, 5, 60, 1));
        a.release = 9;
        assert_eq!(
            MidiClip::new(vec![a, b], vec![]),
            MidiClip::new(vec![b, a], vec![])
        );
        // However the notes were given.
        let (a, b) = (n(0, 5, 60, 1), n(0, 5, 62, 1));
        assert_eq!(
            MidiClip::new(vec![a, b], vec![]).to_smf(),
            MidiClip::new(vec![b, a], vec![]).to_smf()
        );
    }

    #[test]
    fn a_file_of_another_resolution_or_cut_short() {
        // 480 a quarter, two tracks, running status, an end by velocity 0.
        let file = [
            b"MThd\0\0\0\x06\0\x01\0\x02\x01\xE0".as_slice(),
            b"MTrk\0\0\0\x04\0\xFF\x2F\0",
            b"MTrk\0\0\0\x0D\x83\x60\x91\x3C\x40\x81\x70\x3C\0\0\xFF\x2F\0",
        ]
        .concat();
        let mut want = n(960, 480, 60, 64);
        want.channel = 1;
        assert_eq!(MidiClip::from_smf(&file).unwrap().notes(), [want]);
        let whole = MidiClip::new((0..50).map(|i| n(i * 100, 50, 60, 9)).collect(), vec![]);
        let bytes = whole.to_smf();
        for cut in 0..bytes.len() {
            assert!(MidiClip::from_smf(&bytes[..cut]).is_err(), "{cut}");
        }
        assert!(MidiClip::from_smf(b"RIFF....WAVEfmt ").is_err());
        let mut none = bytes.clone();
        none[12..14].fill(0);
        assert!(MidiClip::from_smf(&none).is_err());
    }

    #[test]
    fn a_clip_read_from_json_is_put_in_order() {
        let text = r#"{"notes":[
            {"at":900,"len":0,"channel":17,"key":200,"velocity":0,"release":255},
            {"at":4294967295,"len":4294967295,"channel":0,"key":1,"velocity":1,"release":0},
            {"at":0,"len":5,"channel":0,"key":1,"velocity":1,"release":0}],
            "events":[{"at":5,"channel":0,"change":{"type":"bend","value":65535}},
            {"at":1,"channel":99,"change":{"type":"control","number":255,"value":255}}]}"#;
        let clip: MidiClip = serde_json::from_str(text).unwrap();
        assert_eq!(MidiClip::from_smf(&clip.to_smf()).unwrap(), clip);
        let again = serde_json::to_string(&clip).unwrap();
        assert_eq!(serde_json::from_str::<MidiClip>(&again).unwrap(), clip);
    }

    #[test]
    fn a_clip_of_no_length_is_empty() {
        let clip = MidiClip::new(vec![n(0, 9, 60, 1)], vec![cc(0, 64, 1)]);
        assert_eq!(clip.cut(0, 0), MidiClip::default());
        assert_eq!(clip.cut(5, 0), MidiClip::default());
        let take = played(&[(-10, [0x90, 60, 1]), (-5, [0xB0, 1, 1])]);
        assert_eq!(MidiClip::from_take(&take, 0, None), MidiClip::default());
    }

    #[test]
    fn two_notes_of_one_key_never_overlap() {
        let mut other = n(100, 500, 60, 9);
        other.channel = 1;
        let clip = MidiClip::new(
            vec![
                n(0, 1000, 60, 50),
                n(300, 100, 60, 60),
                n(300, 400, 60, 40),
                other,
            ],
            vec![],
        );
        assert_eq!(
            clip.notes(),
            [n(0, 300, 60, 50), other, n(300, 100, 60, 60)]
        );
    }

    #[test]
    fn a_take_begins_and_ends_with_its_clip() {
        let take = played(&[
            // Too early, and let go of inside.
            (-500, [0x90, 40, 80]),
            // The pedal was down before.
            (-900, [0xB0, 64, 127]),
            (-400, [0xB0, 64, 90]),
            // A little early: the first note.
            (-100, [0x90, 60, 80]),
            (-20, [0x80, 60, 30]),
            (-10, [0x90, 62, 81]),
            (10, [0x80, 40, 0]),
            (480, [0x80, 62, 31]),
            // Pressed twice, let go of once.
            (500, [0x90, 64, 82]),
            (600, [0x90, 64, 83]),
            (700, [0x90, 64, 0]),
            (650, [0xE0, 1, 65]),
            (660, [0xF8, 0, 0]),
            // Still down at the end.
            (900, [0x90, 65, 84]),
            (1000, [0x90, 66, 85]),
        ]);
        let clip = MidiClip::from_take(&take, 960, None);
        let mut first = n(0, 80, 60, 80);
        first.release = 30;
        let mut second = n(0, 480, 62, 81);
        second.release = 31;
        assert_eq!(
            clip.notes(),
            [
                first,
                second,
                n(500, 100, 64, 82),
                n(600, 100, 64, 83),
                n(900, 60, 65, 84),
            ]
        );
        assert_eq!(
            clip.events(),
            [
                cc(0, 64, 90),
                Event {
                    at: 650,
                    channel: 0,
                    change: Change::Bend {
                        value: 65 * 128 + 1
                    },
                },
            ]
        );
    }

    #[test]
    fn a_take_of_drums_loses_only_the_pedals_shock() {
        let hit = |us, note| Recorded {
            us,
            tick: us as i64 / 521,
            bytes: [0x90, note, 90],
        };
        let take = [
            hit(1_000_000, 46),
            hit(1_005_000, 44),
            hit(2_000_000, 44),
            hit(2_004_000, 46),
            hit(3_000_000, 46),
            // A note this kit does not know, and one made silent.
            hit(3_100_000, 80),
            hit(3_200_000, 36),
        ];
        let kit = Kit::from_text("ad5, 36=-");
        let keys = |kit| -> Vec<u8> {
            let clip = MidiClip::from_take(&take, 96_000, kit);
            clip.notes().iter().map(|n| n.key).collect()
        };
        assert_eq!(keys(Some(&kit)), [44, 44, 46, 80, 36]);
        assert_eq!(keys(None), [46, 44, 44, 46, 46, 80, 36]);
    }

    #[test]
    fn a_part_of_a_clip_keeps_its_controllers() {
        let clip = MidiClip::new(
            vec![n(0, 960, 60, 1), n(480, 960, 62, 2), n(1440, 10, 64, 3)],
            vec![cc(0, 64, 1), cc(10, 7, 100), cc(480, 64, 2), cc(700, 64, 3)],
        );
        let cut = clip.cut(480, 960);
        assert_eq!(cut.notes(), [n(0, 960, 62, 2)]);
        assert_eq!(cut.events(), [cc(0, 7, 100), cc(0, 64, 2), cc(220, 64, 3)]);
        assert_eq!(clip.cut(500, 100).notes(), []);
        assert_eq!(clip.cut(0, 5000), clip);
    }

    #[test]
    fn a_take_goes_over_a_clip() {
        let clip = MidiClip::new(vec![n(0, 960, 60, 50)], vec![cc(480, 1, 1)]);
        let take = MidiClip::new(
            vec![n(0, 100, 60, 70), n(0, 100, 61, 70)],
            vec![cc(0, 1, 2)],
        );
        let both = clip.with(&take, 480);
        assert_eq!(
            both.notes(),
            [n(0, 480, 60, 50), n(480, 100, 60, 70), n(480, 100, 61, 70)]
        );
        assert_eq!(both.events(), [cc(480, 1, 1), cc(480, 1, 2)]);
    }

    #[test]
    fn drums_sound_by_their_kit_and_keys_are_moved() {
        // An aD5: one hi-hat note, its opening in CC 1 just before.
        let clip = MidiClip::new(
            vec![
                n(0, 10, 46, 90),
                n(100, 10, 46, 91),
                n(100, 10, 44, 92),
                n(200, 10, 41, 93),
                n(300, 10, 80, 94),
            ],
            vec![cc(0, 1, 127), cc(100, 1, 32)],
        );
        let kit = Kit::from_text("ad5");
        let sounding = clip.sounding(&Sound::Drums(&kit));
        let drums: Vec<_> = sounding.iter().map(|s| (s.at, s.key)).collect();
        assert_eq!(drums, [(0, 42), (100, 44), (100, 46), (200, 55)]);
        let keys = clip.sounding(&Sound::Keys(-42));
        let keys: Vec<_> = keys.iter().map(|s| s.key).collect();
        assert_eq!(keys, [4, 2, 4, 38]);
    }
}
