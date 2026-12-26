//! A folder of song projects (issue #156): the desktop app's sync root,
//! shared by two desktops as one cloud-synced folder would be.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::report::{SongSummary, Status, ViewConflict};
use band_sheets_core::{BlobKind, DeviceCard, Error, Library, device_code, validate_song};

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
        assert!(Library::new("root").store(bad, "d-a").is_err(), "{bad:?}");
    }
    validate_song(ID).unwrap();
    validate_song("console").unwrap();
    validate_song("COM10").unwrap();
}

#[test]
fn devices_announce_themselves_with_a_card() {
    let root = Root::new("cards");
    let lib = root.library();
    assert_eq!(lib.cards().unwrap(), vec![]);
    let b = DeviceCard::new("d-b", "仕事部屋のPC", "MrK", "p-b", vec![]);
    let a = DeviceCard::new(
        "d-a",
        "自宅のデスクトップ",
        "MrK",
        "p-a",
        vec!["d-c".into()],
    );
    lib.write_card(&b).unwrap();
    lib.write_card(&a).unwrap();
    // A card still arriving, one named for another device, a stray file.
    let dir = root.0.join(".ice").join("devices");
    fs::write(dir.join("d-c.json"), b"{\"format\":").unwrap();
    fs::write(dir.join("d-x.json"), serde_json::to_vec(&a).unwrap()).unwrap();
    fs::write(dir.join("notes.txt"), b"").unwrap();
    assert_eq!(lib.cards().unwrap(), vec![a.clone(), b]);
    // Songs are not cards, and the card folder is not a song.
    lib.open_or_found("song-1", "d-a", "p-a").unwrap();
    assert_eq!(lib.songs().unwrap(), vec!["song-1"]);
    assert!(
        lib.write_card(&DeviceCard::new("../x", "", "", "p", vec![]))
            .is_err()
    );
}

#[test]
fn a_device_code_is_short_stable_and_unambiguous() {
    let code = device_code("d9q91ozk6oaff");
    assert_eq!(code, device_code("d9q91ozk6oaff"));
    assert_ne!(code, device_code("d9q91ozk6oafg"));
    assert_eq!(code.len(), 9);
    assert!(code.starts_with("D-") && code.as_bytes()[6] == b'-');
    assert!(!code[2..].contains(['0', 'O', '1', 'I']));
}

#[test]
fn a_song_summary_tells_the_standing_and_what_needs_a_look() {
    let root = Root::new("summary");
    let lib = root.library();
    let (mut a, _) = lib.open_or_found(ID, "d-a", "person-a").unwrap();
    a.edit(|s| s.import_text(SONG)).unwrap();
    a.adopt_own().unwrap();
    a.save().unwrap();
    // A member changes a block, which counts once it is sent (#171).
    let (mut m, _) = lib.open_or_found(ID, "d-m", "person-m").unwrap();
    let from = m.view().text();
    m.edit(|s| s.import_edit(&from, &SONG.replace("[C]a", "[C]m")))
        .unwrap();
    m.save().unwrap();
    a.pull().unwrap();
    assert_eq!(SongSummary::of(&mut a).proposals, 0);
    let ids: Vec<String> = m
        .my_proposals()
        .unwrap()
        .into_iter()
        .map(|p| p.change.id)
        .collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    m.send(&ids, 0).unwrap();
    m.save().unwrap();
    a.pull().unwrap();

    let s = SongSummary::of(&mut a);
    assert!(s.is_mainline);
    assert_eq!((s.conflicts, s.proposals), (0, 1));
    assert_eq!(s.mainline_writers.len(), 1);
    let s = SongSummary::of(&mut m);
    assert!(!s.is_mainline);
    assert_eq!(s.proposals, 0);
}

#[test]
fn blobs_are_stored_once_by_their_hash() {
    let root = Root::new("blobs");
    let lib = root.library();
    let wav = b"RIFF....WAVEfmt fake recording".to_vec();
    let name = lib.put_blob(&wav).unwrap();
    assert_eq!(name.len(), 68);
    assert!(name.ends_with(".wav"));
    assert!(lib.has_blob(&name).unwrap());
    let path = lib.blob_path(&name).unwrap();
    assert_eq!(path, root.0.join("blobs").join(&name));
    assert_eq!(fs::read(&path).unwrap(), wav);

    // The same bytes again write nothing: the file is the one already there.
    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    assert_eq!(lib.put_blob(&wav).unwrap(), name);
    assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), modified);
    // No temporary file is left behind.
    assert_eq!(fs::read_dir(lib.blob_dir()).unwrap().count(), 1);

    // A blob folder is not a song.
    assert_eq!(lib.songs().unwrap(), Vec::<String>::new());

    let other = format!("{}.wav", "0".repeat(64));
    assert!(!lib.has_blob(&other).unwrap());
    for bad in ["../project.json", "x.wav", &name.to_uppercase()] {
        assert!(matches!(lib.has_blob(bad), Err(Error::InvalidBlob(_))));
        assert!(matches!(lib.blob_path(bad), Err(Error::InvalidBlob(_))));
    }
}

#[test]
fn a_take_file_becomes_a_blob_without_being_read_whole() {
    let root = Root::new("blob-files");
    let lib = root.library();
    // Bigger than one piece of the copy (64 KiB).
    let take: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    fs::create_dir_all(&root.0).unwrap();
    let source = root.0.join("take.wav");
    fs::write(&source, &take).unwrap();
    let name = lib.put_blob_file(&source).unwrap();
    assert_eq!(
        name,
        lib.put_blob(&take).unwrap(),
        "the same name as its bytes"
    );
    assert_eq!(fs::read(lib.blob_path(&name).unwrap()).unwrap(), take);
    assert!(source.is_file(), "the caller removes the take");
    // Again: the blob is there already, and no temporary file is left.
    assert_eq!(lib.put_blob_file(&source).unwrap(), name);
    assert_eq!(fs::read_dir(lib.blob_dir()).unwrap().count(), 1);
    // A take that cannot be read fails and leaves nothing behind.
    assert!(lib.put_blob_file(&root.0.join("gone.wav")).is_err());
    assert_eq!(fs::read_dir(lib.blob_dir()).unwrap().count(), 1);
}

#[test]
fn a_plugin_state_becomes_a_state_blob() {
    // D7-3b: the same bytes as a recording and as a state are two blobs.
    let root = Root::new("state-blobs");
    let lib = root.library();
    fs::create_dir_all(&root.0).unwrap();
    let source = root.0.join("state.bin");
    fs::write(&source, b"ICET state").unwrap();
    let name = lib.put_blob_file_as(&source, BlobKind::State).unwrap();
    assert!(name.ends_with(".state"), "{name}");
    assert_eq!(
        lib.put_blob_as(b"ICET state", BlobKind::State).unwrap(),
        name
    );
    assert!(lib.has_blob(&name).unwrap());
    let audio = lib.put_blob(b"ICET state").unwrap();
    assert_eq!(audio.strip_suffix(".wav"), name.strip_suffix(".state"));
    assert_eq!(fs::read_dir(lib.blob_dir()).unwrap().count(), 2);
}

#[test]
fn the_web_apps_folder_keeps_blobs_at_its_root_too() {
    let root = Root::new("web-blobs");
    fs::create_dir_all(root.0.join("sync")).unwrap();
    let lib = Library::detect(&root.0, root.0.join("pending"));
    assert!(lib.is_web());
    let name = lib.put_blob(b"take 1").unwrap();
    assert!(root.0.join("blobs").join(&name).is_file());
    assert!(!root.0.join("sync").join(&name).exists());
}
