//! A MIDI track as the page sends it → as the engine plays it (D11, #340,
//! docs/midi-design.md §5). The page names clips and their files; the notes
//! are read here, so neither the page nor the engine knows `.mid` or kits.

use std::path::PathBuf;

use band_sheets_core::midi_clip::{MidiClip, Sound};
use band_sheets_core::play::Kit;
use serde_json::{Map, Value, json};

/// A clip's file is a few kilobytes; a larger one is not read.
pub const MAX_FILE_BYTES: u64 = 16 << 20;

/// `midi.set` for the engine, and the clips that are not in it.
#[derive(Debug, Default, PartialEq)]
pub struct MidiTrack {
    pub params: Map<String, Value>,
    /// Clips whose file has not come yet, by id.
    pub waiting: Vec<String>,
    /// Clips that cannot be read, and why.
    pub failed: Vec<(String, String)>,
    /// A clip of it is being edited: what sounds is not cut.
    pub edited: bool,
}

impl MidiTrack {
    /// The engine's answer, with the clips left out.
    pub fn answer(&self, mut answer: Value) -> Value {
        let failed = self.failed.iter();
        let failed: Vec<Value> = failed
            .map(|(id, error)| json!({ "id": id, "error": error }))
            .collect();
        answer["waiting"] = json!(self.waiting);
        answer["failed"] = json!(failed);
        answer
    }
}

/// The page's `midi.set`: `{project, track, sound, kit?, transpose?, clips:
/// [{id, blob, tick, in, len}], mute?}` (`sound` = the instrument, `kit` as
/// in the track's line, `transpose` in semitones, never for drums; `in` and
/// `len` in ticks of the file), or `{project, track, mute}` alone. `blob`
/// finds a file by its name (none = it has not come). A clip with `edit` =
/// the number of one that is open for editing plays what `edited` gives for
/// it, before it is a file ([`crate::midi_edit`]); one that is closed, its
/// blob.
pub fn midi_track(
    params: &Map<String, Value>,
    blob: &dyn Fn(&str) -> Result<Option<PathBuf>, String>,
    edited: &dyn Fn(u32) -> Option<MidiClip>,
) -> Result<MidiTrack, String> {
    let mut track = MidiTrack::default();
    for key in ["project", "track", "mute"] {
        if let Some(value) = params.get(key) {
            track.params.insert(key.into(), value.clone());
        }
    }
    let known = [
        "project",
        "track",
        "mute",
        "sound",
        "kit",
        "transpose",
        "clips",
    ];
    if let Some(key) = params.keys().find(|k| !known.contains(&k.as_str())) {
        return Err(format!("midi.set does not take {key}"));
    }
    let Some(clips) = params.get("clips") else {
        return if params.contains_key("mute") {
            Ok(track)
        } else {
            Err("midi.set needs clips or mute".into())
        };
    };
    let clips = clips.as_array().ok_or("clips is a list")?;
    let sound = params
        .get("sound")
        .and_then(Value::as_str)
        .ok_or("sound is required")?;
    let kit = Kit::from_text(params.get("kit").and_then(Value::as_str).unwrap_or("gm"));
    let transpose = match params.get("transpose") {
        None | Some(Value::Null) => 0,
        Some(v) => v
            .as_i64()
            .filter(|t| (-48..=48).contains(t))
            .ok_or("transpose is -48 to 48 semitones")? as i32,
    };
    let sounds = if sound == "drums" {
        Sound::Drums(&kit)
    } else {
        Sound::Keys(transpose)
    };
    let mut notes = Vec::new();
    for clip in clips {
        let text = |key: &str| {
            let text = clip.get(key).and_then(Value::as_str);
            text.ok_or_else(|| format!("a clip's {key} is required"))
        };
        let (id, name) = (text("id")?, text("blob")?);
        let ticks = |key: &str| {
            let ticks = clip.get(key).and_then(Value::as_u64);
            ticks.ok_or_else(|| format!("a clip's {key} is ticks"))
        };
        let tick = ticks("tick")?;
        let within = |key: &str| ticks(key).map(|t| u32::try_from(t).unwrap_or(u32::MAX));
        let (start, len) = (within("in")?, within("len")?);
        let open = clip.get("edit").and_then(Value::as_u64);
        let open = open.and_then(|id| edited(u32::try_from(id).ok()?));
        track.edited |= open.is_some();
        match open.map_or_else(|| read(name, blob), |clip| Ok(Some(clip))) {
            Ok(Some(all)) => {
                for n in all.cut(start, len).sounding(&sounds) {
                    let at = tick.saturating_add(u64::from(n.at));
                    notes.push(json!([at, n.len, n.key, n.velocity]));
                }
            }
            Ok(None) => track.waiting.push(id.into()),
            Err(why) => track.failed.push((id.into(), why)),
        }
    }
    track.params.insert("instrument".into(), sound.into());
    track.params.insert("notes".into(), notes.into());
    Ok(track)
}

