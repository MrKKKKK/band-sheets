//! What is played on a MIDI instrument, for the visualizer (issue #315,
//! docs/midi-visualizer-design.md §3). Platform-free like [`crate::midi`],
//! which reads the same messages as controls: a [`Reader`] reads ONE port
//! as drums (with a [`Kit`] saying what each note is) or as keys.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

/// Two notes this close (µs) are one press of an aD5's hi-hat pedal: the
/// shock of the pedal sends the bow's note too, up to 6 ms before or after.
const PEDAL_SHOCK_US: u64 = 10_000;

/// How a port is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlayedAs {
    Drums,
    Keys,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Pad {
    Kick,
    Snare,
    Tom1,
    Tom2,
    Tom3,
    HiHat,
    Crash1,
    Crash2,
    Ride,
    Splash,
    China,
}

impl Pad {
    /// The places a pad can tell apart, the usual one first.
    fn zones(self) -> &'static [Zone] {
        use Zone::*;
        match self {
            Pad::Kick => &[Head],
            Pad::Snare => &[Head, Rim, SideStick],
            Pad::Tom1 | Pad::Tom2 | Pad::Tom3 => &[Head, Rim],
            Pad::HiHat => &[Bow, Edge, Foot],
            Pad::Crash1 | Pad::Crash2 | Pad::Ride | Pad::Splash | Pad::China => &[Bow, Edge, Cup],
        }
    }

    /// Damped by hand (the hi-hat has its pedal).
    fn chokes(self) -> bool {
        self != Pad::HiHat && self.zones()[0] == Zone::Bow
    }
}

/// Where on the pad.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Zone {
    /// A drum's head.
    Head,
    /// A rim shot.
    Rim,
    SideStick,
    /// A cymbal's surface.
    Bow,
    Edge,
    /// The ride's bell.
    Cup,
    /// The hi-hat closed with the pedal.
    Foot,
}

/// What a message means. `open` is 0 (closed) – 1 (open).
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Played {
    Hit {
        /// None: the kit does not know this note.
        #[serde(skip_serializing_if = "Option::is_none")]
        pad: Option<Pad>,
        #[serde(skip_serializing_if = "Option::is_none")]
        zone: Option<Zone>,
        velocity: u8,
        note: u8,
        /// The hi-hat's opening, when the instrument has told it.
        #[serde(skip_serializing_if = "Option::is_none")]
        open: Option<f32>,
        /// This is what the pad's last hit really was: put it in its place.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        replaces: bool,
    },
    /// The hi-hat's pedal moved.
    Pedal {
        open: f32,
    },
    /// A cymbal was damped by hand.
    Choke {
        pad: Pad,
    },
    NoteOn {
        key: u8,
        velocity: u8,
    },
    NoteOff {
        key: u8,
    },
    /// The damper pedal, 0 (up) – 1 (down).
    Sustain {
        depth: f32,
    },
}

impl Played {
    /// The General MIDI key a drum hit sounds as (#340); None = silent.
    pub fn gm_key(&self) -> Option<u8> {
        let &Played::Hit {
            pad: Some(pad),
            zone: Some(zone),
            note,
            open,
            ..
        } = self
        else {
            return None;
        };
        if pad == Pad::HiHat {
            return Some(match zone {
                Zone::Foot => 44,
                _ if open.is_some_and(|open| open >= 0.5) => 46,
                _ => 42,
            });
        }
        // One General MIDI knows as the same stays as it is (its two kicks,
        // its toms).
        static GM: LazyLock<Kit> = LazyLock::new(Kit::gm);
        let same = |n: &&KitNote| (n.pad, n.zone) == (pad, zone);
        if GM.notes.iter().filter(same).any(|n| n.note == note) {
            return Some(note);
        }
        Some(match (pad, zone) {
            (Pad::Kick, _) => 36,
            (Pad::Snare, Zone::Rim) => 40,
            (Pad::Snare, Zone::SideStick) => 37,
            (Pad::Snare, _) => 38,
            (Pad::Tom1, _) => 48,
            (Pad::Tom2, _) => 45,
            (Pad::Tom3, _) => 43,
            (Pad::Crash1, _) => 49,
            (Pad::Crash2, _) => 57,
            (Pad::Splash, _) => 55,
            (Pad::China, _) => 52,
            (Pad::Ride, Zone::Cup) => 53,
            (Pad::Ride, Zone::Edge) => 59,
            (Pad::Ride, _) => 51,
            (Pad::HiHat, _) => 42,
        })
    }
}

/// One note of a kit.
#[derive(Clone, Copy, Debug, PartialEq)]
struct KitNote {
    note: u8,
    pad: Pad,
    zone: Zone,
    /// The opening this note stands for (kits with a note per opening).
    open: Option<f32>,
}

/// A controller or a key's pressure that tells how open the hi-hat is.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Opening {
    /// The controller's number, or the key.
    number: u8,
    open_at: u8,
    closed_at: u8,
}

impl Opening {
    fn read(&self, value: u8) -> f32 {
        let (open, closed) = (f32::from(self.open_at), f32::from(self.closed_at));
        ((closed - f32::from(value)) / (closed - open)).clamp(0.0, 1.0)
    }
}

