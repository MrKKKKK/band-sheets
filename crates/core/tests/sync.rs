//! One project folder shared by several devices (issues #130, #136, #139):
//! the design memo's 「1ファイル1書き手の変更履歴フォルダをローカル2つで試し、
//! pull/mergeを検証する」, with the mainline and personal layers.
//!
//! Each device has its own `Project` on the same `DirStore` folder (as
//! devices syncing one cloud folder would); each device only rewrites
//! `devices/<device>.bin`. `pc-a` founds the project (person `a`); `tab-b`
//! is a member (person `b`).

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{
    Base, ChangeKind, DirStore, Error, MemStore, Project, ProjectStore, Pulled,
};

const SONG: &str = "{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n\
    {start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n{start_of_part: Vo}\n\\section \"A\"\n\
    :4 C4 C4 C4 C4 |\n\\section \"B\"\n:4 F4 F4 F4 F4 |\n{end_of_part}\n";

type P = Project<DirStore>;

/// A fresh project folder, removed when dropped.
struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "band-sheets-core-{name}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn create(&self, device: &str, person: &str) -> P {
        Project::create(DirStore::new(&self.0), device, person, "song-1").unwrap()
    }

    fn open(&self, device: &str) -> P {
        Project::open(DirStore::new(&self.0), device).unwrap()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn set_text(p: &mut P, text: &str) {
    p.edit(|s| s.import_text(text)).unwrap();
}

fn edit(p: &mut P, from: &str, to: &str) {
    let text = p.view().text();
    assert!(text.contains(from), "{from:?} not in {text:?}");
    set_text(p, &text.replace(from, to));
}

/// Ids of every block `writer`'s layer changes.
fn changed_ids(p: &mut P, writer: &str) -> Vec<String> {
    p.proposal_changes(writer)
        .unwrap()
        .into_iter()
        .map(|c| c.id)
        .collect()
}

/// Adopts every change of `writer`'s layer (the owner's 「自動で採用」).
fn adopt_all(p: &mut P, writer: &str) -> usize {
    let ids = changed_ids(p, writer);
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    p.adopt(writer, &ids).unwrap()
}

/// `pc-a` founds the project with SONG on the mainline; `tab-b` opens it.
fn shared(name: &str) -> (Folder, P, P) {
    let f = Folder::new(name);
    let mut a = f.create("pc-a", "a");
    set_text(&mut a, SONG);
    let blocks = a.view().block_ids().len();
    assert_eq!(adopt_all(&mut a, "pc-a"), blocks);
    assert_eq!(a.mainline().text(), SONG);
    assert!(a.save().unwrap());
    let b = f.open("tab-b");
    assert_eq!(b.mainline().text(), SONG);
    assert_eq!(b.view().text(), SONG);
    assert!(a.is_mainline() && !b.is_mainline());
    (f, a, b)
}

#[test]
fn a_member_edit_stays_in_the_personal_layer() {
    let (_f, mut a, mut b) = shared("layer");
    edit(&mut b, "[F]b", "[F]b by b");
    assert!(b.save().unwrap());
    a.pull().unwrap();

    assert_eq!(a.mainline().text(), SONG);
    assert_eq!(a.view().text(), SONG);
    assert!(b.view().text().contains("[F]b by b"));
    assert_eq!(b.mainline().text(), SONG);

    let inbox = a.proposal_changes("tab-b").unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].kind, ChangeKind::Changed);
    assert!(inbox[0].text.as_deref().unwrap().contains("[F]b by b"));
    assert!(a.proposal("tab-b").unwrap().text().contains("[F]b by b"));
    assert_eq!(a.layers(), ["pc-a", "tab-b"]);
    let writers = a.mainline_writers();
    assert_eq!(writers.len(), 1);
    assert_eq!(
        (writers[0].writer.as_str(), writers[0].founder),
        ("pc-a.main", true)
    );
}

