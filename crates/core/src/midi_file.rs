//! A `.mid` file from another program (issue #340, D11, docs/midi-design.md
//! §4): which tracks it makes in a song, each with its clip, and the tempo
//! it was written at. Desktop only, like [`crate::midi_clip`].

use std::collections::{BTreeMap, BTreeSet};

use midly::{Format, MetaMessage, Smf, TrackEvent, TrackEventKind};

use crate::midi_clip::{MidiClip, NotMidi, TICKS_PER_QUARTER, file_tick, open, read_track};

/// The channel General MIDI keeps for drums (the tenth).
const DRUMS: u8 = 9;
/// The tempo of a file until it says one (120).
const FIRST_TEMPO: u32 = 500_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileTrack {
    /// Empty when the file says none, or one that cannot be read.
    pub name: String,
    pub drums: bool,
    /// The first instrument it asks for.
    pub program: Option<u8>,
    pub clip: MidiClip,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MidiFile {
    /// The ones with notes, in the file's order.
    pub tracks: Vec<FileTrack>,
    /// (tick, µs a quarter) where the tempo changes; the first one is at 0.
    /// Empty when the file says no tempo.
    pub tempos: Vec<(u32, u32)>,
}

impl MidiFile {
    /// Where only one track has notes, it holds every channel: a track for
    /// each. In a file of several, only the drums' channel is taken apart.
    pub fn read(bytes: &[u8]) -> Result<Self, NotMidi> {
        let (smf, per_quarter) = open(bytes)?;
        // Its tracks are songs one after the other.
        if smf.header.format == Format::Sequential {
            return Err(NotMidi("its tracks are pieces of their own".into()));
        }
        let read = smf.tracks.iter().map(|t| (t, read_track(t, per_quarter)));
        let read: Vec<_> = read.filter(|(_, (notes, _))| !notes.is_empty()).collect();
        let single = read.len() == 1;
        let mut tracks = Vec::new();
        for (track, (notes, events)) in read {
            let part = |channel: u8| match single {
                true => channel,
                false => u8::from(channel == DRUMS),
            };
            let mut parts: BTreeMap<u8, (Vec<_>, Vec<_>)> = BTreeMap::new();
            let channels: BTreeSet<u8> = notes.iter().map(|n| n.channel).collect();
            for n in notes {
                parts.entry(part(n.channel)).or_default().0.push(n);
            }
            for e in events {
                // Of a channel without notes: nothing to hear.
                if let Some((_, events)) = parts.get_mut(&part(e.channel))
                    && channels.contains(&e.channel)
                {
                    events.push(e);
                }
            }
            // The name is the whole file's.
            let name = match single && parts.len() > 1 {
                true => String::new(),
                false => name(track),
            };
            for (notes, events) in parts.into_values() {
                let drums = notes[0].channel == DRUMS;
                let clip = MidiClip::new(notes, events);
                tracks.push(FileTrack {
                    name: name.clone(),
                    drums,
                    program: clip.first_program(),
                    clip,
                });
            }
        }
        Ok(Self {
            tempos: tempos(&smf, per_quarter),
            tracks,
        })
    }

    /// Where the last note of all its tracks ends.
    pub fn end(&self) -> u32 {
        self.tracks.iter().map(|t| t.clip.end()).max().unwrap_or(0)
    }
}

fn metas<'a>(track: &'a [TrackEvent<'a>]) -> impl Iterator<Item = (u64, MetaMessage<'a>)> {
    let mut ticks = 0;
    track.iter().filter_map(move |e| {
        ticks += u64::from(e.delta.as_int());
        match e.kind {
            TrackEventKind::Meta(meta) => Some((ticks, meta)),
            _ => None,
        }
    })
}

/// UTF-8, or what programs in Japan wrote before it.
fn name(track: &[TrackEvent]) -> String {
    let bytes = metas(track).find_map(|(_, meta)| match meta {
        MetaMessage::TrackName(name) => Some(name),
        _ => None,
    });
    let bytes = bytes.unwrap_or_default();
    let name = match std::str::from_utf8(bytes) {
        Ok(name) => name.to_owned(),
        Err(_) => encoding_rs::SHIFT_JIS
            .decode_without_bom_handling_and_without_replacement(bytes)
            .map(|n| n.into_owned())
            .unwrap_or_default(),
    };
    let seen = name.chars().filter(|c| !c.is_control());
    seen.collect::<String>().trim().to_owned()
}

fn tempos(smf: &Smf, per_quarter: u64) -> Vec<(u32, u32)> {
    let mut said: Vec<(u64, u32)> = (smf.tracks.iter())
        .flat_map(|track| metas(track))
        .filter_map(|(ticks, meta)| match meta {
            MetaMessage::Tempo(us) if us.as_int() > 0 => Some((ticks, us.as_int())),
            _ => None,
        })
        .collect();
    said.sort_by_key(|(at, _)| *at);
    if said.first().is_some_and(|(at, _)| *at > 0) {
        said.insert(0, (0, FIRST_TEMPO));
    }
    let mut out: Vec<(u32, u32)> = Vec::new();
    for (ticks, us) in said {
        let at = file_tick(ticks, per_quarter);
        // The last one said at a place holds.
        if out.last().is_some_and(|(last, _)| *last == at) {
            out.pop();
        }
        if out.last().is_none_or(|(_, last)| *last != us) {
            out.push((at, us));
        }
    }
    out
}

/// `clip`, written at `tempos`, so that it sounds as fast in a song of
/// `bpm`: every place as many seconds from the start as it was. Its beats
/// are no longer the song's.
pub fn in_seconds(clip: &MidiClip, tempos: &[(u32, u32)], bpm: f64) -> MidiClip {
    // Quarter notes × µs: ticks of the file times its tempo.
    let place = |tick: u32| {
        let mut sum = 0.0;
        let mut now = (0, FIRST_TEMPO);
        for &(at, us) in tempos.iter().take_while(|(at, _)| *at <= tick) {
            sum += f64::from(at - now.0) * f64::from(now.1);
            now = (at, us);
        }
        sum += f64::from(tick - now.0) * f64::from(now.1);
        let us = sum / f64::from(TICKS_PER_QUARTER);
        // The cast ends at the largest one.
        (us * bpm / 60e6 * f64::from(TICKS_PER_QUARTER)).round() as u32
    };
    let notes = clip.notes().iter().map(|n| {
        let at = place(n.at);
        crate::midi_clip::Note {
            at,
            len: place(n.at + n.len) - at,
            ..*n
        }
    });
    let events = clip.events().iter().map(|e| crate::midi_clip::Event {
        at: place(e.at),
        ..*e
    });
    MidiClip::new(notes.collect(), events.collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::midi_clip::Change;

    /// A file of these tracks: (delta, bytes) each, 480 a quarter.
    fn file(format: u8, tracks: &[&[(u8, &[u8])]]) -> Vec<u8> {
        let mut out = b"MThd\0\0\0\x06\0".to_vec();
        out.extend([format, 0, tracks.len() as u8, 0x01, 0xE0]);
        for track in tracks {
            let mut body: Vec<u8> = Vec::new();
            for (delta, bytes) in *track {
                body.push(*delta);
                body.extend(*bytes);
            }
            body.extend([0, 0xFF, 0x2F, 0]);
            out.extend(b"MTrk");
            out.extend((body.len() as u32).to_be_bytes());
            out.extend(body);
        }
        out
    }

    const NO_NAME: &[(u8, &[u8])] = &[];

    #[test]
    fn a_file_of_several_tracks_keeps_them() {
        let bytes = file(
            1,
            &[
                // The conductor: 96, then 128 from the second beat's half.
                &[
                    (0, b"\xFF\x51\x03\x09\x89\x68"),
                    (120, b"\xFF\x51\x03\x07\x27\x0E"),
                ],
                &[
                    (0, b"\xFF\x03\x04Bass"),
                    (0, b"\xC0\x21"),
                    (0, b"\x90\x28\x64"),
                    (120, b"\x80\x28\x40"),
                ],
                NO_NAME,
                // 「太鼓」 in Shift_JIS, the drums' channel and another one.
                &[
                    (0, b"\xFF\x03\x04\x91\xBE\x8C\xDB"),
                    (0, b"\x99\x24\x64"),
                    // Of a channel without notes.
                    (0, b"\xC5\x07"),
                    (0, b"\x91\x3C\x50"),
                    (60, b"\x89\x24\x40"),
                    (0, b"\x81\x3C\x40"),
                ],
            ],
        );
        let file = MidiFile::read(&bytes).unwrap();
        let seen: Vec<_> = (file.tracks.iter())
            .map(|t| {
                (
                    t.name.as_str(),
                    t.drums,
                    t.program,
                    t.clip.notes()[0].key,
                    t.clip.end(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("Bass", false, Some(0x21), 0x28, 240),
                ("太鼓", false, None, 0x3C, 120),
                ("太鼓", true, None, 0x24, 120),
            ]
        );
        assert_eq!(file.tempos, [(0, 625_000), (240, 468_750)]);
        assert_eq!(file.end(), 240);
    }

    #[test]
    fn a_file_of_one_track_is_taken_apart_by_channel() {
        let bytes = file(
            0,
            &[&[
                (0, b"\xFF\x03\x04Song"),
                (0, b"\xC5\x10"),
                (0, b"\x90\x3C\x64"),
                (0, b"\x99\x24\x64"),
                (60, b"\x80\x3C\x40"),
                (0, b"\x89\x24\x40"),
            ]],
        );
        let file = MidiFile::read(&bytes).unwrap();
        let seen: Vec<_> = (file.tracks.iter())
            .map(|t| (t.name.as_str(), t.drums, t.clip.events().len()))
            .collect();
        assert_eq!(seen, [("", false, 0), ("", true, 0)]);
        assert_eq!(file.tempos, []);

        // Its tempo in a track of its own changes nothing.
        let conducted = MidiFile::read(&self::file(
            1,
            &[
                &[(0, b"\xFF\x51\x03\x09\x89\x68")],
                &[
                    (0, b"\x90\x3C\x64"),
                    (0, b"\x91\x24\x64"),
                    (60, b"\x80\x3C\x40"),
                    (0, b"\x81\x24\x40"),
                ],
            ],
        ));
        assert_eq!(conducted.unwrap().tracks.len(), 2);

        // One channel: the name is its.
        let one: &[(u8, &[u8])] = &[
            (0, b"\xFF\x03\x04Song"),
            (0, b"\x90\x3C\x64"),
            (60, b"\x80\x3C\x40"),
        ];
        let read = |f| MidiFile::read(&file_of(f, one));
        assert_eq!(read(0).unwrap().tracks[0].name, "Song");
        assert!(read(2).is_err());
    }

    fn file_of(format: u8, track: &[(u8, &[u8])]) -> Vec<u8> {
        file(format, &[track])
    }

    #[test]
    fn a_first_tempo_that_comes_late_and_the_last_of_one_place() {
        let bytes = file(
            1,
            &[&[
                (120, b"\xFF\x51\x03\x07\x27\x0E"),
                (0, b"\xFF\x51\x03\x09\x89\x68"),
                (10, b"\xFF\x51\x03\x09\x89\x68"),
            ]],
        );
        let read = MidiFile::read(&bytes).unwrap();
        assert_eq!(read.tempos, [(0, 500_000), (240, 625_000)]);
        assert!(read.tracks.is_empty());
    }

    #[test]
    fn a_clip_keeps_its_seconds() {
        let note = |at, len| crate::midi_clip::Note {
            at,
            len,
            channel: 0,
            key: 60,
            velocity: 90,
            release: 64,
        };
        let event = crate::midi_clip::Event {
            at: 1920,
            channel: 0,
            change: Change::Program { program: 1 },
        };
        let clip = MidiClip::new(vec![note(0, 960), note(960, 1920)], vec![event]);
        // 60 a minute for a beat, then 120, in a song of 120: the first
        // beat takes two.
        let tempos = [(0, 1_000_000), (960, 500_000)];
        let there = in_seconds(&clip, &tempos, 120.0);
        let notes: Vec<_> = there.notes().iter().map(|n| (n.at, n.len)).collect();
        assert_eq!(notes, [(0, 1920), (1920, 1920)]);
        assert_eq!(there.events()[0].at, 2880);
        // The song's own tempo changes nothing.
        assert_eq!(in_seconds(&clip, &[(0, 500_000)], 120.0), clip);
    }
}