/// Which note is which pad. The channel is not looked at: an aD5 sends each
/// pad on its own channel or all on one, as it is set.
#[derive(Clone, Debug, PartialEq)]
pub struct Kit {
    notes: Vec<KitNote>,
    /// The key whose pressure damps a pad.
    chokes: Vec<(u8, Pad)>,
    /// The controller sent just before each hi-hat hit.
    hit_opening: Option<Opening>,
    /// The key whose pressure follows the pedal.
    pedal: Option<Opening>,
    /// (pedal's note, the note its shock sends).
    pedal_shock: Option<(u8, u8)>,
    /// Notes the person wants to see nothing of.
    ignored: Vec<u8>,
}

/// What a note of a kit is; without a pad, nothing (it is ignored).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KitChange {
    pub note: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pad: Option<Pad>,
    /// One the pad does not have is read as its usual one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zone: Option<Zone>,
}

/// What the page shows of a device's kit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct KitView {
    /// Every note the kit knows, by number.
    pub notes: Vec<KitChange>,
    /// What the person changed.
    pub changes: Vec<KitChange>,
}

/// The kits people changed, by device (port name): `drumkit.json`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Kits {
    devices: BTreeMap<String, Vec<KitChange>>,
}

impl Kits {
    /// Reads the saved JSON; an entry that does not read is left out.
    pub fn from_json(text: &str) -> Self {
        let value: serde_json::Value = serde_json::from_str(text).unwrap_or_default();
        let mut kits = Self::default();
        for (device, changes) in value["devices"].as_object().into_iter().flatten() {
            let changes = changes.as_array().into_iter().flatten();
            let read = |c: &serde_json::Value| serde_json::from_value(c.clone()).ok();
            kits.set(device, changes.filter_map(read).collect());
        }
        kits
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("kits serialize")
    }

    /// `changes` are all of the device's from now on; of two for one note the
    /// later counts, and what the kit has anyway is no change.
    pub fn set(&mut self, device: &str, changes: Vec<KitChange>) {
        let changes = tidy(&Kit::for_device(device), changes);
        if changes.is_empty() {
            self.devices.remove(device);
        } else {
            self.devices.insert(device.to_string(), changes);
        }
    }

    fn changes(&self, device: &str) -> &[KitChange] {
        self.devices.get(device).map_or(&[], Vec::as_slice)
    }

    /// The kit a device is read with, as a song's track keeps it
    /// ([`Kit::from_text`]; #340): `ad5, 49=crash2.bow, 31=-`.
    pub fn text(&self, device: &str) -> String {
        kit_text(Kit::base_name(device), self.changes(device))
    }

    /// The kit a device is read with.
    pub fn kit(&self, device: &str) -> Kit {
        Kit::for_device(device).changed(self.changes(device))
    }

    pub fn view(&self, device: &str) -> KitView {
        KitView {
            notes: self.kit(device).notes(),
            changes: self.changes(device).to_vec(),
        }
    }
}

fn kit_text(base: &str, changes: &[KitChange]) -> String {
    let mut text = base.to_string();
    for change in changes {
        let to = match (change.pad, change.zone) {
            (Some(pad), Some(zone)) => format!("{}.{}", name_of(pad), name_of(zone)),
            (Some(pad), None) => name_of(pad),
            (None, _) => "-".to_string(),
        };
        text += &format!(", {}={to}", change.note);
    }
    text
}

/// A song's track's kit as the drum grid shows and changes it (#340).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TrackKit {
    /// What the track's line keeps ([`Kit::from_text`]).
    pub text: String,
    #[serde(flatten)]
    pub view: KitView,
    /// The notes that say themselves how open the hi-hat is: (note, 0–1).
    pub openings: Vec<(u8, f32)>,
}

impl TrackKit {
    /// `text` as a line has it; `changes`, when given, are all of its changes
    /// from now on.
    pub fn new(text: &str, changes: Option<Vec<KitChange>>) -> Self {
        let (base, first, written) = Kit::read_text(text);
        let changes = tidy(&first, changes.unwrap_or(written));
        let kit = first.changed(&changes);
        let hat = |n: &&KitNote| n.pad == Pad::HiHat && n.zone != Zone::Foot;
        let openings = kit.notes.iter().filter(hat);
        let openings = openings.filter_map(|n| Some((n.note, n.open?))).collect();
        Self {
            text: kit_text(base, &changes),
            view: KitView {
                notes: kit.notes(),
                changes,
            },
            openings,
        }
    }
}

/// Of two changes for one note the later counts; what `first` has anyway is
/// no change.
fn tidy(first: &Kit, changes: Vec<KitChange>) -> Vec<KitChange> {
    let first = first.notes();
    let mut by_note = BTreeMap::new();
    for mut change in changes.into_iter().filter(|c| c.note < 0x80) {
        change.zone = change.pad.map(|pad| {
            let fits = |zone: &Zone| pad.zones().contains(zone);
            change.zone.filter(fits).unwrap_or(pad.zones()[0])
        });
        by_note.insert(change.note, change);
    }
    let changes = by_note.into_values();
    changes.filter(|c| !first.contains(c)).collect()
}

/// A pad's or a zone's name (as in the JSON), any case.
fn named<T: serde::de::DeserializeOwned>(name: &str, all: &[&str]) -> Option<T> {
    let name = all.iter().find(|n| n.eq_ignore_ascii_case(name))?;
    serde_json::from_value((*name).into()).ok()
}

fn name_of(value: impl Serialize) -> String {
    let value = serde_json::to_value(value).unwrap_or_default();
    value.as_str().unwrap_or_default().to_string()
}

const PADS: [&str; 11] = [
    "kick", "snare", "tom1", "tom2", "tom3", "hiHat", "crash1", "crash2", "ride", "splash", "china",
];
const ZONES: [&str; 7] = ["head", "rim", "sideStick", "bow", "edge", "cup", "foot"];

