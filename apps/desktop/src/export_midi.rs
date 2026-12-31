//! 「書き出し › MIDI」 (D11, #340, docs/midi-design.md §4): the song's MIDI
//! tracks in one `.mid` for another program. Small enough to be written while
//! the page waits; where it goes is chosen in Rust's dialog, like an audio
//! file ([`crate::export`]), whose folder per song it shares.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use band_sheets_core::midi_file::{SongTrack, write};
use band_sheets_core::play::Kit;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager, State as Managed};

use crate::export::{Exports, clean_name, show, within};
use crate::midi_track::read;

/// The song as it is written; blobs by name.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MidiRequest {
    /// What the song's folder is kept by.
    song: String,
    /// The title in the file.
    title: String,
    /// The file's name to begin with, without its extension.
    name: String,
    bpm: f64,
    /// Every bar's time signature.
    bars: Vec<(u32, u32)>,
    tracks: Vec<Track>,
}

#[derive(Clone, Debug, Deserialize)]
struct Track {
    name: String,
    /// `drums` = through its `kit`.
    sound: String,
    kit: Option<String>,
    clips: Vec<Clip>,
}

#[derive(Clone, Debug, Deserialize)]
struct Clip {
    id: String,
    blob: String,
    tick: u32,
    #[serde(rename = "in")]
    start: u32,
    len: u32,
}

/// The file's bytes, its notes, and what the page is told of it.
fn made(
    request: &MidiRequest,
    blob: &dyn Fn(&str) -> Result<Option<PathBuf>, String>,
) -> Result<(Vec<u8>, usize, Value), String> {
    if !(1.0..=1000.0).contains(&request.bpm) {
        return Err(format!("not a tempo: {}", request.bpm));
    }
    let (mut waiting, mut failed) = (Vec::new(), Vec::new());
    let mut tracks = Vec::new();
    for track in &request.tracks {
        let mut clips = Vec::new();
        for clip in &track.clips {
            match read(&clip.blob, blob) {
                Ok(Some(all)) => clips.push((clip.tick, all.cut(clip.start, clip.len), clip.len)),
                Ok(None) => waiting.push(clip.id.clone()),
                Err(error) => failed.push(json!({ "id": clip.id, "error": error })),
            }
        }
        let kit = track.kit.as_deref().unwrap_or("gm");
        tracks.push(SongTrack {
            name: &track.name,
            kit: (track.sound == "drums").then(|| Kit::from_text(kit)),
            clips,
        });
    }
    let (bytes, notes) = write(&request.title, request.bpm, &request.bars, &tracks);
    let told = json!({ "tracks": tracks.len(), "notes": notes, "waiting": waiting,
        "failed": failed });
    Ok((bytes, notes, told))
}

/// Whole or not at all: a file that is there stays when this fails.
fn put(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut part = path.as_os_str().to_owned();
    part.push(format!(".{}.part", std::process::id()));
    let part = PathBuf::from(part);
    let write = || {
        let mut file = std::fs::File::create(&part)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&part, path)
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("{}: {e}", path.display())
    })
}

/// Asks where it goes and writes it: `{path, tracks, notes, waiting, failed}`
/// (the clips left out: ids whose file has not come, and `{id, error}`), or
/// null when the person closed the dialog, or `{refused: "syncFolder" |
/// "exists"}`, or, before asking, `{refused: "empty", waiting, failed}` when
/// there is no note to write.
#[tauri::command(async)]
pub fn export_midi(
    app: AppHandle,
    exports: Managed<'_, Arc<Exports>>,
    sync: Managed<'_, crate::sync::Sync>,
    request: MidiRequest,
) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (bytes, notes, mut told) = made(&request, &|name| sync.blob_path(name))?;
    if notes == 0 {
        told["refused"] = "empty".into();
        return Ok(Some(told));
    }
    let mut dialog = (app.dialog().file())
        .set_title("名前を付けて保存")
        .add_filter("MIDI", &["mid"])
        .set_directory(exports.folder(&request.song))
        .set_file_name(format!("{}.mid", clean_name(&request.name)));
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let Some(mut path) = dialog.blocking_save_file().and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    if !(path.extension()).is_some_and(|e| e.eq_ignore_ascii_case("mid")) {
        path.as_mut_os_string().push(".mid");
        // The dialog asked about another name.
        if path.exists() {
            return Ok(Some(json!({ "refused": "exists" })));
        }
    }
    if sync.root()?.is_some_and(|root| within(&path, &root)) {
        return Ok(Some(json!({ "refused": "syncFolder" })));
    }
    put(&path, &bytes)?;
    exports.keep_folder(&request.song, &path);
    told["path"] = path.display().to_string().into();
    exports.wrote_midi(path);
    Ok(Some(told))
}

/// 「フォルダーを開く」, with the last `.mid` chosen.
#[tauri::command(async)]
pub fn export_midi_reveal(exports: Managed<'_, Arc<Exports>>) -> Result<(), String> {
    let path = exports.last_midi().ok_or("nothing was written")?;
    show(&path.display().to_string(), false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::midi_track::tests::file;
    use band_sheets_core::midi_file::MidiFile;

    #[test]
    fn a_songs_midi_tracks_become_a_file() {
        let clip = file("export", &[(0, 480, 60), (960, 960, 64)]);
        let blob = |name: &str| match name {
            "late.mid" => Ok(None),
            "bad.mid" => Err("not a blob".to_string()),
            _ => Ok(Some(clip.clone())),
        };
        let request: MidiRequest = serde_json::from_value(json!({
            "song": "s1", "title": "曲", "name": "曲", "bpm": 120, "bars": [[4, 4]],
            "tracks": [
                { "id": "m1", "name": "ピアノ", "sound": "chords", "clips": [
                    { "id": "c1", "blob": "a.mid", "tick": 3840, "in": 960, "len": 480 },
                    { "id": "c2", "blob": "late.mid", "tick": 0, "in": 0, "len": 960 },
                    { "id": "c3", "blob": "bad.mid", "tick": 0, "in": 0, "len": 960 },
                ] },
            ],
        }))
        .unwrap();
        let (bytes, notes, told) = made(&request, &blob).unwrap();
        assert_eq!(notes, 1);
        assert_eq!(
            told,
            json!({ "tracks": 1, "notes": 1, "waiting": ["c2"],
                "failed": [{ "id": "c3", "error": "not a blob" }] })
        );
        let read = MidiFile::read(&bytes).unwrap();
        let note = read.tracks[0].clip.notes()[0];
        assert_eq!((note.at, note.len, note.key), (3840, 480, 64));

        // Over a file that is there, leaving nothing beside it.
        put(&clip, &bytes).unwrap();
        assert_eq!(std::fs::read(&clip).unwrap(), bytes);
        let beside = clip.parent().unwrap().read_dir().unwrap();
        let name = clip.file_name().unwrap().to_string_lossy().into_owned();
        let left = beside.filter_map(Result::ok);
        let left = left.filter(|f| f.file_name().to_string_lossy().starts_with(&name));
        assert_eq!(left.count(), 1);
        std::fs::remove_file(&clip).unwrap();
        assert!(put(&clip.join("no").join("x.mid"), &bytes).is_err());
    }
}