#[test]
fn adopting_one_block_leaves_the_member_clean() {
    let (_f, mut a, mut b) = shared("adopt");
    edit(&mut b, "[C]a", "[C]a by b");
    edit(&mut b, "[F]b", "[F]b by b");
    b.save().unwrap();
    a.pull().unwrap();

    let inbox = a.proposal_changes("tab-b").unwrap();
    assert_eq!(inbox.len(), 2);
    let verse = inbox
        .iter()
        .find(|c| c.text.as_deref().unwrap().contains("[C]a by b"))
        .unwrap();
    assert_eq!(a.adopt("tab-b", &[&verse.id]).unwrap(), 1);
    assert!(a.mainline().text().contains("[C]a by b"));
    assert!(!a.mainline().text().contains("[F]b by b"));
    assert!(a.save().unwrap());

    b.pull().unwrap();
    assert!(b.mainline().text().contains("[C]a by b"));
    assert!(b.view().text().contains("[C]a by b") && b.view().text().contains("[F]b by b"));
    assert!(b.view().conflicts().is_empty());
    assert_eq!(b.proposal_changes("tab-b").unwrap().len(), 1);
}

#[test]
fn a_pinned_base_waits_until_following_again() {
    let (_f, mut a, mut b) = shared("pin");
    let heads = b.mainline_heads();
    b.set_base(Base::Pinned(heads)).unwrap();
    assert!(!b.has_newer_mainline());
    edit(&mut a, "[C]a", "[C]a2");
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();

    b.pull().unwrap();
    assert!(b.mainline().text().contains("[C]a2"));
    assert_eq!(b.view().text(), SONG, "pinned");
    assert!(b.has_newer_mainline());
    b.set_base(Base::Latest).unwrap();
    assert!(!b.has_newer_mainline());
    assert!(b.view().text().contains("[C]a2"));
}

#[test]
fn pinning_before_my_own_changes_is_refused() {
    let (_f, mut a, mut b) = shared("pin-old");
    let old = b.mainline_heads();
    edit(&mut a, "[C]a", "[C]a2");
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();
    b.pull().unwrap();
    // b's edit is made on the newer mainline.
    edit(&mut b, "[C]a2", "[C]a3");
    assert!(matches!(
        b.set_base(Base::Pinned(old)),
        Err(Error::BaseTooOld)
    ));
    assert_eq!(b.base(), &Base::Latest);
    assert!(b.view().text().contains("[C]a3"));
}

#[test]
fn an_adopted_value_gives_way_to_later_mainline_changes() {
    let (_f, mut a, mut b) = shared("absorbed");
    a.register("tab-b.main", "b").unwrap();
    a.save().unwrap();
    b.pull().unwrap();
    assert!(b.is_mainline());
    // a's own edit of block B is adopted, then b changes block B on the
    // mainline: a's old value must not come back as 案A/案B or in the inbox.
    edit(&mut a, "[F]b", "[F]b by a");
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();
    b.pull().unwrap();
    edit(&mut b, "[F]b by a", "[F]b by b");
    adopt_all(&mut b, "tab-b");
    b.save().unwrap();
    a.pull().unwrap();

    assert!(a.mainline().text().contains("[F]b by b"));
    assert!(
        a.view().conflicts().is_empty(),
        "{:?}",
        a.view().conflicts()
    );
    assert!(a.view().text().contains("[F]b by b"));
    assert!(a.proposal_changes("pc-a").unwrap().is_empty());
    assert_eq!(adopt_all(&mut a, "pc-a"), 0, "nothing to revert");

    // A value the mainline never had still shows as 案A/案B.
    edit(&mut a, "[C]a", "[C]a by a");
    edit(&mut b, "[C]a", "[C]a by b");
    adopt_all(&mut b, "tab-b");
    b.save().unwrap();
    a.pull().unwrap();
    assert_eq!(a.view().conflicts().len(), 1);
}