pub fn read(
    name: &str,
    blob: &dyn Fn(&str) -> Result<Option<PathBuf>, String>,
) -> Result<Option<MidiClip>, String> {
    if !name.ends_with(".mid") {
        return Err(format!("not a MIDI file: {name}"));
    }
    let Some(path) = blob(name)? else {
        return Ok(None);
    };
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    if std::fs::metadata(&path).map_err(fail)?.len() > MAX_FILE_BYTES {
        return Err(format!("too large: {}", path.display()));
    }
    let bytes = std::fs::read(&path).map_err(fail)?;
    MidiClip::from_smf(&bytes)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// A clip's file as the page draws it (`engine_midi_notes`).
pub fn notes(
    name: &str,
    blob: &dyn Fn(&str) -> Result<Option<PathBuf>, String>,
) -> Result<Value, String> {
    let Some(clip) = read(name, blob)? else {
        return Ok(json!({ "waiting": true }));
    };
    let notes = clip.notes().iter();
    let notes: Vec<Value> = notes
        .map(|n| json!([n.at, n.len, n.key, n.velocity]))
        .collect();
    Ok(json!({ "notes": notes }))
}

/// The part of a clip's file that sounds, in its ticks.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Over {
    pub blob: String,
    #[serde(rename = "in")]
    pub start: u32,
    pub len: u32,
}

