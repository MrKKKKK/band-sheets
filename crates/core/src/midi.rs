//! MIDI controls (issue #217, D2): what a MIDI message is, when it counts as a
//! press, and which app action a press is mapped to. Platform-free: the
//! desktop opens the ports (`midir`) and hands every message to [`Presses`],
//! then looks the press up in [`Mappings`]. The mappings are saved per
//! device (never in a song) as the JSON of [`Mappings`].

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

/// What a control sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TriggerKind {
    /// A key or pad: note on with a velocity above 0.
    Note,
    /// A button / footswitch on a control change: the value rising to 64
    /// or above (the MIDI convention for "on").
    Cc,
    /// A program change: every message is a press.
    Program,
}

/// One control of one channel, as the learn mode records it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub kind: TriggerKind,
    /// Note, controller or program number, 0–127.
    pub number: u8,
    /// MIDI channel as people count it, 1–16.
    pub channel: u8,
}

/// A channel message reduced to what the controls need.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Message {
    pub trigger: Trigger,
    /// Velocity (note on; 0 for a note off), controller value or 0.
    pub value: u8,
}

/// Reads one MIDI message (status byte first, as `midir` delivers them).
/// Everything that is not a note, a control change or a program change
/// (clock, sysex, pitch bend, aftertouch…) gives `None`.
pub fn parse(bytes: &[u8]) -> Option<Message> {
    let (&status, data) = bytes.split_first()?;
    if !(0x80..0xF0).contains(&status) {
        return None;
    }
    let channel = (status & 0x0F) + 1;
    let data_byte = |i: usize| data.get(i).copied().filter(|b| *b < 0x80);
    let (kind, number, value) = match status & 0xF0 {
        0x80 => (TriggerKind::Note, data_byte(0)?, 0),
        0x90 => (TriggerKind::Note, data_byte(0)?, data_byte(1)?),
        0xB0 => (TriggerKind::Cc, data_byte(0)?, data_byte(1)?),
        0xC0 => (TriggerKind::Program, data_byte(0)?, 0),
        _ => return None,
    };
    Some(Message {
        trigger: Trigger {
            kind,
            number,
            channel,
        },
        value,
    })
}

/// What a control did.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// Pressed; an [`Phase::Up`] follows when it is let go of.
    Down,
    Up,
    /// Pressed by a control that never says it was let go of (a program
    /// change): a held action opens and shuts by turns.
    Toggle,
}

/// Tells presses and releases from the other messages of one input port: a
/// note on / off, a program change (a press without a release), and a
/// controller crossing 64 (a footswitch sends 127 then 0 per press; a held
/// one does not repeat). A controller is taken as up until it is seen.
#[derive(Debug, Default)]
pub struct Presses {
    held: HashSet<(u8, u8)>,
}

impl Presses {
    pub fn new() -> Self {
        Self::default()
    }

    /// The control this message presses or lets go of, if it does.
    pub fn read(&mut self, message: &Message) -> Option<(Trigger, Phase)> {
        let t = message.trigger;
        let phase = match t.kind {
            TriggerKind::Note if message.value > 0 => Phase::Down,
            TriggerKind::Note => Phase::Up,
            TriggerKind::Program => Phase::Toggle,
            TriggerKind::Cc => {
                let key = (t.channel, t.number);
                if message.value >= 64 {
                    self.held.insert(key).then_some(Phase::Down)?
                } else {
                    self.held.remove(&key).then_some(Phase::Up)?
                }
            }
        };
        Some((t, phase))
    }

    /// The message bytes, parsed and read in one go.
    pub fn read_bytes(&mut self, bytes: &[u8]) -> Option<(Trigger, Phase)> {
        parse(bytes).and_then(|m| self.read(&m))
    }
}

/// The app actions a control can be mapped to. Kept as strings in the JSON
/// so an older app keeps (and ignores) an action it does not know.
pub const ACTIONS: &[&str] = &[
    VIEWER_NEXT,
    VIEWER_PREV,
    VIEWER_TOGGLE_PLAY,
    SESSION_MUTE_DRUMS,
    SESSION_MUTE_BASS,
    SESSION_MUTE_CHORDS,
    SESSION_MUTE_LEAD,
    SESSION_CLICK,
    SESSION_SCENE_WITHOUT_MINE,
    SESSION_SCENE_RHYTHM,
    SESSION_SCENE_LEAD,
    SESSION_SCENE_ALL,
    SESSION_TALK,
    SESSION_NEXT_SECTION,
    SESSION_PREV_SECTION,
    SESSION_NEXT_SONG,
    SESSION_PREV_SONG,
];

/// The viewer's 次へ: the next page, or a scroll down (as the pedal keys).
pub const VIEWER_NEXT: &str = "viewer.next";
/// The viewer's 前へ.
pub const VIEWER_PREV: &str = "viewer.prev";
/// The viewer's auto-scroll 再生 / 一時停止.
pub const VIEWER_TOGGLE_PLAY: &str = "viewer.togglePlay";