#[test]
fn two_mainline_devices_adopting_one_block_show_both_values() {
    let (_f, mut a, mut b) = shared("both-adopt");
    a.register("tab-b.main", "b").unwrap();
    a.save().unwrap();
    b.pull().unwrap();
    assert!(b.is_mainline());
    // Both devices adopt their own edit of block A at the same time: the
    // mainline has 案A/案B, and so does each view (issue #144: settling an
    // adopted value must not hide them).
    edit(&mut a, "[C]a", "[C]a by a");
    adopt_all(&mut a, "pc-a");
    edit(&mut b, "[C]a", "[C]a by b");
    adopt_all(&mut b, "tab-b");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();

    assert_eq!(a.mainline().conflicts().len(), 1);
    assert_eq!(a.view().conflicts().len(), 1, "a sees both");
    assert_eq!(b.view().conflicts().len(), 1, "b sees both");

    // Both views show the same value first (the mainline's winner).
    assert_eq!(a.view().text(), b.view().text());

    // b picks a's value (issue #149): the mainline is resolved by b's
    // mainline writer, and both views settle once a reads it.
    let conflict = b.view().conflicts().remove(0);
    let by_a = conflict
        .candidates
        .iter()
        .find(|t| t.contains("[C]a by a"))
        .unwrap()
        .clone();
    b.choose(&conflict.id, &by_a).unwrap();
    assert!(b.mainline().conflicts().is_empty());
    assert!(
        b.view().conflicts().is_empty(),
        "{:?}",
        b.view().conflicts()
    );
    b.save().unwrap();
    a.pull().unwrap();
    assert!(a.mainline().conflicts().is_empty());
    assert!(
        a.view().conflicts().is_empty(),
        "{:?}",
        a.view().conflicts()
    );
    assert!(a.view().text().contains("[C]a by a"));
    assert_eq!(a.view().text(), b.view().text());
    assert!(matches!(
        a.choose(&conflict.id, &by_a),
        Err(Error::NotACandidate(_))
    ));
    assert_eq!(a.view().text(), b.view().text());
}

#[test]
fn a_member_chooses_the_mainline_value() {
    let (_f, mut a, mut b) = shared("member-choose");
    edit(&mut a, "[F]b", "[F]b-from-a");
    adopt_all(&mut a, "pc-a");
    edit(&mut b, "[F]b", "[F]b-from-b");
    a.save().unwrap();
    b.pull().unwrap();
    let conflict = b.view().conflicts().remove(0);

    // b (a member) picks the mainline's value (issue #149): settled in its
    // layer, and nothing is left to propose.
    let from_a = "{start_of_chorus: B}\n[F]b-from-a\n{end_of_chorus}\n";
    b.choose(&conflict.id, from_a).unwrap();
    assert!(b.view().conflicts().is_empty());
    assert!(b.view().text().contains("[F]b-from-a"));
    assert!(b.proposal_changes("tab-b").unwrap().is_empty());
}

#[test]
fn the_same_block_gives_alternatives_in_my_view_only() {
    let (_f, mut a, mut b) = shared("conflict");
    edit(&mut a, "[F]b", "[F]b-from-a");
    adopt_all(&mut a, "pc-a");
    edit(&mut b, "[F]b", "[F]b-from-b");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();

    let conflicts = b.view().conflicts();
    assert_eq!(conflicts.len(), 1);
    let mut texts = conflicts[0].candidates.clone();
    texts.sort();
    assert_eq!(
        texts,
        [
            "{start_of_chorus: B}\n[F]b-from-a\n{end_of_chorus}\n",
            "{start_of_chorus: B}\n[F]b-from-b\n{end_of_chorus}\n",
        ]
    );
    assert!(a.mainline().text().contains("[F]b-from-a"));
    assert!(!a.mainline().text().contains("from-b"));
    assert!(a.view().conflicts().is_empty());

    // The inbox offers b's text, not the mainline's.
    let inbox = a.proposal_changes("tab-b").unwrap();
    assert_eq!(inbox.len(), 1);
    assert!(inbox[0].text.as_deref().unwrap().contains("from-b"));

    // b keeps its own text: settled in b's view, mainline untouched.
    let mine = conflicts[0]
        .candidates
        .iter()
        .position(|t| t.contains("from-b"))
        .unwrap();
    b.edit(|s| s.resolve(&conflicts[0].id, mine)).unwrap();
    assert!(b.view().conflicts().is_empty());
    assert!(b.view().text().contains("from-b"));
    assert!(b.mainline().text().contains("from-a"));

    // The owner adopts it after all: b's view stays clean.
    adopt_all(&mut a, "tab-b");
    a.save().unwrap();
    b.save().unwrap();
    b.pull().unwrap();
    assert!(b.mainline().text().contains("from-b"));
    assert!(b.view().conflicts().is_empty());
    assert!(b.proposal_changes("tab-b").unwrap().is_empty());
}

