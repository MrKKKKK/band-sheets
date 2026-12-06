//! A desktop sharing the web app's folder (issue #162): the web app creates
//! every file in `sync/`, the desktop only rewrites them, keeps the rest in
//! its pending folder and asks for places in its link file.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{Library, LinkDevice, MemStore, Project, ProjectStore, device_code};

const SONG: &str = "{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n";
const ID: &str = "0b6f3c1e-4c1a-4d8e-9a57-1f0e2d3c4b5a";
const DESKTOP: &str = "d1234abcd";
const WEB: &str = "wabcdefabcdef";

/// The web app's folder and a desktop's pending folder, removed when dropped.
struct Root(PathBuf);

impl Root {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = Self(std::env::temp_dir().join(format!(
            "band-sheets-web-{name}-{}-{nanos}",
            std::process::id()
        )));
        fs::create_dir_all(root.sync()).unwrap();
        root
    }

    fn folder(&self) -> PathBuf {
        self.0.join("band-sheets")
    }

    fn sync(&self) -> PathBuf {
        self.folder().join("sync")
    }

    fn pending(&self) -> PathBuf {
        self.0.join("pending")
    }

    fn library(&self) -> Library {
        Library::detect(self.folder(), self.pending())
    }

    /// File names in `sync/`, sorted.
    fn sync_files(&self) -> Vec<String> {
        names(&self.sync())
    }

    /// What the web app does: create a file in `sync/`.
    fn web_creates(&self, name: &str, bytes: &[u8]) {
        fs::write(self.sync().join(name), bytes).unwrap();
    }

    fn link_file(&self) -> PathBuf {
        self.sync()
            .join(format!("link-{}.json", device_code(DESKTOP)))
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn me() -> LinkDevice<'static> {
    LinkDevice {
        device: DESKTOP,
        name: "自宅のデスクトップ",
        owner: "けい",
        person: "p-desktop",
    }
}

/// The web app founds the song on Drive (as `DeviceSync` does through a
/// `MemStore`) and uploads its files into `sync/`.
fn web_founds(root: &Root) -> Project<MemStore> {
    let mut web = Project::create(MemStore::new(), WEB, "perm-1", ID).unwrap();
    web.edit(|s| s.import_text(SONG)).unwrap();
    web.adopt_own().unwrap();
    web.save().unwrap();
    let project = web.store_mut().take_created_project().unwrap();
    root.web_creates(&format!("{ID}.project.json"), &project);
    upload(root, &mut web);
    web
}

fn upload(root: &Root, web: &mut Project<MemStore>) {
    for (device, bytes) in web.store_mut().take_written() {
        root.web_creates(&format!("{ID}.{device}.bin"), &bytes);
    }
}

#[test]
fn a_folder_with_sync_is_the_web_apps() {
    let root = Root::new("detect");
    assert!(root.library().is_web());
    assert!(!Library::detect(root.pending(), root.pending()).is_web());
    // A song folder named "sync" is not the web app's folder.
    let lib = Library::new(root.0.join("songs"));
    lib.open_or_found("sync", DESKTOP, "p").unwrap();
    assert!(!Library::detect(root.0.join("songs"), root.pending()).is_web());
}

#[test]
fn a_song_founded_on_the_desktop_waits_until_the_web_app_makes_its_place() {
    let root = Root::new("found");
    let lib = root.library();

    let (mut desk, founded) = lib.open_or_found(ID, DESKTOP, "p-desktop").unwrap();
    assert!(founded);
    desk.edit(|s| s.import_text(SONG)).unwrap();
    desk.adopt_own().unwrap();
    assert!(desk.save().unwrap());
    // Nothing in sync/: the web app would not see it.
    assert_eq!(root.sync_files(), Vec::<String>::new());
    assert_eq!(lib.songs().unwrap(), vec![ID.to_string()]);
    // Not linked yet: nothing to answer, nothing created.
    assert_eq!(lib.answer_link(&me()).unwrap(), None);
    assert_eq!(root.sync_files(), Vec::<String>::new());

    // The web app links the desktop by its code.
    root.web_creates(
        &format!("link-{}.json", device_code(DESKTOP)),
        format!(
            r#"{{"format":"band-sheets-link-1","code":"{}","webPerson":"perm-1","createdAt":"2026-12-06"}}"#,
            device_code(DESKTOP)
        )
        .as_bytes(),
    );
    let answer = lib.answer_link(&me()).unwrap().unwrap();
    assert!(answer.written);
    assert_eq!(answer.web_person.as_deref(), Some("perm-1"));
    assert_eq!(answer.waiting, vec![ID.to_string()]);
    let link: serde_json::Value =
        serde_json::from_slice(&fs::read(root.link_file()).unwrap()).unwrap();
    assert_eq!(link["device"], DESKTOP);
    assert_eq!(link["name"], "自宅のデスクトップ");
    assert_eq!(link["owner"], "けい");
    assert_eq!(link["person"], "p-desktop");
    assert_eq!(link["createdAt"], "2026-12-06", "the web app's fields stay");
    assert_eq!(link["songs"][0]["song"], ID);
    let project = link["songs"][0]["project"].as_str().unwrap();
    assert!(project.contains(&format!("{DESKTOP}.main")));
    // Nothing changed: not rewritten.
    assert!(!lib.answer_link(&me()).unwrap().unwrap().written);

    // The web app creates the project and an empty place for the desktop.
    root.web_creates(&format!("{ID}.project.json"), project.as_bytes());
    root.web_creates(&format!("{ID}.{DESKTOP}.bin"), b"");
    // An empty place is no device file yet.
    assert_eq!(
        lib.store(ID, "d-other").unwrap().devices().unwrap(),
        Vec::<String>::new()
    );

    // The next save moves the file there, though nothing new was edited.
    assert!(desk.save().unwrap());
    assert!(!desk.save().unwrap());
    assert_eq!(names(&root.pending()), Vec::<String>::new());
    assert!(
        !fs::read(root.sync().join(format!("{ID}.{DESKTOP}.bin")))
            .unwrap()
            .is_empty()
    );
    let answer = lib.answer_link(&me()).unwrap().unwrap();
    assert!(answer.written);
    assert!(answer.waiting.is_empty());

    // The web app reads the desktop's file as one more device.
    let mut web = MemStore::new();
    web.put_project(fs::read(root.sync().join(format!("{ID}.project.json"))).unwrap());
    web.put_file(
        DESKTOP,
        fs::read(root.sync().join(format!("{ID}.{DESKTOP}.bin"))).unwrap(),
    );
    let web = Project::open(web, WEB).unwrap();
    assert_eq!(web.mainline().text(), SONG);

    // Reopened, the desktop reads its file from its place.
    drop(desk);
    let (desk, founded) = lib.open_or_found(ID, DESKTOP, "p-desktop").unwrap();
    assert!(!founded);
    assert_eq!(desk.view().text(), SONG);
}