fn kit_notes(notes: &[(u8, Pad, Zone)]) -> Vec<KitNote> {
    let note = |&(note, pad, zone)| KitNote {
        note,
        pad,
        zone,
        open: None,
    };
    notes.iter().map(note).collect()
}

#[cfg(not(target_arch = "wasm32"))]
impl Kit {
    /// The controller that tells how open the hi-hat is, before each hit, and
    /// the value a hit is read with before any was told (closed).
    pub(crate) fn opening_controller(&self) -> Option<(u8, u8)> {
        self.hit_opening.map(|o| (o.number, o.closed_at))
    }

    /// How open (0–1) a hi-hat hit is, `told` the controller's value it is
    /// read with; None = no hit of the hi-hat's, or its pedal.
    pub(crate) fn opening(&self, note: u8, told: Option<u8>) -> Option<f32> {
        let n = self.notes.iter().find(|n| n.note == note)?;
        if n.pad != Pad::HiHat || n.zone == Zone::Foot {
            return None;
        }
        n.open.or_else(|| Some(self.hit_opening?.read(told?)))
    }

    /// The controller's value that says `open`.
    pub(crate) fn opening_value(&self, open: f32) -> Option<u8> {
        let o = self.hit_opening?;
        let (at_open, closed) = (f32::from(o.open_at), f32::from(o.closed_at));
        let value = closed + (at_open - closed) * open.clamp(0.0, 1.0);
        // To the open side: half open sounds open.
        Some(if at_open < closed {
            value.floor()
        } else {
            value.ceil()
        } as u8)
    }

    /// The note this one becomes when it is hit as open as that, in a kit
    /// with a note per opening.
    pub(crate) fn opened(&self, note: u8, open: f32) -> Option<u8> {
        self.notes.iter().find(|n| n.note == note)?.open?;
        let hat = |n: &&KitNote| n.pad == Pad::HiHat && n.zone != Zone::Foot;
        let far = |n: &KitNote| (n.open.unwrap_or(f32::INFINITY) - open).abs();
        let hats = self.notes.iter().filter(hat).filter(|n| n.open.is_some());
        // Half open is open, as it sounds.
        hats.min_by(|a, b| {
            far(a)
                .total_cmp(&far(b))
                .then(b.open.partial_cmp(&a.open).unwrap())
        })
        .map(|n| n.note)
    }

    /// A hi-hat's note that does not say itself how open it is (its pedal's
    /// has no opening).
    pub(crate) fn asks_opening(&self, note: u8) -> bool {
        let hat = |n: &KitNote| {
            n.note == note && n.pad == Pad::HiHat && n.zone != Zone::Foot && n.open.is_none()
        };
        self.notes.iter().any(hat)
    }
}

impl Kit {
    fn changed(mut self, changes: &[KitChange]) -> Self {
        for &KitChange { note, pad, zone } in changes {
            let before = self.notes.iter().position(|n| n.note == note);
            let before = before.map(|i| self.notes.remove(i));
            // Another pad's note is no shock, and shakes nothing.
            if let Some((pedal, shock)) = self.pedal_shock
                && (note == pedal || note == shock)
                && pad.is_some_and(|pad| pad != Pad::HiHat)
            {
                self.pedal_shock = None;
            }
            // The pressure of a cymbal's own note damps it; the pedal's key
            // stays the pedal's.
            self.chokes.retain(|(key, _)| *key != note);
            let Some(pad) = pad else {
                self.ignored.push(note);
                continue;
            };
            if pad.chokes() {
                self.chokes.push((note, pad));
            }
            self.notes.push(KitNote {
                note,
                pad,
                zone: zone.unwrap_or(pad.zones()[0]),
                // Still the closed or the open hi-hat's note.
                open: before.filter(|b| b.pad == pad).and_then(|b| b.open),
            });
        }
        self
    }

    /// Every note it knows, by number.
    fn notes(&self) -> Vec<KitChange> {
        let known = self.notes.iter().map(|n| KitChange {
            note: n.note,
            pad: Some(n.pad),
            zone: Some(n.zone),
        });
        let ignored = self.ignored.iter().map(|&note| KitChange {
            note,
            pad: None,
            zone: None,
        });
        let mut notes: Vec<_> = known.chain(ignored).collect();
        notes.sort_by_key(|n| n.note);
        notes
    }

    /// The kit to start with on a port.
    pub fn for_device(device: &str) -> Self {
        match Self::base_name(device) {
            "ad5" => Self::ad5(),
            _ => Self::gm(),
        }
    }