#[test]
fn a_nominated_member_writes_the_mainline_until_taken_off() {
    let (_f, mut a, mut b) = shared("nominate");
    assert!(matches!(b.adopt("tab-b", &[]), Err(Error::NotMainline)));
    assert!(matches!(
        b.register("tab-b.main", "b"),
        Err(Error::NotMainline)
    ));

    a.register("tab-b.main", "b").unwrap();
    a.save().unwrap();
    b.pull().unwrap();
    assert!(b.is_mainline());
    assert_eq!(b.mainline_writers().len(), 2);

    edit(&mut b, "[C]a", "[C]a by b");
    adopt_all(&mut b, "tab-b");
    b.save().unwrap();
    a.pull().unwrap();
    assert!(a.mainline().text().contains("[C]a by b"));

    // a takes b off; b adopts once more before it hears of that.
    a.unregister("tab-b.main").unwrap();
    a.save().unwrap();
    edit(&mut b, "[F]b", "[F]b late");
    adopt_all(&mut b, "tab-b");
    b.save().unwrap();
    a.pull().unwrap();
    assert!(
        a.mainline().text().contains("[C]a by b"),
        "earlier changes stay"
    );
    assert!(!a.mainline().text().contains("[F]b late"));
    assert_eq!(a.mainline_writers().len(), 1);

    b.pull().unwrap();
    assert!(!b.is_mainline());
    assert!(!b.mainline().text().contains("[F]b late"));
    assert!(b.view().text().contains("[F]b late"), "still in b's layer");
    assert!(matches!(
        a.unregister("pc-a.main"),
        Err(Error::FounderStays)
    ));
}

#[test]
fn a_new_device_of_the_owner_needs_registering() {
    let (f, mut a, _b) = shared("device");
    let mut web = f.open("web-a");
    assert!(!web.is_mainline());
    a.register("web-a.main", "a").unwrap();
    a.save().unwrap();
    web.pull().unwrap();
    assert!(web.is_mainline());
    let people: Vec<String> = web
        .mainline_writers()
        .into_iter()
        .map(|w| w.person)
        .collect();
    assert_eq!(people, ["a", "a"]);
}

#[test]
fn a_block_removed_while_edited_is_kept_as_orphan() {
    let (_f, mut a, mut b) = shared("orphan");
    let chorus = "{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n";
    edit(&mut a, chorus, "");
    assert_eq!(
        a.proposal_changes("pc-a").unwrap()[0].kind,
        ChangeKind::Removed
    );
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();
    edit(&mut b, "[F]b", "[F]b edited");
    b.pull().unwrap();

    assert!(!b.view().text().contains("[F]b"));
    let orphans = b.view().orphans();
    assert_eq!(orphans.len(), 1);
    assert!(orphans[0].text.contains("[F]b edited"));
    let at = b.view().block_ids().len() - 4;
    b.edit(|s| s.restore_orphan(&orphans[0].id, at)).unwrap();
    assert!(b.view().orphans().is_empty());
    assert!(b.view().text().contains("[F]b edited"));
    assert!(!b.mainline().text().contains("[F]b"));
}