// Session mode (D5-3b, #231): only while the session mode is on. A mute
// toggles every part of that instrument, so one control works in every song.
/// Mutes / unmutes the drum parts.
pub const SESSION_MUTE_DRUMS: &str = "session.mute.drums";
/// Mutes / unmutes the bass parts.
pub const SESSION_MUTE_BASS: &str = "session.mute.bass";
/// Mutes / unmutes the chord parts.
pub const SESSION_MUTE_CHORDS: &str = "session.mute.chords";
/// Mutes / unmutes the melody (lead) parts.
pub const SESSION_MUTE_LEAD: &str = "session.mute.lead";
/// The metronome click on / off.
pub const SESSION_CLICK: &str = "session.click";
/// The scene 「自分のパートを抜く」.
pub const SESSION_SCENE_WITHOUT_MINE: &str = "session.scene.withoutMine";
/// The scene 「リズム隊だけ」.
pub const SESSION_SCENE_RHYTHM: &str = "session.scene.rhythm";
/// The scene 「メロディだけ」.
pub const SESSION_SCENE_LEAD: &str = "session.scene.lead";
/// The scene 「全部」.
pub const SESSION_SCENE_ALL: &str = "session.scene.all";
/// Push to talk (D8-4, #283): open while the control is held.
pub const SESSION_TALK: &str = "session.talk";
/// The start of the next section.
pub const SESSION_NEXT_SECTION: &str = "session.nextSection";
/// The start of the previous section.
pub const SESSION_PREV_SECTION: &str = "session.prevSection";
/// The setlist's next song (D8-5, #240).
pub const SESSION_NEXT_SONG: &str = "session.nextSong";
/// The setlist's previous song.
pub const SESSION_PREV_SONG: &str = "session.prevSong";

/// One action's control.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mapping {
    pub action: String,
    pub trigger: Trigger,
    /// The input port it was learned on; `None` = any port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
}

/// This device's mappings (`midi.json` on the desktop).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mappings {
    pub version: u32,
    pub mappings: Vec<Mapping>,
}

impl Default for Mappings {
    fn default() -> Self {
        Self {
            version: 1,
            mappings: Vec::new(),
        }
    }
}

impl Mappings {
    /// Reads the saved JSON. A file that does not read gives no mappings
    /// (the person maps the controls again) rather than an error.
    pub fn from_json(text: &str) -> Self {
        serde_json::from_str(text).unwrap_or_default()
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("mappings serialize")
    }

    /// The action a press on `device` is mapped to. A mapping learned on a
    /// port matches only that port's name; one without a port matches any.
    pub fn action_for(&self, trigger: &Trigger, device: &str) -> Option<&str> {
        self.mappings
            .iter()
            .find(|m| m.trigger == *trigger && m.device.as_deref().is_none_or(|d| d == device))
            .map(|m| m.action.as_str())
    }

    /// Maps `action` to the control. The action loses its old control, and
    /// another action on the same control loses it: one press = one action.
    pub fn set(&mut self, action: &str, trigger: Trigger, device: Option<String>) {
        self.mappings
            .retain(|m| m.action != action && !(m.trigger == trigger && m.device == device));
        self.mappings.push(Mapping {
            action: action.to_string(),
            trigger,
            device,
        });
    }

    /// Takes the action's control away. Returns whether it had one.
    pub fn clear(&mut self, action: &str) -> bool {
        let before = self.mappings.len();
        self.mappings.retain(|m| m.action != action);
        self.mappings.len() != before
    }

    pub fn get(&self, action: &str) -> Option<&Mapping> {
        self.mappings.iter().find(|m| m.action == action)
    }
}

/// Whether `action` is one this app can map.
pub fn is_action(action: &str) -> bool {
    ACTIONS.contains(&action)
}