    fn base_name(device: &str) -> &'static str {
        if device.to_ascii_lowercase().contains("ad5") {
            "ad5"
        } else {
            "gm"
        }
    }

    /// Reads a track's `kit:` ([`Kits::text`]). General MIDI's when it names
    /// no kit known here; a change that does not read is left out.
    pub fn from_text(text: &str) -> Self {
        let (_, first, changes) = Self::read_text(text);
        first.changed(&changes)
    }

    /// The first kit's name, the kit, and what is changed in it.
    fn read_text(text: &str) -> (&'static str, Self, Vec<KitChange>) {
        let mut fields = text.split(',').map(str::trim);
        let (base, first) = match fields.next() {
            Some(name) if name.eq_ignore_ascii_case("ad5") => ("ad5", Self::ad5()),
            _ => ("gm", Self::gm()),
        };
        let change = |field: &str| {
            let (note, to) = field.split_once('=')?;
            let note = note.trim().parse().ok()?;
            let to = to.trim();
            if to == "-" {
                return Some(KitChange {
                    note,
                    pad: None,
                    zone: None,
                });
            }
            let (pad, zone) = to.split_once('.').unwrap_or((to, ""));
            Some(KitChange {
                note,
                pad: Some(named(pad.trim(), &PADS)?),
                zone: named(zone.trim(), &ZONES),
            })
        };
        let changes = tidy(&first, fields.filter_map(change).collect());
        (base, first, changes)
    }

    /// ATV aD5, as measured (design §2). AUX 1 is the second crash, AUX 2
    /// the splash.
    pub fn ad5() -> Self {
        use {Pad::*, Zone::*};
        Self {
            notes: kit_notes(&[
                (36, Kick, Head),
                (38, Snare, Head),
                (40, Snare, Rim),
                (37, Snare, SideStick),
                (48, Tom1, Head),
                (45, Tom2, Head),
                (43, Tom3, Head),
                (46, HiHat, Bow),
                (26, HiHat, Edge),
                (44, HiHat, Foot),
                // A cymbal is choked on its bow's note (the ride's 51), so
                // the crashes' 49 and 57 are their bows.
                (49, Crash1, Bow),
                (55, Crash1, Edge),
                (57, Crash2, Bow),
                (52, Crash2, Edge),
                (41, Splash, Bow),
                (39, Splash, Edge),
                (51, Ride, Bow),
                (53, Ride, Cup),
                (59, Ride, Edge),
            ]),
            chokes: vec![(49, Crash1), (57, Crash2), (41, Splash), (51, Ride)],
            hit_opening: Some(Opening {
                number: 1,
                open_at: 32,
                closed_at: 127,
            }),
            pedal: Some(Opening {
                number: 44,
                open_at: 0,
                closed_at: 85,
            }),
            pedal_shock: Some((44, 46)),
            ignored: Vec::new(),
        }
    }

    /// General MIDI's drum notes: a closed and an open hi-hat.
    pub fn gm() -> Self {
        use {Pad::*, Zone::*};
        let mut notes = kit_notes(&[
            (35, Kick, Head),
            (36, Kick, Head),
            (38, Snare, Head),
            (40, Snare, Rim),
            (37, Snare, SideStick),
            (50, Tom1, Head),
            (48, Tom1, Head),
            (47, Tom2, Head),
            (45, Tom2, Head),
            (43, Tom3, Head),
            (41, Tom3, Head),
            (49, Crash1, Bow),
            (57, Crash2, Bow),
            (55, Splash, Bow),
            (52, China, Bow),
            (51, Ride, Bow),
            (59, Ride, Edge),
            (53, Ride, Cup),
        ]);
        for (note, zone, open) in [(42, Bow, 0.0), (46, Bow, 1.0), (44, Foot, 0.0)] {
            notes.push(KitNote {
                note,
                pad: HiHat,
                zone,
                open: Some(open),
            });
        }
        // A cymbal is damped by the pressure of its own note.
        let chokes = notes
            .iter()
            .filter(|n| matches!(n.pad, Crash1 | Crash2 | Splash | China | Ride))
            .map(|n| (n.note, n.pad))
            .collect();
        Self {
            notes,
            chokes,
            hit_opening: None,
            pedal: None,
            pedal_shock: None,
            ignored: Vec::new(),
        }
    }
}

/// Which of the `hits` (µs, note) are only the shock of the hi-hat's pedal.
pub fn shocks(kit: &Kit, hits: &[(u64, u8)]) -> Vec<usize> {
    let Some((_, shock)) = kit.pedal_shock else {
        return Vec::new();
    };
    if kit.ignored.contains(&shock) {
        return Vec::new();
    }
    let mut reader = Reader::with(kit.clone());
    let mut found = Vec::new();
    let mut last = None;
    for (i, &(at, note)) in hits.iter().enumerate() {
        match reader.hit(at, note, 1) {
            None if note == shock => found.push(i),
            // It came before the pedal's own note.
            Some(Played::Hit { replaces: true, .. }) => found.extend(last.take()),
            _ if note == shock => last = Some(i),
            _ => {}
        }
    }
    found
}

/// Reads one port, message by message.
#[derive(Debug)]
pub struct Reader {
    /// None: as keys.
    kit: Option<Kit>,
    /// The last opening the hits' controller told.
    open: Option<f32>,
    /// When the pedal's note and its shock's last came (µs).
    last_pedal: Option<u64>,
    last_shock: Option<u64>,
}

impl Reader {
    /// `kits` say what the drums' notes are.
    pub fn new(played_as: PlayedAs, device: &str, kits: &Kits) -> Self {
        Self {
            kit: (played_as == PlayedAs::Drums).then(|| kits.kit(device)),
            open: None,
            last_pedal: None,
            last_shock: None,
        }
    }

    /// For a clip's notes (#340): the pedal's shocks were taken out when it
    /// was recorded ([`shocks`]), so every hit counts.
    pub fn recorded(kit: &Kit) -> Self {
        let mut reader = Self::with(kit.clone());
        reader.kit.as_mut().expect("drums").pedal_shock = None;
        reader
    }

    fn with(kit: Kit) -> Self {
        Self {
            kit: Some(kit),
            open: None,
            last_pedal: None,
            last_shock: None,
        }
    }