/// `over` with the clip `add` played over it, `at` ticks from its start
/// (overdub, docs/midi-design.md §4): `{blob, len, added}` = the new file,
/// all of which is the clip (`len`: longer than `over`'s where the last note
/// needs it), and how many notes came in; `{waiting: true}` while a file has
/// not come. What `over` had cut off does not come back.
pub fn merge(
    over: &Over,
    add: &str,
    at: u32,
    blob: &dyn Fn(&str) -> Result<Option<PathBuf>, String>,
    put: impl FnOnce(&[u8]) -> Result<String, String>,
) -> Result<Value, String> {
    let (Some(old), Some(new)) = (read(&over.blob, blob)?, read(add, blob)?) else {
        return Ok(json!({ "waiting": true }));
    };
    let both = old.cut(over.start, over.len).with(&new, at);
    let len = over.len.max(both.end());
    let stored = put(&both.to_smf())?;
    Ok(json!({ "blob": stored, "len": len, "added": new.notes().len() }))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use band_sheets_core::midi_clip::Note;

    /// A clip's file of these (at, len, key), removed by the caller.
    pub fn file(name: &str, notes: &[(u32, u32, u8)]) -> PathBuf {
        let note = |&(at, len, key): &(u32, u32, u8)| Note {
            at,
            len,
            channel: 0,
            key,
            velocity: 100,
            release: 64,
        };
        let clip = MidiClip::new(notes.iter().map(note).collect(), Vec::new());
        let path = std::env::temp_dir().join(format!(
            "band-sheets-midi-track-{name}-{}.mid",
            std::process::id()
        ));
        std::fs::write(&path, clip.to_smf()).unwrap();
        path
    }

    fn params(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn a_tracks_clips_become_its_notes() {
        let path = file(
            "notes",
            &[(0, 480, 60), (960, 960, 64), (2880, 960, 67), (3900, 10, 1)],
        );
        let broken = path.with_extension("broken.mid");
        std::fs::write(&broken, "no").unwrap();
        let blob = |name: &str| match name {
            "late.mid" => Ok(None),
            "broken.mid" => Ok(Some(broken.clone())),
            "bad.mid" => Err("not a blob".to_string()),
            _ => Ok(Some(path.clone())),
        };
        let track = midi_track(
            &params(json!({
                "project": "p", "track": "m1", "sound": "chords", "transpose": -2,
                "mute": false,
                "clips": [
                    { "id": "c1", "blob": "a.mid", "tick": 3840, "in": 480, "len": 2880 },
                    { "id": "c2", "blob": "late.mid", "tick": 0, "in": 0, "len": 960 },
                    { "id": "c3", "blob": "broken.mid", "tick": 0, "in": 0, "len": 960 },
                    { "id": "c4", "blob": "bad.mid", "tick": 0, "in": 0, "len": 960 },
                    { "id": "c5", "blob": "a.wav", "tick": 0, "in": 0, "len": 960 },
                    { "id": "c6", "blob": "a.mid", "tick": 0, "in": 0, "len": 960 },
                ],
            })),
            &blob,
            &|_| None,
        )
        .unwrap();
        // The first begins before `in`, the last of the cut ends with it.
        assert_eq!(
            Value::Object(track.params.clone()),
            json!({ "project": "p", "track": "m1", "mute": false, "instrument": "chords",
                "notes": [[4320, 960, 62, 100], [6240, 480, 65, 100], [0, 480, 58, 100]] })
        );
        assert_eq!(track.waiting, ["c2"]);
        let failed: Vec<&str> = track.failed.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(failed, ["c3", "c4", "c5"]);
        let answer = track.answer(json!({ "slot": 0 }));
        assert_eq!(answer["slot"], 0);
        assert_eq!(answer["waiting"], json!(["c2"]));
        assert_eq!(answer["failed"][1]["error"], "not a blob");
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(&broken).unwrap();
    }

    #[test]
    fn an_open_clip_plays_before_it_is_a_file() {
        let path = file("open", &[(0, 480, 60)]);
        let edited = |id: u32| {
            let blob = |_: &str| Ok(Some(path.clone()));
            let clip = read("a.mid", &blob).unwrap().unwrap();
            let mut editing = band_sheets_core::midi_edit::Editing::new(&clip, 0, 3840, None);
            let up = json!({ "op": "move", "ids": [0], "ticks": 240, "keys": 1 });
            editing.apply(&serde_json::from_value(up).unwrap()).unwrap();
            (id == 7).then(|| editing.clip())
        };
        let set = |edit: u32| {
            let clips = json!([{ "id": "c", "blob": "a.mid", "edit": edit, "tick": 960,
                "in": 0, "len": 3840 }]);
            let params = params(json!({ "project": "p", "track": "k", "sound": "chords",
                "clips": clips }));
            midi_track(&params, &|_| Ok(Some(path.clone())), &edited).unwrap()
        };
        let open = set(7);
        assert_eq!(open.params["notes"], json!([[1200, 480, 61, 100]]));
        assert!(open.edited);
        // Closed: its file again.
        let closed = set(8);
        assert_eq!(closed.params["notes"], json!([[960, 480, 60, 100]]));
        assert!(!closed.edited);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn a_clips_file_is_given_to_the_page_as_played() {
        let path = file("draw", &[(0, 480, 60), (960, 10, 31)]);
        let here = |_: &str| Ok(Some(path.clone()));
        assert_eq!(
            notes("a.mid", &here).unwrap(),
            json!({ "notes": [[0, 480, 60, 100], [960, 10, 31, 100]] })
        );
        assert_eq!(
            notes("a.mid", &|_| Ok(None)).unwrap(),
            json!({ "waiting": true })
        );
        assert!(notes("a.wav", &here).is_err());
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn drums_go_through_the_kit_and_are_not_transposed() {
        let path = file("drums", &[(0, 10, 38), (960, 10, 31)]);
        let set = |kit: Value| {
            let track = midi_track(
                &params(json!({ "project": "p", "track": "d", "sound": "drums",
                    "transpose": 3, "kit": kit,
                    "clips": [{ "id": "c", "blob": "a.mid", "tick": 0, "in": 0, "len": 3840 }] })),
                &|_| Ok(Some(path.clone())),
                &|_| None,
            )
            .unwrap();
            let notes = track.params["notes"].as_array().unwrap();
            notes.iter().map(|n| n[2].clone()).collect::<Vec<_>>()
        };
        assert_eq!(set(json!("gm, 31=-")), [38]);
        assert_eq!(set(json!("gm, 31=crash1.bow")), [38, 49]);
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn a_mute_goes_alone_and_nonsense_is_refused() {
        let none = |_: &str| -> Result<Option<PathBuf>, String> { Ok(None) };
        let ask = |v: Value| midi_track(&params(v), &none, &|_| None);
        let mute = json!({ "project": "p", "track": "m1", "mute": true });
        assert_eq!(Value::Object(ask(mute.clone()).unwrap().params), mute);
        let clip = json!({ "id": "c", "blob": "a.mid", "tick": 0, "in": 0, "len": 9 });
        for bad in [
            json!({ "project": "p", "track": "m1" }),
            json!({ "clips": [] }),
            json!({ "sound": "bass", "clips": {} }),
            json!({ "sound": "bass", "clips": [], "notes": [] }),
            json!({ "sound": "bass", "clips": [], "transpose": 90 }),
            json!({ "sound": "bass", "clips": [{ "id": "c", "blob": "a.mid" }] }),
        ] {
            assert!(ask(bad.clone()).is_err(), "{bad}");
        }
        let waits = ask(json!({ "sound": "bass", "clips": [clip] })).unwrap();
        assert_eq!(waits.params["notes"], json!([]));
        assert_eq!(waits.waiting, ["c"]);
    }

    #[test]
    fn notes_played_over_a_clip_are_added_to_it() {
        let old = file("over", &[(0, 960, 60), (960, 960, 62), (4_800, 960, 64)]);
        let new = file("add", &[(0, 480, 72), (1_920, 480, 74)]);
        let blob = |name: &str| {
            Ok(match name {
                "old.mid" => Some(old.clone()),
                "new.mid" => Some(new.clone()),
                _ => None,
            })
        };
        let over = |start, len| Over {
            blob: "old.mid".into(),
            start,
            len,
        };
        let merged = |over: Over, at| {
            let mut clip = None;
            let told = merge(&over, "new.mid", at, &blob, |bytes| {
                clip = Some(MidiClip::from_smf(bytes).unwrap());
                Ok("both.mid".into())
            });
            let keys: Vec<(u32, u8)> = (clip.unwrap().notes().iter())
                .map(|n| (n.at, n.key))
                .collect();
            (told.unwrap(), keys)
        };
        // Room for it: as long as it was.
        let (told, keys) = merged(over(960, 3_840), 960);
        assert_eq!(
            told,
            json!({ "blob": "both.mid", "len": 3_840, "added": 2 })
        );
        assert_eq!(keys, [(0, 62), (960, 72), (2_880, 74)]);
        // Longer where the last note needs it, without what was cut off.
        let (told, keys) = merged(over(0, 1_920), 960);
        assert_eq!(told["len"], 3_360);
        assert_eq!(keys, [(0, 60), (960, 62), (960, 72), (2_880, 74)]);

        let none = |_: &[u8]| -> Result<String, String> { panic!("nothing to store") };
        let waiting = merge(&over(0, 960), "gone.mid", 0, &blob, none).unwrap();
        assert_eq!(waiting, json!({ "waiting": true }));
        for path in [old, new] {
            std::fs::remove_file(path).unwrap();
        }
    }
}