#[test]
fn a_song_from_the_web_app_is_read_and_its_place_rewritten() {
    let root = Root::new("web");
    let lib = root.library();
    let mut web = web_founds(&root);

    let (mut desk, founded) = lib.open_or_found(ID, DESKTOP, "p-desktop").unwrap();
    assert!(!founded);
    assert_eq!(desk.view().text(), SONG);
    let before = root.sync_files();

    // No place yet: the edit waits in the pending folder.
    let edited = SONG.replace("[C]a", "[C]from the desktop");
    desk.edit(|s| s.import_edit(SONG, &edited)).unwrap();
    assert!(desk.save().unwrap());
    assert_eq!(root.sync_files(), before);
    root.web_creates(
        &format!("link-{}.json", device_code(DESKTOP)),
        format!(
            r#"{{"format":"band-sheets-link-1","code":"{}"}}"#,
            device_code(DESKTOP)
        )
        .as_bytes(),
    );
    let answer = lib.answer_link(&me()).unwrap().unwrap();
    assert_eq!(answer.waiting, vec![ID.to_string()]);
    let link: serde_json::Value =
        serde_json::from_slice(&fs::read(root.link_file()).unwrap()).unwrap();
    assert!(
        link["songs"][0].get("project").is_none(),
        "sync/ has the project"
    );

    // The web app makes the place, registers the desktop (same account)
    // and reads its proposal.
    root.web_creates(&format!("{ID}.{DESKTOP}.bin"), b"");
    assert!(desk.save().unwrap());
    let bytes = fs::read(root.sync().join(format!("{ID}.{DESKTOP}.bin"))).unwrap();
    web.store_mut().put_file(DESKTOP, bytes);
    web.pull().unwrap();
    web.register(&format!("{DESKTOP}.main"), "perm-1").unwrap();
    web.save().unwrap();
    upload(&root, &mut web);

    // Now on the mainline, the desktop adopts its own edit.
    desk.pull().unwrap();
    assert!(desk.is_mainline());
    desk.adopt_own().unwrap();
    desk.save().unwrap();
    assert_eq!(root.sync_files().len(), before.len() + 2);
    let bytes = fs::read(root.sync().join(format!("{ID}.{DESKTOP}.bin"))).unwrap();
    web.store_mut().put_file(DESKTOP, bytes);
    web.pull().unwrap();
    assert_eq!(web.mainline().text(), edited);
}

#[test]
fn duplicates_empty_files_and_other_codes_are_ignored() {
    let root = Root::new("ignore");
    let lib = root.library();
    web_founds(&root);
    let web_file = fs::read(root.sync().join(format!("{ID}.{WEB}.bin"))).unwrap();
    // A cloud client's duplicate and an empty place of another device.
    root.web_creates(&format!("{ID}.{WEB} (1).bin"), &web_file);
    root.web_creates(&format!("{ID}.wother.bin"), b"");
    root.web_creates("not-a-song.project.json", b"");
    assert_eq!(
        lib.store(ID, DESKTOP).unwrap().devices().unwrap(),
        vec![WEB.to_string()]
    );
    assert_eq!(lib.songs().unwrap(), vec![ID.to_string()]);

    // A link file for another code, or one that does not read, is not ours.
    root.web_creates(
        &format!("link-{}.json", device_code(DESKTOP)),
        br#"{"format":"band-sheets-link-1","code":"D-AAAA-AA"}"#,
    );
    assert_eq!(lib.answer_link(&me()).unwrap(), None);
    root.web_creates(&format!("link-{}.json", device_code(DESKTOP)), b"{");
    assert_eq!(lib.answer_link(&me()).unwrap(), None);
    // A folder of song folders has no link files.
    assert_eq!(
        Library::new(root.folder()).answer_link(&me()).unwrap(),
        None
    );
}