    /// The kit was changed: from the next hit on. Nothing for keys.
    pub fn set_kit(&mut self, kit: Kit) {
        if self.kit.is_some() {
            self.kit = Some(kit);
        }
    }

    /// What one message (status byte first) means, if it means anything
    /// here. `at` = when it came, in µs of a clock that never goes back.
    pub fn read(&mut self, at: u64, bytes: &[u8]) -> Option<Played> {
        let &[status, number, value, ..] = bytes else {
            return None;
        };
        if number >= 0x80 || value >= 0x80 {
            return None;
        }
        match (&self.kit, status & 0xF0) {
            (Some(_), 0x90) if value > 0 => self.hit(at, number, value),
            // A pad's note off comes by itself: it says nothing.
            (Some(kit), 0xA0) => {
                if let Some(pedal) = kit.pedal.filter(|p| p.number == number) {
                    return Some(Played::Pedal {
                        open: pedal.read(value),
                    });
                }
                let &(_, pad) = kit.chokes.iter().find(|(key, _)| *key == number)?;
                (value > 0).then_some(Played::Choke { pad })
            }
            (Some(kit), 0xB0) => {
                if let Some(opening) = kit.hit_opening.filter(|o| o.number == number) {
                    self.open = Some(opening.read(value));
                }
                None
            }
            (None, 0x90) if value > 0 => Some(Played::NoteOn {
                key: number,
                velocity: value,
            }),
            (None, 0x80 | 0x90) => Some(Played::NoteOff { key: number }),
            (None, 0xB0) if number == 64 => Some(Played::Sustain {
                depth: f32::from(value) / 127.0,
            }),
            _ => None,
        }
    }

