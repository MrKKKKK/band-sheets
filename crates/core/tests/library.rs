//! A folder of song projects (issue #156): the desktop app's sync root,
//! shared by two desktops as one cloud-synced folder would be.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::report::{Status, ViewConflict};
use band_sheets_core::{Error, Library, validate_song};

const SONG: &str = "{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n";
const ID: &str = "0b6f3c1e-4c1a-4d8e-9a57-1f0e2d3c4b5a";

/// A fresh sync root, removed when dropped.
struct Root(PathBuf);

impl Root {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        Self(std::env::temp_dir().join(format!(
            "band-sheets-library-{name}-{}-{nanos}",
            std::process::id()
        )))
    }

    fn library(&self) -> Library {
        Library::new(&self.0)
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_missing_root_has_no_songs() {
    let root = Root::new("missing");
    assert_eq!(root.library().songs().unwrap(), Vec::<String>::new());
}

#[test]
fn the_first_device_founds_a_song_and_the_second_opens_it() {
    let root = Root::new("found");
    let lib = root.library();

    let (mut a, founded) = lib.open_or_found(ID, "d-a", "person-a").unwrap();
    assert!(founded);
    a.edit(|s| s.import_text(SONG)).unwrap();
    a.adopt_own().unwrap();
    assert!(a.save().unwrap());
    assert!(root.0.join(ID).join("project.json").is_file());
    assert!(root.0.join(ID).join("devices").join("d-a.bin").is_file());
    assert_eq!(lib.songs().unwrap(), vec![ID.to_string()]);

    let (b, founded) = lib.open_or_found(ID, "d-b", "person-b").unwrap();
    assert!(!founded);
    assert_eq!(b.view().text(), SONG);
    // Not registered: the sync folder does not tell who owns a file.
    assert!(!b.is_mainline());
}

#[test]
fn edits_of_one_block_on_two_desktops_show_both_versions() {
    let root = Root::new("conflict");
    let lib = root.library();
    let (mut a, _) = lib.open_or_found(ID, "d-a", "person-a").unwrap();
    a.edit(|s| s.import_text(SONG)).unwrap();
    a.adopt_own().unwrap();
    a.save().unwrap();
    let (mut b, _) = lib.open_or_found(ID, "d-b", "person-a").unwrap();
    a.register("d-b.main", "person-a").unwrap();
    a.save().unwrap();
    b.pull().unwrap();
    assert!(b.is_mainline());

    let edit = |p: &mut band_sheets_core::Project<_>, to: &str| {
        let from = p.view().text();
        p.edit(|s| s.import_edit(&from, &SONG.replace("[C]a", to)))
            .unwrap();
        p.adopt_own().unwrap();
        p.save().unwrap();
    };
    edit(&mut a, "[C]from a");
    edit(&mut b, "[C]from b");
    a.pull().unwrap();

    let conflicts = ViewConflict::all(a.view());
    assert_eq!(conflicts.len(), 1);
    let json = serde_json::to_value(&conflicts[0]).unwrap();
    assert_eq!(json["place"], "chart");
    assert_eq!(json["label"], "A");
    assert!(json.get("part").is_none());
    assert_eq!(json["candidates"].as_array().unwrap().len(), 2);

    let status = serde_json::to_value(Status::of(&mut a)).unwrap();
    assert_eq!(status["device"], "d-a");
    assert_eq!(status["isMainline"], true);
    assert_eq!(status["mainlineWriters"][0]["writer"], "d-a.main");
    assert_eq!(status["mainlineWriters"][0]["founder"], true);
    assert_eq!(status["mainlineWriters"][1]["writer"], "d-b.main");
}

#[test]
fn only_song_folders_with_a_project_are_listed() {
    let root = Root::new("list");
    let lib = root.library();
    lib.open_or_found("song-2", "d-a", "p").unwrap();
    lib.open_or_found("song-1", "d-a", "p").unwrap();
    // A song still arriving (no project.json yet), a cloud client's own
    // folder, a stray file.
    fs::create_dir_all(root.0.join("song-3").join("devices")).unwrap();
    fs::create_dir_all(root.0.join(".tmp.drivedownload")).unwrap();
    fs::write(root.0.join("desktop.ini"), b"").unwrap();
    assert_eq!(lib.songs().unwrap(), vec!["song-1", "song-2"]);
}

#[test]
fn song_ids_never_leave_the_root() {
    let long = "x".repeat(60);
    let bad = [
        "", "..", "a/b", "a\\b", "a.b", "C:", &long, "CON", "nul", "Com1", "LPT9",
    ];
    for bad in bad {
        assert!(
            matches!(validate_song(bad), Err(Error::InvalidSong(_))),
            "{bad:?}"
        );
        assert!(Library::new("root").store(bad).is_err(), "{bad:?}");
    }
    validate_song(ID).unwrap();
    validate_song("console").unwrap();
    validate_song("COM10").unwrap();
}