/// Whether `action` lasts while its control is held, so that its release
/// matters too.
pub fn is_held_action(action: &str) -> bool {
    action == SESSION_TALK
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cc(number: u8, channel: u8) -> Trigger {
        Trigger {
            kind: TriggerKind::Cc,
            number,
            channel,
        }
    }

    #[test]
    fn reads_notes_controllers_and_programs() {
        assert_eq!(
            parse(&[0x90, 60, 100]),
            Some(Message {
                trigger: Trigger {
                    kind: TriggerKind::Note,
                    number: 60,
                    channel: 1
                },
                value: 100
            })
        );
        assert_eq!(parse(&[0x8F, 60, 64]).unwrap().value, 0);
        assert_eq!(parse(&[0x8F, 60, 64]).unwrap().trigger.channel, 16);
        assert_eq!(parse(&[0xB0, 64, 127]).unwrap().trigger, cc(64, 1));
        assert_eq!(
            parse(&[0xC2, 5]).unwrap().trigger,
            Trigger {
                kind: TriggerKind::Program,
                number: 5,
                channel: 3
            }
        );
    }

    #[test]
    fn ignores_what_is_not_a_control() {
        for bytes in [
            &[][..],
            &[0xF8],             // clock
            &[0xF0, 1, 2, 0xF7], // sysex
            &[0xE0, 0, 64],      // pitch bend
            &[0xD0, 10],         // channel pressure
            &[0x90, 60],         // cut short
            &[0xB0, 0x80, 1],    // data byte with the top bit
            &[0x40, 1, 2],       // no status
        ] {
            assert_eq!(parse(bytes), None, "{bytes:?}");
        }
    }

    #[test]
    fn a_footswitch_presses_and_releases_once_per_step() {
        let mut p = Presses::new();
        // Up before it was ever down: nothing.
        assert_eq!(p.read_bytes(&[0xB0, 64, 0]), None);
        assert_eq!(
            p.read_bytes(&[0xB0, 64, 127]),
            Some((cc(64, 1), Phase::Down))
        );
        // Held: no repeat; a second "on" without an "off" is not a press.
        assert_eq!(p.read_bytes(&[0xB0, 64, 127]), None);
        assert_eq!(p.read_bytes(&[0xB0, 64, 63]), Some((cc(64, 1), Phase::Up)));
        assert_eq!(p.read_bytes(&[0xB0, 64, 0]), None);
        assert_eq!(
            p.read_bytes(&[0xB0, 64, 100]),
            Some((cc(64, 1), Phase::Down))
        );
        // Another channel is another control.
        assert_eq!(
            p.read_bytes(&[0xB1, 64, 127]),
            Some((cc(64, 2), Phase::Down))
        );
    }

    #[test]
    fn notes_have_a_release_and_programs_have_none() {
        let mut p = Presses::new();
        let mut phase = |bytes: &[u8]| p.read_bytes(bytes).map(|(_, phase)| phase);
        assert_eq!(phase(&[0x90, 36, 90]), Some(Phase::Down));
        assert_eq!(phase(&[0x90, 36, 0]), Some(Phase::Up)); // note off as note on
        assert_eq!(phase(&[0x80, 36, 0]), Some(Phase::Up));
        assert_eq!(phase(&[0xC0, 1]), Some(Phase::Toggle));
    }

    #[test]
    fn one_control_maps_to_one_action() {
        let mut m = Mappings::default();
        m.set(VIEWER_NEXT, cc(64, 1), Some("FS-6".into()));
        m.set(VIEWER_PREV, cc(65, 1), None);
        assert_eq!(m.action_for(&cc(64, 1), "FS-6"), Some(VIEWER_NEXT));
        // Learned on another port: not this one.
        assert_eq!(m.action_for(&cc(64, 1), "nanoKONTROL2"), None);
        // No port: any port.
        assert_eq!(m.action_for(&cc(65, 1), "nanoKONTROL2"), Some(VIEWER_PREV));

        // Re-learning PREV on NEXT's control takes it from NEXT.
        m.set(VIEWER_PREV, cc(64, 1), Some("FS-6".into()));
        assert_eq!(m.get(VIEWER_NEXT), None);
        assert_eq!(m.action_for(&cc(64, 1), "FS-6"), Some(VIEWER_PREV));
        assert_eq!(m.mappings.len(), 1);

        assert!(m.clear(VIEWER_PREV));
        assert!(!m.clear(VIEWER_PREV));
        assert!(m.mappings.is_empty());
    }

    #[test]
    fn the_json_round_trips_and_a_bad_file_is_empty() {
        let mut m = Mappings::default();
        m.set(VIEWER_TOGGLE_PLAY, cc(80, 10), Some("Pedal".into()));
        m.set(VIEWER_NEXT, cc(81, 10), None);
        let json = m.to_json();
        assert!(json.contains("\"kind\": \"cc\""));
        assert!(json.contains("\"action\": \"viewer.togglePlay\""));
        assert_eq!(Mappings::from_json(&json), m);
        assert_eq!(Mappings::from_json("{not json"), Mappings::default());
        // An action this app does not know is kept.
        let other = r#"{"version":1,"mappings":[{"action":"mixer.mute","trigger":{"kind":"note","number":1,"channel":1}}]}"#;
        assert_eq!(Mappings::from_json(other).mappings.len(), 1);
        assert!(!is_action("mixer.mute"));
        assert!(is_action(VIEWER_NEXT));
        assert!(is_action(SESSION_SCENE_RHYTHM));
        assert!(is_action(SESSION_NEXT_SONG) && is_action("session.prevSong"));
        assert!(is_action("session.mute.drums"));
        assert!(is_action(SESSION_TALK) && is_held_action(SESSION_TALK));
        assert!(!is_held_action(SESSION_CLICK));
    }
}