#[test]
fn adding_the_same_section_on_both_sides() {
    let (_f, mut a, mut b) = shared("same-add");
    let bridge = "{sob: C}\nsame\n{eob}\n";
    for p in [&mut a, &mut b] {
        let text = p.view().text() + "\n" + bridge;
        set_text(p, &text);
    }
    let added = a.proposal_changes("pc-a").unwrap();
    // The blank line before it and the bridge.
    assert_eq!(added.len(), 2);
    assert!(added.iter().all(|c| c.kind == ChangeKind::Added));
    adopt_all(&mut a, "pc-a");
    assert!(a.mainline().text().ends_with(bridge));
    a.save().unwrap();
    b.pull().unwrap();
    assert_eq!(b.view().text().matches("{sob: C}").count(), 1);
    assert!(b.view().conflicts().is_empty());
    assert_eq!(b.view().text(), a.mainline().text());
}

#[test]
fn starting_apart_still_converges() {
    // The member imports the same file before the owner's first sync.
    let f = Folder::new("apart");
    let mut a = f.create("pc-a", "a");
    let mut b = f.open("tab-b");
    set_text(&mut a, SONG);
    set_text(&mut b, SONG);
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
    assert_eq!(b.view().text(), SONG);
    assert!(b.view().conflicts().is_empty());
    assert!(a.proposal_changes("tab-b").unwrap().is_empty());
}

/// A copy of `f` with `project.json` and only the device files given (a web
/// member who picked only those files).
fn picked(f: &Folder, name: &str, devices: &[&str]) -> Folder {
    let to = Folder::new(name);
    fs::copy(f.0.join("project.json"), to.0.join("project.json")).unwrap();
    fs::create_dir_all(to.0.join("devices")).unwrap();
    for d in devices {
        let file = format!("devices/{d}.bin");
        fs::copy(f.0.join(&file), to.0.join(&file)).unwrap();
    }
    to
}

#[test]
fn the_owner_file_alone_carries_the_mainline_and_the_layers_read() {
    let (f, mut a, mut b) = shared("relay");
    edit(&mut b, "[F]b", "[F]b by b");
    b.save().unwrap();
    a.pull().unwrap();
    assert!(a.needs_save(), "a's file should relay b's changes");
    assert!(a.save().unwrap());

    let web = picked(&f, "relay-web", &["pc-a"]);
    let mut c = web.open("web-c");
    assert_eq!(c.mainline().text(), SONG);
    assert_eq!(c.layers(), ["pc-a", "tab-b"]);
    assert!(c.proposal("tab-b").unwrap().text().contains("[F]b by b"));
    assert!(!c.view().text().contains("by b"), "not in c's view");
}

#[test]
fn pull_reads_changed_files_and_retries_broken_ones() {
    let (f, mut a, mut b) = shared("pull");
    assert_eq!(b.pull().unwrap(), Pulled::default(), "nothing changed");
    edit(&mut a, "[C]a", "[C]a2");
    adopt_all(&mut a, "pc-a");
    a.save().unwrap();
    assert_eq!(b.pull().unwrap().read, 1);
    assert!(b.mainline().text().contains("[C]a2"));

    // A device whose copy of a's file is still arriving.
    let whole = fs::read(f.0.join("devices/pc-a.bin")).unwrap();
    let web = picked(&f, "pull-web", &[]);
    fs::write(web.0.join("devices/pc-a.bin"), &whole[..whole.len() / 2]).unwrap();
    let mut c = web.open("web-c");
    let pulled = c.pull().unwrap();
    assert_eq!(pulled.unreadable, ["pc-a"]);
    assert_eq!(c.mainline().text(), "");
    fs::write(web.0.join("devices/pc-a.bin"), &whole).unwrap();
    assert_eq!(c.pull().unwrap().read, 1);
    assert_eq!(c.mainline().text(), a.mainline().text());
}