    fn hit(&mut self, at: u64, note: u8, velocity: u8) -> Option<Played> {
        let kit = self.kit.as_ref()?;
        if kit.ignored.contains(&note) {
            return None;
        }
        let near = |last: Option<u64>| last.is_some_and(|t| at.saturating_sub(t) <= PEDAL_SHOCK_US);
        let mut replaces = false;
        if let Some((pedal, shock)) = kit.pedal_shock {
            if note == shock {
                if near(self.last_pedal) {
                    return None;
                }
                self.last_shock = Some(at);
            } else if note == pedal {
                // Taken once: the pedal's next note is a hit of its own.
                replaces = near(self.last_shock.take());
                self.last_pedal = Some(at);
            }
        }
        let known = kit.notes.iter().find(|n| n.note == note);
        if let Some((pedal, shock)) = kit.pedal_shock
            && note != pedal
            && note != shock
            && known.is_some_and(|n| n.pad == Pad::HiHat)
        {
            // Now the hi-hat's last hit is this one: a pedal must not
            // replace it.
            self.last_shock = None;
        }
        let open = known
            .filter(|n| n.pad == Pad::HiHat)
            .and_then(|n| n.open.or(self.open));
        Some(Played::Hit {
            pad: known.map(|n| n.pad),
            zone: known.map(|n| n.zone),
            velocity,
            note,
            open,
            replaces,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_all(reader: &mut Reader, messages: &[(u64, [u8; 3])]) -> Vec<Played> {
        messages
            .iter()
            .filter_map(|(at, bytes)| reader.read(*at, bytes))
            .collect()
    }

    fn hit(pad: Pad, zone: Zone, note: u8, velocity: u8, open: Option<f32>) -> Played {
        Played::Hit {
            pad: Some(pad),
            zone: Some(zone),
            velocity,
            note,
            open,
            replaces: false,
        }
    }

    // The messages below are taken from what an aD5 and a KORG D1 sent
    // (2026-12-28), times in µs.

    #[test]
    fn a_song_keeps_the_kit_of_a_device() {
        let mut kits = Kits::default();
        assert_eq!(kits.text("ATV aD5"), "ad5");
        assert_eq!(kits.text("TD-07"), "gm");
        let change = |note, pad, zone| KitChange { note, pad, zone };
        kits.set(
            "aD5",
            vec![
                change(49, Some(Pad::HiHat), Some(Zone::Foot)),
                change(38, Some(Pad::Snare), Some(Zone::SideStick)),
                change(31, None, None),
                // As it is anyway.
                change(36, Some(Pad::Kick), None),
            ],
        );
        let text = kits.text("aD5");
        assert_eq!(text, "ad5, 31=-, 38=snare.sideStick, 49=hiHat.foot");
        assert_eq!(Kit::from_text(&text), kits.kit("aD5"));
        assert_eq!(
            Kit::from_text(" AD5 ,38 = SNARE.sidestick,31=-, 49=hihat.foot,x, 200=kick, 5=bell"),
            kits.kit("aD5")
        );
        // The grid changes one note of it, the rest stays as written.
        let kit = TrackKit::new("ad5, 49=crash2.bow, 31=-", None);
        assert_eq!(kit.text, "ad5, 31=-, 49=crash2.bow");
        assert!(kit.openings.is_empty());
        let tom = KitChange {
            note: 31,
            pad: Some(Pad::Tom3),
            zone: None,
        };
        let changes = [kit.view.changes.clone(), vec![tom]].concat();
        let kit = TrackKit::new(&kit.text, Some(changes));
        assert_eq!(kit.text, "ad5, 31=tom3.head, 49=crash2.bow");
        assert_eq!(TrackKit::new(&kit.text, Some(vec![])).text, "ad5");
        let gm = TrackKit::new("", None);
        assert_eq!(
            (gm.text.as_str(), gm.openings),
            ("gm", vec![(42, 0.0), (46, 1.0)])
        );
        assert_eq!(Kit::from_text("td07"), Kit::gm());
        assert_eq!(Kit::from_text(""), Kit::gm());
        // Every pad and zone has a name to be written by.
        for pad in PADS {
            let pad: Pad = named(pad, &PADS).unwrap();
            for zone in pad.zones() {
                assert_eq!(named::<Zone>(&name_of(zone), &ZONES), Some(*zone));
            }
        }
    }

    #[test]
    fn every_drum_has_a_general_midi_key() {
        for kit in [Kit::ad5(), Kit::gm()] {
            for n in &kit.notes {
                let played = hit(n.pad, n.zone, n.note, 90, n.open);
                let key = played.gm_key().unwrap();
                let gm = Kit::gm();
                let gm = gm.notes.iter().find(|g| g.note == key).unwrap();
                assert_eq!(gm.pad, n.pad, "{n:?}");
                if kit == Kit::gm() {
                    assert_eq!(key, n.note);
                }
            }
        }
        assert_eq!(
            hit(Pad::HiHat, Zone::Edge, 26, 1, Some(0.4)).gm_key(),
            Some(42)
        );
        assert_eq!(
            hit(Pad::HiHat, Zone::Edge, 26, 1, Some(0.5)).gm_key(),
            Some(46)
        );
        assert_eq!(hit(Pad::HiHat, Zone::Bow, 46, 1, None).gm_key(), Some(42));
    }

    #[test]
    fn an_ad5_chokes_a_cymbal_on_its_bow() {
        let kit = Kit::ad5();
        for (note, pad) in &kit.chokes {
            let bow = kit.notes.iter().find(|n| n.note == *note);
            assert_eq!(bow.map(|n| (n.pad, n.zone)), Some((*pad, Zone::Bow)));
        }
    }

    #[test]
    fn an_ad5_tells_its_pads_zones_and_chokes() {
        let mut r = Reader::new(PlayedAs::Drums, "aD5", &Kits::default());
        let played = read_all(
            &mut r,
            &[
                (0, [0x90, 36, 83]),
                (66_000, [0x80, 36, 0]),
                (1_000_000, [0x91, 37, 107]),
                (2_000_000, [0x96, 55, 94]),
                (2_069_000, [0x86, 55, 0]),
                (2_248_000, [0xA6, 49, 48]),
                (3_000_000, [0x97, 51, 72]),
                (3_500_000, [0xA7, 51, 48]),
                (3_600_000, [0xA7, 51, 0]),
            ],
        );
        assert_eq!(
            played,
            [
                hit(Pad::Kick, Zone::Head, 36, 83, None),
                hit(Pad::Snare, Zone::SideStick, 37, 107, None),
                hit(Pad::Crash1, Zone::Edge, 55, 94, None),
                Played::Choke { pad: Pad::Crash1 },
                hit(Pad::Ride, Zone::Bow, 51, 72, None),
                Played::Choke { pad: Pad::Ride },
            ]
        );
    }

    #[test]
    fn an_ad5_hi_hat_is_as_open_as_the_controller_before_it_says() {
        let mut r = Reader::new(PlayedAs::Drums, "aD5", &Kits::default());
        let mut open_of = |messages: &[(u64, [u8; 3])]| match read_all(&mut r, messages)[..] {
            [Played::Hit { open, .. }] => open,
            ref other => panic!("{other:?}"),
        };
        // Nothing told yet.
        assert_eq!(open_of(&[(0, [0x95, 46, 20])]), None);
        assert_eq!(
            open_of(&[(500_000, [0xB5, 1, 32]), (500_000, [0x95, 46, 20])]),
            Some(1.0)
        );
        // Wider than what counts as open.
        assert_eq!(
            open_of(&[(900_000, [0xB5, 1, 27]), (900_000, [0x95, 26, 60])]),
            Some(1.0)
        );
        // The SAME note, closed.
        assert_eq!(
            open_of(&[(1_500_000, [0xB5, 1, 127]), (1_500_000, [0x95, 46, 33])]),
            Some(0.0)
        );
        let half = open_of(&[(2_000_000, [0xB5, 1, 75]), (2_000_000, [0x95, 26, 34])]).unwrap();
        assert!((0.5..0.6).contains(&half), "{half}");
        // The pedal moves without a hit.
        assert_eq!(
            r.read(3_000_000, &[0xA5, 44, 85]),
            Some(Played::Pedal { open: 0.0 })
        );
        assert_eq!(
            r.read(3_100_000, &[0xA5, 44, 0]),
            Some(Played::Pedal { open: 1.0 })
        );
    }

    #[test]
    fn a_press_of_the_ad5_pedal_is_one_hit() {
        let mut r = Reader::new(PlayedAs::Drums, "aD5", &Kits::default());
        // The bow's note after the pedal's, twice.
        let played = read_all(
            &mut r,
            &[
                (0, [0xB5, 1, 127]),
                (0, [0x95, 44, 30]),
                (100, [0xB5, 1, 104]),
                (100, [0x95, 46, 2]),
                (7_000, [0xB5, 1, 127]),
                (7_000, [0x95, 46, 62]),
                (22_000, [0xA5, 44, 35]),
            ],
        );
        assert_eq!(played.len(), 2, "{played:?}");
        assert_eq!(played[0], hit(Pad::HiHat, Zone::Foot, 44, 30, Some(0.0)));
        assert!(matches!(played[1], Played::Pedal { .. }));

        // Before it; then a splash, 50 ms on, is a hit of its own.
        let played = read_all(
            &mut r,
            &[
                (3_000_000, [0xB5, 1, 96]),
                (3_000_000, [0x95, 46, 55]),
                (3_000_300, [0xB5, 1, 127]),
                (3_000_300, [0x95, 44, 18]),
                (3_050_000, [0xB5, 1, 0]),
                (3_050_000, [0x95, 44, 18]),
            ],
        );
        let foot = |open, replaces| Played::Hit {
            pad: Some(Pad::HiHat),
            zone: Some(Zone::Foot),
            velocity: 18,
            note: 44,
            open: Some(open),
            replaces,
        };
        assert_eq!(played.len(), 3, "{played:?}");
        assert_eq!(played[1..], [foot(0.0, true), foot(1.0, false)]);

        // A stick's hit after the pedal is one of its own.
        assert!(r.read(3_061_000, &[0x95, 46, 40]).is_some());

        // The edge, struck between the two, is never replaced.
        r.read(4_000_000, &[0x95, 46, 40]);
        r.read(4_002_000, &[0x95, 26, 90]);
        assert!(matches!(
            r.read(4_004_000, &[0x95, 44, 20]),
            Some(Played::Hit {
                replaces: false,
                ..
            })
        ));
    }

    #[test]
    fn other_drums_are_read_as_general_midi() {
        let mut r = Reader::new(PlayedAs::Drums, "TD-17", &Kits::default());
        let played = read_all(
            &mut r,
            &[
                (0, [0x99, 42, 90]),
                (1_000, [0x99, 44, 50]),
                (2_000, [0x99, 46, 90]),
                (3_000, [0x99, 49, 100]),
                (4_000, [0xA9, 49, 127]),
                (5_000, [0x99, 22, 70]),
            ],
        );
        assert_eq!(
            played,
            [
                hit(Pad::HiHat, Zone::Bow, 42, 90, Some(0.0)),
                hit(Pad::HiHat, Zone::Foot, 44, 50, Some(0.0)),
                // No pedal shock is taken out here.
                hit(Pad::HiHat, Zone::Bow, 46, 90, Some(1.0)),
                hit(Pad::Crash1, Zone::Bow, 49, 100, None),
                Played::Choke { pad: Pad::Crash1 },
                // Not in the kit: told, with its number.
                Played::Hit {
                    pad: None,
                    zone: None,
                    velocity: 70,
                    note: 22,
                    open: None,
                    replaces: false,
                },
            ]
        );
    }

    fn change(note: u8, pad: Option<Pad>, zone: Option<Zone>) -> KitChange {
        KitChange { note, pad, zone }
    }

    #[test]
    fn a_changed_kit_reads_its_notes_anew() {
        let mut kits = Kits::default();
        kits.set(
            "TD-17",
            vec![
                change(22, Some(Pad::HiHat), Some(Zone::Edge)),
                change(47, None, None),
                change(49, Some(Pad::China), None),
                change(42, Some(Pad::HiHat), Some(Zone::Edge)),
                change(51, Some(Pad::Tom1), Some(Zone::Cup)), // a tom has none
            ],
        );
        let mut r = Reader::new(PlayedAs::Drums, "TD-17", &kits);
        let messages = [
            (0, [0x99, 22, 90]),
            (1, [0x99, 47, 90]), // ignored
            (2, [0x99, 49, 90]),
            (3, [0xA9, 49, 90]),
            (4, [0x99, 42, 90]),
            (5, [0x99, 51, 90]),
            (6, [0xA9, 51, 90]), // no cymbal any more
            (7, [0x99, 38, 90]),
        ];
        assert_eq!(
            read_all(&mut r, &messages),
            [
                hit(Pad::HiHat, Zone::Edge, 22, 90, None),
                hit(Pad::China, Zone::Bow, 49, 90, None),
                Played::Choke { pad: Pad::China },
                // Still the closed one.
                hit(Pad::HiHat, Zone::Edge, 42, 90, Some(0.0)),
                hit(Pad::Tom1, Zone::Head, 51, 90, None),
                hit(Pad::Snare, Zone::Head, 38, 90, None),
            ]
        );
        // Another device has its own.
        assert_eq!(kits.kit("TD-07"), Kit::gm());
        // Changed while it is read; keys know no kit.
        r.set_kit(Kit::gm());
        assert!(r.read(8, &[0x99, 47, 90]).is_some());
        let mut keys = Reader::new(PlayedAs::Keys, "TD-17", &kits);
        keys.set_kit(Kit::gm());
        assert!(matches!(
            keys.read(9, &[0x99, 47, 90]),
            Some(Played::NoteOn { .. })
        ));
    }

    #[test]
    fn an_ad5_keeps_its_pedal_and_openings_with_a_changed_kit() {
        let mut kits = Kits::default();
        kits.set(
            "aD5",
            vec![
                change(40, Some(Pad::Snare), Some(Zone::SideStick)),
                change(37, Some(Pad::Snare), Some(Zone::Rim)),
                change(26, Some(Pad::HiHat), Some(Zone::Bow)),
            ],
        );
        let mut r = Reader::new(PlayedAs::Drums, "aD5", &kits);
        let messages = [
            (0, [0x91, 40, 90]),
            (1, [0xB5, 1, 127]),
            (1, [0x95, 26, 90]),
            (100_000, [0x95, 44, 30]),
            (100_100, [0x95, 46, 2]), // the pedal's shock
            (100_200, [0xA5, 44, 85]),
            (100_300, [0xA6, 49, 48]),
        ];
        assert_eq!(
            read_all(&mut r, &messages),
            [
                hit(Pad::Snare, Zone::SideStick, 40, 90, None),
                hit(Pad::HiHat, Zone::Bow, 26, 90, Some(0.0)),
                hit(Pad::HiHat, Zone::Foot, 44, 30, Some(0.0)),
                Played::Pedal { open: 0.0 },
                Played::Choke { pad: Pad::Crash1 },
            ]
        );
    }

    #[test]
    fn a_pedals_note_given_to_another_pad_takes_no_hit_away() {
        for (note, order) in [(46, [44, 46]), (44, [46, 44])] {
            let mut kits = Kits::default();
            kits.set("aD5", vec![change(note, Some(Pad::Tom1), None)]);
            let mut r = Reader::new(PlayedAs::Drums, "aD5", &kits);
            let messages = [(0, [0x90, order[0], 90]), (100, [0x90, order[1], 80])];
            let played = read_all(&mut r, &messages);
            assert_eq!(played.len(), 2);
            assert_eq!(played[1], hit(Pad::Tom1, Zone::Head, note, 80, None));
        }
    }

    #[test]
    fn kits_are_read_as_saved_and_only_changes_are_kept() {
        let mut kits = Kits::default();
        kits.set(
            "aD5",
            vec![
                change(38, Some(Pad::Snare), Some(Zone::Head)), // as it was
                change(47, Some(Pad::Tom1), None),
                change(47, Some(Pad::Tom2), None), // the later one
                change(200, Some(Pad::Tom2), None),
                change(39, None, Some(Zone::Edge)),
            ],
        );
        let view = kits.view("aD5");
        assert_eq!(
            view.changes,
            [
                change(39, None, None),
                change(47, Some(Pad::Tom2), Some(Zone::Head)),
            ]
        );
        assert_eq!(view.notes.len(), Kit::ad5().notes().len() + 1);
        assert!(view.notes.is_sorted_by_key(|n| n.note));
        assert!(view.notes.contains(&change(39, None, None)));
        assert_eq!(Kits::from_json(&kits.to_json()), kits);
        let json = kits.to_json().replace([' ', '\n'], "");
        assert_eq!(
            json,
            r#"{"devices":{"aD5":[{"note":39},{"note":47,"pad":"tom2","zone":"head"}]}}"#
        );

        // What a later app wrote is left out, the rest read.
        let odd = r#"{"devices": {"aD5": [{"note": 47, "pad": "gong"},
            {"note": 50, "pad": "tom1"}, 3], "x": 1}}"#;
        assert_eq!(
            Kits::from_json(odd).view("aD5").changes,
            [change(50, Some(Pad::Tom1), Some(Zone::Head))]
        );
        for broken in ["", "[]", "{", r#"{"devices": 3}"#] {
            assert_eq!(Kits::from_json(broken), Kits::default());
        }

        // Back to how it was: nothing is kept.
        kits.set("aD5", Vec::new());
        assert_eq!(kits, Kits::default());
    }

