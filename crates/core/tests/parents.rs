//! Parent projects (setlist, album, medley: #178, docs/proposals-and-
//! parents-design.md §5): a `.bandset` text kept by the same sync layer as
//! a song, one line per block, placed apart from the songs.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::report::ViewConflict;
use band_sheets_core::{DocKind, Error, Library, MemStore, Project, ProjectStore};

const SET: &str = "{title: 春ライブ}\n{kind: setlist}\n\n\
                   {song: s-a | 夜明けの歌 | base: latest}\n\
                   {song: s-b | 帰り道 | base: latest}\n";
const PARENT: &str = "set-2027-spring";
const SONG_ID: &str = "song-1";

struct Root(PathBuf);

impl Root {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        Self(std::env::temp_dir().join(format!(
            "band-sheets-parents-{name}-{}-{nanos}",
            std::process::id()
        )))
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn two_desktops_change_different_songs_of_a_setlist() {
    let root = Root::new("merge");
    let lib = Library::new(&root.0);
    let (mut a, founded) = lib.open_or_found_parent(PARENT, "d-a", "p").unwrap();
    assert!(founded);
    assert_eq!(a.kind(), DocKind::Parent);
    a.edit(|s| s.import_text(SET)).unwrap();
    a.adopt_own().unwrap();
    a.register("d-b.main", "p").unwrap();
    a.save().unwrap();

    // Parents live under `.ice/parents/`, never in the song list.
    let folder = root.0.join(".ice").join("parents").join(PARENT);
    assert!(folder.join("project.json").is_file());
    let project_json = fs::read_to_string(folder.join("project.json")).unwrap();
    assert!(
        project_json.contains(r#""kind": "parent""#),
        "{project_json}"
    );
    assert_eq!(lib.parents().unwrap(), vec![PARENT.to_string()]);
    assert!(lib.songs().unwrap().is_empty());

    let (mut b, founded) = lib.open_or_found_parent(PARENT, "d-b", "p").unwrap();
    assert!(!founded);
    assert!(b.is_mainline());
    assert_eq!(b.view().text(), SET);

    // A transposes the first song while B sets the second one's tempo.
    let a_text = SET.replace(
        "夜明けの歌 | base: latest",
        "夜明けの歌 | base: latest | transpose: -2",
    );
    let b_text = SET.replace("帰り道 | base: latest", "帰り道 | base: latest | tempo: 96");
    a.edit(|s| s.import_text(&a_text)).unwrap();
    a.adopt_own().unwrap();
    b.edit(|s| s.import_text(&b_text)).unwrap();
    b.adopt_own().unwrap();
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();

    let both = SET
        .replace(
            "夜明けの歌 | base: latest",
            "夜明けの歌 | base: latest | transpose: -2",
        )
        .replace("帰り道 | base: latest", "帰り道 | base: latest | tempo: 96");
    assert_eq!(a.view().text(), both);
    assert_eq!(b.view().text(), both);
    assert!(a.view().conflicts().is_empty());
}

#[test]
fn one_song_line_changed_on_two_desktops_shows_both() {
    let root = Root::new("conflict");
    let lib = Library::new(&root.0);
    let (mut a, _) = lib.open_or_found_parent(PARENT, "d-a", "p").unwrap();
    a.edit(|s| s.import_text(SET)).unwrap();
    a.adopt_own().unwrap();
    a.register("d-b.main", "p").unwrap();
    a.save().unwrap();
    let (mut b, _) = lib.open_or_found_parent(PARENT, "d-b", "p").unwrap();

    a.edit(|s| s.import_text(&SET.replace("帰り道 |", "帰り道 | transpose: 1 |")))
        .unwrap();
    a.adopt_own().unwrap();
    b.edit(|s| s.import_text(&SET.replace("帰り道 |", "帰り道 | tempo: 80 |")))
        .unwrap();
    b.adopt_own().unwrap();
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();

    let conflicts = ViewConflict::all(a.view());
    assert_eq!(conflicts.len(), 1);
    let json = serde_json::to_value(&conflicts[0]).unwrap();
    assert_eq!(json["place"], "song");
    assert_eq!(json["label"], "s-b");
}

#[test]
fn a_song_id_is_not_opened_as_a_parent_and_the_other_way_round() {
    let root = Root::new("kinds");
    let lib = Library::new(&root.0);
    let (mut song, _) = lib.open_or_found(SONG_ID, "d-a", "p").unwrap();
    song.edit(|s| s.import_text("{title: 曲}\n")).unwrap();
    song.save().unwrap();
    // A song's project.json stays as older apps wrote it.
    let json = fs::read_to_string(root.0.join(SONG_ID).join("project.json")).unwrap();
    assert!(!json.contains("kind"), "{json}");

    let (parent, _) = lib.open_or_found_parent(PARENT, "d-a", "p").unwrap();
    drop(parent);
    // Same ids, other kind: refused, never founded or opened as the other.
    fs::create_dir_all(root.0.join(".ice").join("parents").join(SONG_ID)).unwrap();
    fs::copy(
        root.0.join(SONG_ID).join("project.json"),
        root.0
            .join(".ice/parents")
            .join(SONG_ID)
            .join("project.json"),
    )
    .unwrap();
    assert!(matches!(
        lib.open_or_found_parent(SONG_ID, "d-a", "p"),
        Err(Error::InvalidProject(_))
    ));
    assert_eq!(lib.songs().unwrap(), vec![SONG_ID.to_string()]);
    assert_eq!(lib.parents().unwrap(), vec![PARENT.to_string()]);
}

#[test]
fn the_web_folder_tells_parents_from_songs_by_their_project_json() {
    let root = Root::new("web");
    let sync = root.0.join("band-sheets").join("sync");
    fs::create_dir_all(&sync).unwrap();
    // What the web app makes: a song and a parent, founded in memory.
    for (id, kind) in [(SONG_ID, DocKind::Song), (PARENT, DocKind::Parent)] {
        let mut project = Project::create_kind(MemStore::new(), "wdevice", "p", id, kind).unwrap();
        let json = project.store_mut().take_created_project().unwrap();
        fs::write(sync.join(format!("{id}.project.json")), json).unwrap();
    }
    let lib = Library::detect(root.0.join("band-sheets"), root.0.join("pending"));
    assert!(lib.is_web());
    assert_eq!(lib.songs().unwrap(), vec![SONG_ID.to_string()]);
    assert_eq!(lib.parents().unwrap(), vec![PARENT.to_string()]);

    let store = lib.parent_store(PARENT, "d-desk").unwrap();
    assert!(store.read_project().unwrap().is_some());
    let parent = Project::open(store, "d-desk").unwrap();
    assert_eq!(parent.kind(), DocKind::Parent);
    assert!(matches!(
        lib.open_or_found(PARENT, "d-desk", "p"),
        Err(Error::InvalidProject(_))
    ));
}