#[test]
fn reopening_continues_and_pull_keeps_unsaved_edits() {
    let (f, mut a, _b) = shared("reopen");
    edit(&mut a, "[C]a", "[C]a2");
    a.pull().unwrap();
    assert!(a.view().text().contains("[C]a2"), "pull keeps the edit");
    assert!(a.save().unwrap());
    drop(a);

    let mut again = f.open("pc-a");
    assert!(again.is_mainline());
    assert!(again.view().text().contains("[C]a2"));
    assert!(!again.needs_save(), "nothing new to save");
    assert!(!again.save().unwrap());
    edit(&mut again, "[C]a2", "[C]a3");
    adopt_all(&mut again, "pc-a");
    assert!(again.save().unwrap());
    let store = again.store();
    assert_eq!(store.devices().unwrap(), ["pc-a"], "tab-b never saved");
}

#[test]
fn project_file_rules() {
    let f = Folder::new("project-file");
    assert!(matches!(
        Project::open(DirStore::new(&f.0), "pc-a"),
        Err(Error::NoProject)
    ));
    let _a = f.create("pc-a", "a");
    assert!(matches!(
        Project::create(DirStore::new(&f.0), "pc-b", "b", "song-1"),
        Err(Error::Io(_))
    ));
    assert!(matches!(
        Project::open(DirStore::new(&f.0), "bad.device"),
        Err(Error::InvalidWriter(_))
    ));
    fs::write(f.0.join("project.json"), r#"{"format":"x"}"#).unwrap();
    assert!(matches!(
        Project::open(DirStore::new(&f.0), "pc-a"),
        Err(Error::InvalidProject(_))
    ));
}

/// The web app's way: the page moves the bytes, the project only sees a
/// [`MemStore`].
#[test]
fn a_mem_store_project_with_the_caller_moving_files() {
    type M = Project<MemStore>;
    let mut a: M = Project::create(MemStore::new(), "web-a", "acct-1", "song-1").unwrap();
    let project_json = a.store_mut().take_created_project().unwrap();
    assert!(a.store_mut().take_created_project().is_none(), "once");
    set_text_m(&mut a, SONG);
    assert_eq!(a.adopt_own().unwrap(), a.view().block_ids().len());
    assert_eq!(a.mainline().text(), SONG);
    assert!(a.save().unwrap());
    let written = a.store_mut().take_written();
    assert_eq!(written.keys().collect::<Vec<_>>(), ["web-a"]);
    assert!(a.store_mut().take_written().is_empty());

    // Another device of the same account opens it from the downloaded files.
    let mut store = MemStore::new();
    store.put_project(project_json);
    store.put_file("web-a", written["web-a"].clone());
    store.put_file("bad.id", vec![1, 2, 3]);
    let mut b: M = Project::open(store, "ipad-b").unwrap();
    assert_eq!(b.view().text(), SONG);
    assert!(!b.is_mainline());

    // a sees b's file (same account) and registers it.
    edit_m(&mut b, "[F]b", "[F]b on ipad");
    b.save().unwrap();
    let from_b = b.store_mut().take_written().remove("ipad-b").unwrap();
    a.store_mut().put_file("ipad-b", from_b);
    assert_eq!(a.pull().unwrap().read, 1);
    a.register("ipad-b.main", "acct-1").unwrap();
    a.save().unwrap();
    let from_a = a.store_mut().take_written().remove("web-a").unwrap();
    b.store_mut().put_file("web-a", from_a);
    b.pull().unwrap();
    assert!(b.is_mainline());

    // Now b's own edits reach the mainline by adopting them itself.
    assert_eq!(b.adopt_own().unwrap(), 1);
    assert!(b.mainline().text().contains("[F]b on ipad"));
    assert_eq!(b.adopt_own().unwrap(), 0, "nothing left");
}

fn set_text_m(p: &mut Project<MemStore>, text: &str) {
    p.edit(|s| s.import_text(text)).unwrap();
}

fn edit_m(p: &mut Project<MemStore>, from: &str, to: &str) {
    let text = p.view().text();
    set_text_m(p, &text.replace(from, to));
}
