//! AI drafts as layers (#218, docs/ice-decisions.md §6 「AI の下書きは、案ごと
//! に 1 つの個人レイヤー」): an AI client reads the mainline and writes each
//! draft as `<device>.ai-<n>`, which reaches the inbox as a proposal.
//! `pc-a` founds the song (person `a`, mainline); `tab-b` is a member.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{
    ChangeKind, Decision, DirStore, DraftInfo, Error, Project, ai_draft_of, ai_writer, report,
};

const SONG: &str = "{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n\
    {start_of_chorus: B}\n[F]b\n{end_of_chorus}\n";

type P = Project<DirStore>;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "band-sheets-ai-{name}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn shared(name: &str) -> (Folder, P, P) {
    let f = Folder::new(name);
    let mut a = Project::create(DirStore::new(&f.0), "pc-a", "a", "song-1").unwrap();
    a.edit(|s| s.import_text(SONG)).unwrap();
    a.adopt_own().unwrap();
    a.save().unwrap();
    let b = Project::open(DirStore::new(&f.0), "tab-b").unwrap();
    (f, a, b)
}

fn info(title: &str) -> DraftInfo {
    DraftInfo {
        title: title.into(),
        client: "claude-code".into(),
        at: 1000,
    }
}

#[test]
fn ai_writers_are_named_per_device() {
    assert_eq!(ai_writer("pc-a", 3), "pc-a.ai-3");
    assert_eq!(ai_draft_of("pc-a.ai-3"), Some(("pc-a", 3)));
    for not in [
        "pc-a",
        "pc-a.main",
        "pc-a.ai-0",
        "pc-a.ai-01",
        "pc-a.ai-x",
        ".ai-1",
    ] {
        assert_eq!(ai_draft_of(not), None, "{not}");
    }
}

#[test]
fn each_draft_is_a_layer_that_reaches_the_inbox() {
    let (f, mut a, _b) = shared("inbox");
    let revision = a.mainline_revision();
    let text = a.mainline().text();

    let one = a
        .write_draft(
            &revision,
            &text.replace("[F]b", "[F]b [G]AI 1"),
            &info("サビ 案1"),
        )
        .unwrap();
    let two = a
        .write_draft(
            &revision,
            &text.replace("[F]b", "[Am]b AI 2"),
            &info("サビ 案2"),
        )
        .unwrap();
    assert_eq!(one.writer, "pc-a.ai-1");
    assert_eq!(two.writer, "pc-a.ai-2");
    assert_eq!(one.blocks.len(), 1);
    assert_eq!(one.blocks[0].kind, ChangeKind::Changed);

    // The mainline and my own layer did not change.
    assert_eq!(a.mainline().text(), SONG);
    assert_eq!(a.view().text(), SONG);
    assert!(a.my_proposals().unwrap().is_empty());

    let inbox = a.inbox().unwrap();
    let writers: Vec<&str> = inbox.iter().map(|e| e.writer.as_str()).collect();
    assert_eq!(writers, ["pc-a.ai-1", "pc-a.ai-2"]);
    assert_eq!(a.draft_info("pc-a.ai-2").unwrap().title, "サビ 案2");
    assert_eq!(a.draft_info("pc-a"), None);
    let views = report::inbox(&mut a).unwrap();
    assert_eq!(views[0].draft.as_ref().unwrap().client, "claude-code");
    assert_eq!(views[0].blocks[0].label.as_deref(), Some("B"));

    // Adopting one: the mainline takes it; the other draft stays to decide.
    let chorus = one.blocks[0].id.clone();
    a.decide(&one.writer, &[&chorus], Decision::Adopted, "", 2000)
        .unwrap();
    assert!(a.mainline().text().contains("[F]b [G]AI 1"));
    let writers: Vec<String> = a.inbox().unwrap().into_iter().map(|e| e.writer).collect();
    assert_eq!(writers, ["pc-a.ai-2"]);

    // Saved with the device's file: still there after opening again.
    a.save().unwrap();
    drop(a);
    let mut a = Project::open(DirStore::new(&f.0), "pc-a").unwrap();
    let writers: Vec<String> = a.inbox().unwrap().into_iter().map(|e| e.writer).collect();
    assert_eq!(writers, ["pc-a.ai-2"]);
    let next = a.mainline_revision();
    let text = a.mainline().text().replace("[C]a", "[C]a!");
    let third = a.write_draft(&next, &text, &info("A")).unwrap();
    assert_eq!(third.writer, "pc-a.ai-3");
}

#[test]
fn a_members_ai_draft_goes_to_the_owners_inbox() {
    let (_f, mut a, mut b) = shared("member");
    let revision = b.mainline_revision();
    let text = b.mainline().text().replace("[C]a", "[C]a [D]by AI");
    let draft = b.write_draft(&revision, &text, &info("A の案")).unwrap();
    assert_eq!(draft.writer, "tab-b.ai-1");
    b.save().unwrap();
    a.pull().unwrap();
    let inbox = a.inbox().unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].writer, "tab-b.ai-1");
    assert_eq!(a.draft_info("tab-b.ai-1").unwrap().title, "A の案");
}

#[test]
fn a_draft_holds_only_what_the_ai_changed() {
    let (_f, mut a, _b) = shared("only");
    // My own edit, not adopted yet: the AI reads the mainline without it.
    let mine = SONG.replace("[C]a", "[C]a mine");
    a.edit(|s| s.import_text(&mine)).unwrap();
    let revision = a.mainline_revision();
    let read = a.mainline().text();
    assert_eq!(read, SONG);
    let draft = a
        .write_draft(&revision, &read.replace("[F]b", "[F]b AI"), &info("B"))
        .unwrap();
    assert_eq!(draft.blocks.len(), 1);
    assert_eq!(
        draft.blocks[0].text.as_deref().map(|t| t.contains("AI")),
        Some(true)
    );
    // My edit is still mine alone.
    assert_eq!(a.view().text(), mine);
}

#[test]
fn a_stale_or_empty_draft_is_refused() {
    let (_f, mut a, _b) = shared("stale");
    let revision = a.mainline_revision();
    let read = a.mainline().text();
    // The mainline moves on after the AI read it.
    let moved = SONG.replace("[C]a", "[C]a moved");
    a.edit(|s| s.import_text(&moved)).unwrap();
    a.adopt_own().unwrap();
    assert_ne!(a.mainline_revision(), revision);
    let late = a.write_draft(&revision, &read.replace("[F]b", "[F]b AI"), &info("B"));
    assert!(matches!(late, Err(Error::StaleRevision)), "{late:?}");

    let now = a.mainline_revision();
    let unchanged = a.mainline().text();
    let same = a.write_draft(&now, &unchanged, &info("B"));
    assert!(matches!(same, Err(Error::NothingChanged)), "{same:?}");
    let untitled = a.write_draft(&now, &moved.replace("[F]b", "[F]b AI"), &info("  "));
    assert!(
        matches!(untitled, Err(Error::InvalidMessage(_))),
        "{untitled:?}"
    );
    assert!(a.inbox().unwrap().is_empty(), "nothing was written");
}
