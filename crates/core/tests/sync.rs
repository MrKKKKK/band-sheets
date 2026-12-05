//! Two writers sharing one project folder (issue #130): the design memo's
//! 「1ファイル1書き手の変更履歴フォルダをローカル2つで試し、pull/mergeを検証する」.
//!
//! Each writer has its own `Replica` on the same `DirStore` folder (as two
//! devices syncing one cloud folder would); writers only add files to
//! `changes/<writer>/`.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{ChangeStore, DirStore, Replica};

const SONG: &str = "{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n\
    {start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n{start_of_part: Vo}\n\\section \"A\"\n\
    :4 C4 C4 C4 C4 |\n\\section \"B\"\n:4 F4 F4 F4 F4 |\n{end_of_part}\n";

/// A fresh project folder, removed when dropped.
struct Project(PathBuf);

impl Project {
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

    fn open(&self, writer: &str) -> Replica<DirStore> {
        Replica::open(DirStore::new(&self.0), writer).unwrap()
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn edit(r: &mut Replica<DirStore>, from: &str, to: &str) {
    let text = r.song().text();
    assert!(text.contains(from), "{from:?} not in {text:?}");
    r.song_mut().import_text(&text.replace(from, to)).unwrap();
}

/// Project with SONG written by `a`, and `b` opened after that.
fn shared(name: &str) -> (Project, Replica<DirStore>, Replica<DirStore>) {
    let p = Project::new(name);
    let mut a = p.open("pc-a");
    a.song_mut().import_text(SONG).unwrap();
    assert_eq!(a.save().unwrap().as_deref(), Some("000001.bin"));
    let b = p.open("tab-b");
    assert_eq!(b.song().text(), SONG);
    (p, a, b)
}

#[test]
fn edits_of_different_blocks_merge() {
    let (_p, mut a, mut b) = shared("merge");
    edit(&mut a, "[C]a", "[C]a [G]a2");
    edit(&mut b, "[F]b", "[F]b [C]b2");
    edit(&mut b, ":4 F4 F4 F4 F4 |", ":4 F4 G4 A4 F4 |");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
    let merged = SONG
        .replace("[C]a", "[C]a [G]a2")
        .replace("[F]b", "[F]b [C]b2")
        .replace(":4 F4 F4 F4 F4 |", ":4 F4 G4 A4 F4 |");
    assert_eq!(a.song().text(), merged);
    assert_eq!(b.song().text(), merged);
    assert!(a.song().conflicts().is_empty() && b.song().conflicts().is_empty());
    // Each writer only wrote to its own folder.
    let store = a.store();
    assert_eq!(store.writers().unwrap(), ["pc-a", "tab-b"]);
    assert_eq!(store.files("pc-a").unwrap(), ["000001.bin", "000002.bin"]);
    assert_eq!(store.files("tab-b").unwrap(), ["000001.bin"]);
}

#[test]
fn same_block_gives_alternatives_until_resolved() {
    let (_p, mut a, mut b) = shared("conflict");
    edit(&mut a, "[F]b", "[F]b-from-a");
    edit(&mut b, "[F]b", "[F]b-from-b");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();

    let ca = a.song().conflicts();
    assert_eq!(ca, b.song().conflicts(), "same 案A/案B on both sides");
    assert_eq!(ca.len(), 1);
    let mut texts = ca[0].candidates.clone();
    texts.sort();
    assert_eq!(
        texts,
        [
            "{start_of_chorus: B}\n[F]b-from-a\n{end_of_chorus}\n",
            "{start_of_chorus: B}\n[F]b-from-b\n{end_of_chorus}\n",
        ]
    );
    // Both show the same text meanwhile: the first candidate.
    assert_eq!(a.song().text(), b.song().text());
    assert!(a.song().text().contains(&ca[0].candidates[0]));

    // b picks a's version; after a pull a sees it resolved too.
    let pick = ca[0]
        .candidates
        .iter()
        .position(|t| t.contains("from-a"))
        .unwrap();
    b.song_mut().resolve(&ca[0].id, pick).unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    for r in [&a, &b] {
        assert!(r.song().conflicts().is_empty());
        assert!(r.song().text().contains("[F]b-from-a"));
        assert!(!r.song().text().contains("from-b"));
    }
}

#[test]
fn editing_a_conflicted_block_resolves_it() {
    let (_p, mut a, mut b) = shared("edit-resolves");
    edit(&mut a, "[C]a", "[C]x");
    edit(&mut b, "[C]a", "[C]y");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    assert_eq!(a.song().conflicts().len(), 1);
    // Editing ANOTHER block keeps the conflict.
    edit(&mut a, "[F]b", "[F]z");
    assert_eq!(a.song().conflicts().len(), 1);
    // Writing the conflicted block itself settles it.
    let shown = a.song().conflicts()[0].candidates[0].clone();
    let fixed = shown.replace("[C]x", "[C]xy").replace("[C]y", "[C]xy");
    edit(&mut a, &shown, &fixed);
    assert!(a.song().conflicts().is_empty());
}

#[test]
fn adding_the_same_section_twice() {
    let (_p, mut a, mut b) = shared("same-add");
    let bridge = "{sob: C}\nsame\n{eob}\n";
    for r in [&mut a, &mut b] {
        let text = r.song().text() + "\n" + bridge;
        r.song_mut().import_text(&text).unwrap();
    }
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
    // Same id on both sides: one bridge, no conflict (identical texts).
    for r in [&a, &b] {
        assert_eq!(r.song().text().matches("{sob: C}").count(), 1);
        assert!(r.song().conflicts().is_empty());
    }
    assert_eq!(a.song().text(), b.song().text());
}

#[test]
fn removed_while_edited_is_kept_as_orphan() {
    let (_p, mut a, mut b) = shared("orphan");
    let chorus = "{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n";
    edit(&mut a, chorus, "");
    edit(&mut b, "[F]b", "[F]b edited");
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
    let orphans = a.song().orphans();
    assert_eq!(orphans, b.song().orphans());
    assert_eq!(orphans.len(), 1);
    assert!(orphans[0].text.contains("[F]b edited"));
    assert!(!a.song().text().contains("[F]b"));

    // Restoring puts it back where asked; discarding would drop it.
    let at = a.song().block_ids().len() - 4;
    a.song_mut().restore_orphan(&orphans[0].id, at).unwrap();
    assert!(a.song().orphans().is_empty());
    assert!(a.song().text().contains("[F]b edited"));
    b.song_mut().discard_orphan(&orphans[0].id).unwrap();
    assert!(b.song().orphans().is_empty());
}

#[test]
fn files_may_arrive_out_of_order() {
    let p = Project::new("order");
    let mut a = p.open("pc-a");
    a.song_mut().import_text(SONG).unwrap();
    a.save().unwrap();
    let mut b = p.open("tab-b");
    edit(&mut b, "[C]a", "[C]a by b");
    b.save().unwrap();

    // A third device sees b's file before a's (cloud sync gives no order).
    let late = Project::new("order-late");
    let copy = |w: &str, f: &str| {
        let dir = late.0.join("changes").join(w);
        fs::create_dir_all(&dir).unwrap();
        fs::copy(p.0.join("changes").join(w).join(f), dir.join(f)).unwrap();
    };
    copy("tab-b", "000001.bin");
    let mut c = late.open("phone-c");
    assert_eq!(c.song().text(), "", "b's change waits for its dependency");
    copy("pc-a", "000001.bin");
    assert_eq!(c.pull().unwrap(), 1);
    assert_eq!(c.song().text(), b.song().text());
}

#[test]
fn reopening_continues_the_own_folder() {
    let (p, mut a, _b) = shared("reopen");
    edit(&mut a, "[C]a", "[C]a2");
    a.save().unwrap();
    drop(a);
    let mut again = p.open("pc-a");
    assert!(again.song().text().contains("[C]a2"));
    assert_eq!(again.save().unwrap(), None, "nothing new to save");
    edit(&mut again, "[C]a2", "[C]a3");
    assert_eq!(again.save().unwrap().as_deref(), Some("000003.bin"));
}

#[test]
fn starting_apart_still_converges() {
    // Two devices import the same file before ever syncing.
    let p = Project::new("apart");
    let mut a = p.open("pc-a");
    let mut b = p.open("tab-b");
    a.song_mut().import_text(SONG).unwrap();
    b.song_mut().import_text(SONG).unwrap();
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
    for r in [&a, &b] {
        assert_eq!(r.song().text(), SONG);
        assert!(r.song().conflicts().is_empty());
    }
}