    #[test]
    fn every_note_of_a_kit_has_a_place_its_pad_has() {
        for kit in [Kit::ad5(), Kit::gm()] {
            for n in &kit.notes {
                assert!(n.pad.zones().contains(&n.zone), "{n:?}");
            }
        }
    }

    #[test]
    fn keys_have_a_length_and_a_damper() {
        let mut r = Reader::new(PlayedAs::Keys, "UM-ONE", &Kits::default());
        let played = read_all(
            &mut r,
            &[
                (0, [0x90, 60, 63]),
                (1, [0xB0, 64, 127]),
                (2, [0x80, 60, 64]),
                (3, [0x90, 108, 76]),
                (4, [0x90, 108, 0]), // a note off as a note on
                (5, [0xB0, 64, 0]),
                (6, [0xB0, 1, 50]),
                (7, [0xA0, 60, 50]),
            ],
        );
        assert_eq!(
            played,
            [
                Played::NoteOn {
                    key: 60,
                    velocity: 63
                },
                Played::Sustain { depth: 1.0 },
                Played::NoteOff { key: 60 },
                Played::NoteOn {
                    key: 108,
                    velocity: 76
                },
                Played::NoteOff { key: 108 },
                Played::Sustain { depth: 0.0 },
            ]
        );
    }

    #[test]
    fn what_is_not_a_whole_message_is_left_out() {
        for played_as in [PlayedAs::Drums, PlayedAs::Keys] {
            let mut r = Reader::new(played_as, "aD5", &Kits::default());
            for bytes in [&[][..], &[0x90], &[0x90, 36], &[0x90, 200, 1], &[0xF8]] {
                assert_eq!(r.read(0, bytes), None);
            }
        }
    }

    #[test]
    fn the_json_is_what_the_page_reads() {
        let json = |p: &Played| serde_json::to_string(p).unwrap();
        assert_eq!(
            json(&hit(Pad::HiHat, Zone::SideStick, 46, 20, Some(0.5))),
            r#"{"type":"hit","pad":"hiHat","zone":"sideStick","velocity":20,"note":46,"open":0.5}"#
        );
        assert_eq!(
            json(&Played::NoteOff { key: 60 }),
            r#"{"type":"noteOff","key":60}"#
        );
        assert_eq!(
            serde_json::from_str::<PlayedAs>(r#""drums""#).unwrap(),
            PlayedAs::Drums
        );
    }
}
