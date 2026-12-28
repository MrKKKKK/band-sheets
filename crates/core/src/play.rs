//! What is played on a MIDI instrument, for the visualizer (issue #315,
//! docs/midi-visualizer-design.md §3). Platform-free like [`crate::midi`],
//! which reads the same messages as controls: a [`Reader`] reads ONE port
//! as drums (with a [`Kit`] saying what each note is) or as keys.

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
}

fn kit_notes(notes: &[(u8, Pad, Zone)]) -> Vec<KitNote> {
    let note = |&(note, pad, zone)| KitNote {
        note,
        pad,
        zone,
        open: None,
    };
    notes.iter().map(note).collect()
}

impl Kit {
    /// The kit to start with on a port.
    pub fn for_device(device: &str) -> Self {
        if device.to_ascii_lowercase().contains("ad5") {
            Self::ad5()
        } else {
            Self::gm()
        }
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
        }
    }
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
    pub fn new(played_as: PlayedAs, device: &str) -> Self {
        Self {
            kit: (played_as == PlayedAs::Drums).then(|| Kit::for_device(device)),
            open: None,
            last_pedal: None,
            last_shock: None,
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
    fn an_ad5_chokes_a_cymbal_on_its_bow() {
        let kit = Kit::ad5();
        for (note, pad) in &kit.chokes {
            let bow = kit.notes.iter().find(|n| n.note == *note);
            assert_eq!(bow.map(|n| (n.pad, n.zone)), Some((*pad, Zone::Bow)));
        }
    }

    #[test]
    fn an_ad5_tells_its_pads_zones_and_chokes() {
        let mut r = Reader::new(PlayedAs::Drums, "aD5");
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
        let mut r = Reader::new(PlayedAs::Drums, "aD5");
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
        let mut r = Reader::new(PlayedAs::Drums, "aD5");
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
        let mut r = Reader::new(PlayedAs::Drums, "TD-17");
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

    #[test]
    fn keys_have_a_length_and_a_damper() {
        let mut r = Reader::new(PlayedAs::Keys, "UM-ONE");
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
            let mut r = Reader::new(played_as, "aD5");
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
