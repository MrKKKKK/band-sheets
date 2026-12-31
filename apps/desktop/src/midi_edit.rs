//! The MIDI clips that are open for editing (D11, #340, docs/midi-design.md
//! §3). The page names an open clip by its number, sends one [`Edit`] per
//! action and draws the notes it gets back; the notes themselves are here, so
//! undo, the engine and the file all read the same.
//!
//! - What is not saved yet sounds: a clip of `midi.set` with `edit` plays the
//!   open one's notes in place of its blob's.
//! - Each edit is written to a draft on this PC, named after the clip and the
//!   blob it began from. An app that died gives it back when that clip is
//!   opened again with that blob.
//! - `midi_edit_save` stores a new blob; the draft goes only when the page
//!   says that the song's line names it (`midi_edit_saved`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

use band_sheets_core::midi_clip::MidiClip;
use band_sheets_core::midi_edit::{Edit, Editing};
use band_sheets_core::play::{Kit, KitChange, TrackKit};
use band_sheets_core::{is_timeline_id, validate_song};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::State as Managed;

use crate::midi_track::read;

/// A draft nobody asked for: its clip was changed from elsewhere.
const KEEP_DRAFTS: Duration = Duration::from_secs(30 * 24 * 60 * 60);

type Blob<'a> = &'a dyn Fn(&str) -> Result<Option<PathBuf>, String>;

/// A clip to edit, as its line in the song says.
#[derive(Clone, Debug, Deserialize)]
pub struct Wanted {
    song: String,
    clip: String,
    blob: String,
    #[serde(rename = "in")]
    start: u32,
    len: u32,
    /// Of a drum track.
    kit: Option<String>,
}

struct Open {
    song: String,
    clip: String,
    /// The file its line names.
    blob: String,
    editing: Editing,
    /// Counts every change.
    rev: u32,
    /// The `rev` the blob is.
    saved: u32,
    /// The last blob stored, of which `rev`.
    stored: Option<(String, u32)>,
}

#[derive(Default)]
struct Inner {
    last: u32,
    open: HashMap<u32, Open>,
}

#[derive(Default)]
pub struct Edits {
    /// The drafts' folder.
    dir: Option<PathBuf>,
    inner: Mutex<Inner>,
}

pub fn state(local_dir: Option<PathBuf>) -> Edits {
    Edits::new(local_dir.map(|d| d.join("midi-edits")))
}

impl Open {
    fn draft(&self, dir: &Path) -> PathBuf {
        draft(dir, &self.song, &self.clip, &self.blob)
    }

    /// One more change, unless it is as it `was`; into the draft.
    fn changed(&mut self, was: &MidiClip, dir: Option<&Path>) {
        let now = self.editing.clip();
        if now == *was {
            return;
        }
        self.rev += 1;
        // The edit is done all the same; it is only not safe yet.
        if let Some(dir) = dir
            && let Err(e) = put(&self.draft(dir), &now.to_smf())
        {
            log::warn!("midi edit: no draft: {e}");
        }
    }

    fn view(&self, id: u32, made: &[u32], recovered: bool) -> Value {
        let notes = self.editing.notes();
        let notes: Vec<Value> = notes
            .map(|(id, n)| json!([id, n.at, n.len, n.key, n.velocity]))
            .collect();
        // Hundredths are finer than any pedal.
        let open: Vec<Value> = (self.editing.openings())
            .map(|(id, open)| json!([id, (f64::from(open) * 100.0).round() / 100.0]))
            .collect();
        json!({ "edit": id, "rev": self.rev, "notes": notes, "open": open, "made": made,
            "undo": self.editing.can_undo(), "redo": self.editing.can_redo(),
            "unsaved": self.rev != self.saved, "recovered": recovered })
    }
}

/// `blob` is a name `read` took, so none of them holds anything but letters,
/// digits, `_`, `-` and the blob's one point.
fn draft(dir: &Path, song: &str, clip: &str, blob: &str) -> PathBuf {
    dir.join(format!("{song}.{clip}.{blob}"))
}

fn put(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temp = path.with_extension("tmp");
    std::fs::write(&temp, bytes)?;
    // Something may look into the old one just now (a virus scanner).
    for _ in 0..3 {
        if std::fs::rename(&temp, path).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    std::fs::rename(&temp, path)
}

impl Edits {
    fn new(dir: Option<PathBuf>) -> Self {
        let files = dir.as_ref().and_then(|d| std::fs::read_dir(d).ok());
        for file in files.into_iter().flatten().filter_map(Result::ok) {
            let changed = file.metadata().and_then(|m| m.modified());
            let age = changed.map(|at| SystemTime::now().duration_since(at));
            if matches!(age, Ok(Ok(age)) if age > KEEP_DRAFTS) {
                let _ = std::fs::remove_file(file.path());
            }
        }
        Self {
            dir,
            inner: Mutex::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `{waiting: true}` while its file has not come. One that is open with
    /// that file goes on (the page was read again, or it was trimmed); with
    /// another file it begins again, its draft stays.
    fn open(&self, wanted: Wanted, blob: Blob) -> Result<Value, String> {
        validate_song(&wanted.song).map_err(|e| e.to_string())?;
        if !is_timeline_id(&wanted.clip) {
            return Err(format!("not a clip: {}", wanted.clip));
        }
        let of = |o: &Open| o.song == wanted.song && o.clip == wanted.clip;
        let again = |inner: &mut Inner| {
            let (id, open) = inner.open.iter_mut().find(|(_, o)| {
                let stored = o.stored.as_ref().is_some_and(|(b, _)| *b == wanted.blob);
                of(o) && (o.blob == wanted.blob || stored)
            })?;
            open.editing.set_range(wanted.start, wanted.len);
            let kit = wanted.kit.as_deref().map(Kit::from_text);
            // Read by another kit it may have more to tell of the hi-hat.
            let was = open.editing.clip();
            open.editing.set_kit(kit.as_ref());
            open.changed(&was, self.dir.as_deref());
            Some(open.view(*id, &[], false))
        };
        if let Some(view) = again(&mut self.lock()) {
            return Ok(view);
        }
        let Some(clip) = read(&wanted.blob, blob)? else {
            return Ok(json!({ "waiting": true }));
        };
        let kit = wanted.kit.as_deref().map(Kit::from_text);
        let kit = kit.as_ref();
        // From here on in one go: it may have been opened while the file was
        // read, and its draft is being written by who has it open.
        let mut inner = self.lock();
        if let Some(view) = again(&mut inner) {
            return Ok(view);
        }
        let mut editing = Editing::new(&clip, wanted.start, wanted.len, kit);
        let dir = self.dir.as_ref();
        let left = dir.map(|d| draft(d, &wanted.song, &wanted.clip, &wanted.blob));
        let left = left.and_then(|path| std::fs::read(path).ok());
        let left = left.and_then(|bytes| MidiClip::from_smf(&bytes).ok());
        // Undone to the file before the app died: nothing to give back.
        if let Some(left) = left.filter(|left| *left != editing.clip()) {
            editing.recover(&left, kit);
        }
        let recovered = editing.can_undo();
        inner.open.retain(|_, o| !of(o));
        inner.last += 1;
        let id = inner.last;
        let open = Open {
            song: wanted.song,
            clip: wanted.clip,
            blob: wanted.blob,
            editing,
            rev: u32::from(recovered),
            saved: 0,
            stored: None,
        };
        let view = open.view(id, &[], recovered);
        inner.open.insert(id, open);
        Ok(view)
    }

    fn change(&self, id: u32, edit: &Edit) -> Result<Value, String> {
        let mut inner = self.lock();
        let open = inner.open.get_mut(&id).ok_or("the clip is not open")?;
        let was = open.editing.clip();
        let made = open.editing.apply(edit).map_err(|e| e.to_string())?;
        open.changed(&was, self.dir.as_deref());
        Ok(open.view(id, &made, false))
    }

    /// `{blob, rev}` = what it is now as a file of the song's folder.
    fn save(
        &self,
        id: u32,
        store: impl FnOnce(&[u8]) -> Result<String, String>,
    ) -> Result<Value, String> {
        let (clip, rev) = {
            let inner = self.lock();
            let open = inner.open.get(&id).ok_or("the clip is not open")?;
            if open.rev == open.saved {
                return Ok(json!({ "blob": open.blob, "rev": open.rev }));
            }
            (open.editing.clip(), open.rev)
        };
        let blob = store(&clip.to_smf())?;
        // Closed meanwhile, its draft is of the file the line names: the line
        // must stay as it is. A later save that was faster counts.
        let mut inner = self.lock();
        let open = inner.open.get_mut(&id).ok_or("the clip is not open")?;
        let last = open.stored.as_ref().map_or(open.saved, |(_, rev)| *rev);
        if rev < last.max(open.saved) {
            return Err("a later save was stored".into());
        }
        open.stored = Some((blob.clone(), rev));
        Ok(json!({ "blob": blob, "rev": rev }))
    }

    /// The song's line names `blob` now, which `save` answered.
    fn saved(&self, id: u32, blob: &str) -> Result<Value, String> {
        let mut inner = self.lock();
        let open = inner.open.get_mut(&id).ok_or("the clip is not open")?;
        if let Some((_, rev)) = open.stored.take_if(|(stored, _)| stored == blob) {
            let before = self.dir.as_ref().map(|dir| open.draft(dir));
            open.blob = blob.into();
            open.saved = rev;
            if let (Some(before), Some(dir)) = (before, &self.dir) {
                let now = open.draft(dir);
                // Edited since: the draft is of the new file now. The old one
                // stays when that fails.
                let kept = open.rev == rev
                    || put(&now, &open.editing.clip().to_smf())
                        .inspect_err(|e| log::warn!("midi edit: no draft: {e}"))
                        .is_ok();
                if kept && (open.rev == rev || before != now) {
                    let _ = std::fs::remove_file(before);
                }
            }
        } else if open.blob != blob {
            return Err("another file was stored".into());
        }
        Ok(open.view(id, &[], false))
    }

    /// What was not saved stays as a draft, unless it is to be given up.
    fn close(&self, id: u32, discard: bool) {
        if let Some(open) = self.lock().open.remove(&id)
            && let Some(dir) = &self.dir
            && (discard || open.rev == open.saved)
        {
            let _ = std::fs::remove_file(open.draft(dir));
        }
    }

    /// What the open clip is now.
    pub fn clip(&self, id: u32) -> Option<MidiClip> {
        self.lock().open.get(&id).map(|o| o.editing.clip())
    }
}

/// Opens a clip: `{edit, rev, notes: [[id, at, len, key, velocity], …], made,
/// undo, redo, unsaved, recovered}`, or `{waiting: true}`. `recovered` = it
/// goes on from what an app that died had not saved. `open` = how open the
/// hi-hat is at its hits, `[[id, 0–1], …]` (a drum track's `kit` tells which).
#[tauri::command(async)]
pub fn midi_edit_open(
    edits: Managed<'_, Edits>,
    sync: Managed<'_, crate::sync::Sync>,
    clip: Wanted,
) -> Result<Value, String> {
    edits.open(clip, &|name| sync.blob_path(name))
}

/// One action (also `undo` / `redo`) → the clip as `midi_edit_open` gives it;
/// `made` = the notes it put in.
#[tauri::command(async)]
pub fn midi_edit_change(
    edits: Managed<'_, Edits>,
    edit: u32,
    change: Edit,
) -> Result<Value, String> {
    edits.change(edit, &change)
}

/// Stores the clip as a `.mid` blob: `{blob, rev}`. The page writes the
/// song's line, then says so with `midi_edit_saved`.
#[tauri::command(async)]
pub fn midi_edit_save(
    edits: Managed<'_, Edits>,
    sync: Managed<'_, crate::sync::Sync>,
    edit: u32,
) -> Result<Value, String> {
    edits.save(edit, |bytes| sync.put_midi(bytes))
}

#[tauri::command(async)]
pub fn midi_edit_saved(
    edits: Managed<'_, Edits>,
    edit: u32,
    blob: String,
) -> Result<Value, String> {
    edits.saved(edit, &blob)
}

/// A drum track's kit as its line has it (`text`, null = none yet), or with
/// `changes` in place of all of its: `{text, notes, changes, openings}`. The
/// page writes `text` into the line.
#[tauri::command]
pub fn midi_track_kit(text: Option<String>, changes: Option<Vec<KitChange>>) -> TrackKit {
    TrackKit::new(text.as_deref().unwrap_or_default(), changes)
}

#[tauri::command(async)]
pub fn midi_edit_close(edits: Managed<'_, Edits>, edit: u32, discard: Option<bool>) {
    edits.close(edit, discard.unwrap_or(false));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::midi_track::tests::file;

    fn change(json: Value) -> Edit {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn an_open_clip_is_edited_saved_and_given_back_after_a_crash() {
        let a = file("edit-a", &[(0, 480, 60)]);
        let b = a.with_extension("b.mid");
        let blob = |name: &str| match name {
            "a.mid" => Ok(Some(a.clone())),
            "b.mid" => Ok(Some(b.clone())),
            _ => Ok(None),
        };
        let dir = a.with_extension("drafts");
        let wanted = |blob: &str| -> Wanted {
            serde_json::from_value(json!({ "song": "s1", "clip": "midi-1", "blob": blob,
                "in": 0, "len": 3840 }))
            .unwrap()
        };
        let drafts = || {
            let files = std::fs::read_dir(&dir).into_iter().flatten();
            let mut names: Vec<String> = files
                .map(|f| f.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        };
        let edits = Edits::new(Some(dir.clone()));
        assert_eq!(
            edits.open(wanted("late.mid"), &blob).unwrap(),
            json!({ "waiting": true })
        );
        let mut bad = wanted("a.mid");
        bad.clip = "../x".into();
        assert!(edits.open(bad, &blob).is_err());

        let view = edits.open(wanted("a.mid"), &blob).unwrap();
        assert_eq!(view["notes"], json!([[0, 0, 480, 60, 100]]));
        assert_eq!(
            (&view["unsaved"], &view["recovered"]),
            (&json!(false), &json!(false))
        );
        let id = view["edit"].as_u64().unwrap() as u32;
        let up = change(json!({ "op": "move", "ids": [0, 1], "ticks": 0, "keys": 2 }));
        let view = edits.change(id, &up).unwrap();
        assert_eq!((&view["rev"], &view["unsaved"]), (&json!(1), &json!(true)));
        assert_eq!(edits.clip(id).unwrap().notes()[0].key, 62);
        assert_eq!(drafts(), ["s1.midi-1.a.mid"]);
        // Its track's line got a kit: the hi-hat's hits have an opening.
        assert_eq!(view["open"], json!([]));
        let mut drums = wanted("a.mid");
        drums.kit = Some("ad5, 62=hiHat".into());
        let view = edits.open(drums, &blob).unwrap();
        assert_eq!(
            (&view["edit"], &view["open"]),
            (&json!(id), &json!([[0, 0.0]]))
        );
        // The page was read again: the same one.
        assert_eq!(edits.open(wanted("a.mid"), &blob).unwrap()["edit"], id);

        // The app dies here.
        let edits = Edits::new(Some(dir.clone()));
        let view = edits.open(wanted("a.mid"), &blob).unwrap();
        assert_eq!(
            (&view["recovered"], &view["undo"]),
            (&json!(true), &json!(true))
        );
        assert_eq!(view["notes"][0][3], 62);
        let id = view["edit"].as_u64().unwrap() as u32;

        // Edited while the line was being written: a draft of the new file.
        let store = |bytes: &[u8]| {
            std::fs::write(&b, bytes).unwrap();
            Ok("b.mid".to_string())
        };
        assert_eq!(
            edits.save(id, store).unwrap(),
            json!({ "blob": "b.mid", "rev": 1 })
        );
        edits.change(id, &up).unwrap();
        let view = edits.saved(id, "b.mid").unwrap();
        assert_eq!(view["unsaved"], true);
        assert_eq!(drafts(), ["s1.midi-1.b.mid"]);
        assert!(edits.saved(id, "c.mid").is_err());
        edits.change(id, &Edit::Undo).unwrap();
        edits.save(id, store).unwrap();
        assert_eq!(edits.saved(id, "b.mid").unwrap()["unsaved"], false);
        assert_eq!(drafts(), [""; 0]);
        // Nothing to store.
        let none = |_: &[u8]| -> Result<String, String> { panic!("stored again") };
        assert_eq!(edits.save(id, none).unwrap()["blob"], "b.mid");

        // Closed while it was being stored: the line must not name that.
        let view = edits.open(wanted("a.mid"), &blob).unwrap();
        let other = view["edit"].as_u64().unwrap() as u32;
        assert_ne!(other, id);
        edits.change(other, &up).unwrap();
        let closing = |_: &[u8]| {
            edits.close(other, true);
            Ok("c.mid".to_string())
        };
        assert!(edits.save(other, closing).is_err());
        let view = edits.open(wanted("b.mid"), &blob).unwrap();
        let id = view["edit"].as_u64().unwrap() as u32;

        // Closed without being saved it can still be had, until given up.
        edits.change(id, &up).unwrap();
        edits.close(id, false);
        assert!(edits.change(id, &up).is_err());
        let view = edits.open(wanted("b.mid"), &blob).unwrap();
        assert_eq!(view["recovered"], true);
        edits.close(view["edit"].as_u64().unwrap() as u32, true);
        assert_eq!(drafts(), [""; 0]);

        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_file(&a).unwrap();
        std::fs::remove_file(&b).unwrap();
    }
}
