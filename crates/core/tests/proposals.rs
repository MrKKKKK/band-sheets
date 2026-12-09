//! 「本線に提案」, the inbox and verdicts (#171,
//! docs/proposals-and-parents-design.md §2): `pc-a` founds the song (person
//! `a`, mainline); `tab-b` is a member who proposes.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{
    Base, ChangeKind, Decision, DirStore, Error, Project, SendState, report::SongSummary,
    validate_message,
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
            "band-sheets-proposals-{name}-{}-{nanos}",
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

fn edit(p: &mut P, from: &str, to: &str) {
    let text = p.view().text();
    assert!(text.contains(from), "{from:?} not in {text:?}");
    p.edit(|s| s.import_text(&text.replace(from, to))).unwrap();
}

/// Saves `from` and pulls into `to`.
fn relay(from: &mut P, to: &mut P) {
    from.save().unwrap();
    to.pull().unwrap();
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

/// The id of the block whose text contains `needle` in `b`'s proposals.
fn id_of(b: &mut P, needle: &str) -> String {
    b.my_proposals()
        .unwrap()
        .into_iter()
        .find(|p| p.change.text.as_deref().is_some_and(|t| t.contains(needle)))
        .unwrap()
        .change
        .id
}

#[test]
fn only_sent_blocks_reach_the_inbox() {
    let (_f, mut a, mut b) = shared("sent");
    edit(&mut b, "[C]a", "[C]a by b");
    edit(&mut b, "[F]b", "[F]b by b");
    let verse = id_of(&mut b, "[C]a by b");
    let states: Vec<SendState> = b.my_proposals().unwrap().iter().map(|p| p.state).collect();
    assert_eq!(states, [SendState::Unsent, SendState::Unsent]);

    relay(&mut b, &mut a);
    assert!(a.inbox().unwrap().is_empty(), "nothing sent yet");
    assert_eq!(SongSummary::of(&mut a).proposals, 0);

    assert_eq!(b.send(&[&verse, "no-such-block"], 1000).unwrap(), 1);
    relay(&mut b, &mut a);
    let inbox = a.inbox().unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].writer, "tab-b");
    assert_eq!(inbox[0].changes.len(), 1);
    assert_eq!(inbox[0].changes[0].id, verse);
    assert_eq!(inbox[0].changes[0].kind, ChangeKind::Changed);
    assert_eq!(SongSummary::of(&mut a).proposals, 1);
    // The mark is in b's layer only: the mainline did not change.
    assert_eq!(a.mainline().text(), SONG);

    // Taking the mark off takes it out of the inbox.
    b.unsend(&[&verse]).unwrap();
    relay(&mut b, &mut a);
    assert!(a.inbox().unwrap().is_empty());
}

#[test]
fn editing_a_sent_block_unsends_it_until_sent_again() {
    let (_f, mut a, mut b) = shared("resend");
    edit(&mut b, "[C]a", "[C]a by b");
    let verse = id_of(&mut b, "[C]a by b");
    b.send(&[&verse], 1000).unwrap();
    edit(&mut b, "[C]a by b", "[C]a by b, again");
    assert_eq!(
        b.my_proposals().unwrap()[0].state,
        SendState::ChangedSinceSent
    );
    relay(&mut b, &mut a);
    assert!(a.inbox().unwrap().is_empty(), "the sent value is gone");

    b.send(&[&verse], 2000).unwrap();
    assert_eq!(b.my_proposals().unwrap()[0].state, SendState::Sent);
    relay(&mut b, &mut a);
    let inbox = a.inbox().unwrap();
    assert!(
        inbox[0].changes[0]
            .text
            .as_deref()
            .unwrap()
            .contains("again")
    );
}

#[test]
fn decline_then_resend_then_adopt() {
    let (_f, mut a, mut b) = shared("verdict");
    edit(&mut b, "[C]a", "[C]a by b");
    let verse = id_of(&mut b, "[C]a by b");
    b.send(&[&verse], 1000).unwrap();
    relay(&mut b, &mut a);

    // Members cannot decide.
    assert!(matches!(
        b.decide("tab-b", &[&verse], Decision::Declined, "", 0),
        Err(Error::NotMainline)
    ));
    assert!(matches!(
        a.decide("tab-b", &[&verse], Decision::Declined, &"x".repeat(101), 0),
        Err(Error::InvalidMessage(_))
    ));

    // Declined: the mainline keeps its text, the inbox is empty.
    let n = a
        .decide(
            "tab-b",
            &[&verse],
            Decision::Declined,
            " サビと合わない ",
            3000,
        )
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(a.mainline().text(), SONG);
    assert!(a.inbox().unwrap().is_empty());

    // b sees the verdict, and keeps its own value.
    relay(&mut a, &mut b);
    assert!(b.view().text().contains("[C]a by b"));
    let mine = b.my_proposals().unwrap();
    assert_eq!(mine[0].state, SendState::Sent);
    let verdict = mine[0].verdict.as_ref().unwrap();
    assert_eq!(verdict.decision, Decision::Declined);
    assert_eq!(verdict.message.as_deref(), Some("サビと合わない"));
    assert_eq!((verdict.by.as_str(), verdict.at), ("a", 3000));
    assert_eq!(b.my_results().len(), 1);

    // b edits and sends again: a new value, back in the inbox, no verdict.
    edit(&mut b, "[C]a by b", "[C]a by b v2");
    b.send(&[&verse], 4000).unwrap();
    assert!(b.my_proposals().unwrap()[0].verdict.is_none());
    assert!(b.my_results().is_empty());
    relay(&mut b, &mut a);
    assert_eq!(a.inbox().unwrap().len(), 1);

    // Adopted (no message): the mainline has it, in one change with the verdict.
    let heads = a.mainline_heads();
    assert_eq!(
        a.decide("tab-b", &[&verse], Decision::Adopted, "", 5000)
            .unwrap(),
        1
    );
    assert!(a.mainline().text().contains("[C]a by b v2"));
    assert_eq!(a.mainline_heads().len(), 1);
    assert_ne!(a.mainline_heads(), heads);
    assert!(a.inbox().unwrap().is_empty());

    relay(&mut a, &mut b);
    assert!(
        b.my_proposals().unwrap().is_empty(),
        "nothing differs any more"
    );
    let results = b.my_results();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].decision, Decision::Adopted);
    assert_eq!(results[0].message, None);
}

#[test]
fn a_sent_removal_and_an_added_block() {
    let (_f, mut a, mut b) = shared("remove");
    let text = b.view().text();
    let without_chorus = text.replace("{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n", "");
    let with_bridge =
        format!("{without_chorus}\n{{start_of_bridge: C}}\n[G]c\n{{end_of_bridge}}\n");
    b.edit(|s| s.import_text(&with_bridge)).unwrap();
    let ids: Vec<String> = b
        .my_proposals()
        .unwrap()
        .into_iter()
        .map(|p| p.change.id)
        .collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    assert_eq!(b.send(&ids, 1).unwrap(), ids.len());
    relay(&mut b, &mut a);
    let inbox = a.inbox().unwrap();
    let kinds: Vec<ChangeKind> = inbox[0].changes.iter().map(|c| c.kind).collect();
    assert!(kinds.contains(&ChangeKind::Removed) && kinds.contains(&ChangeKind::Added));
    a.decide("tab-b", &ids, Decision::Adopted, "ok", 2).unwrap();
    assert!(!a.mainline().text().contains("[F]b"));
    assert!(a.mainline().text().contains("[G]c"));
    assert!(a.inbox().unwrap().is_empty());
}

#[test]
fn an_old_app_without_marks_still_lists_every_change() {
    // proposal_changes (what apps before #171 read) ignores the marks.
    let (_f, mut a, mut b) = shared("old");
    edit(&mut b, "[C]a", "[C]a by b");
    edit(&mut b, "[F]b", "[F]b by b");
    let verse = id_of(&mut b, "[C]a by b");
    b.send(&[&verse], 1).unwrap();
    relay(&mut b, &mut a);
    assert_eq!(a.proposal_changes("tab-b").unwrap().len(), 2);
    assert_eq!(a.inbox().unwrap()[0].changes.len(), 1);
    // The marks are not blocks: the song's text has none of them.
    assert!(!b.view().text().contains("sent:"));
}

#[test]
fn only_what_was_sent_is_decided() {
    let (_f, mut a, mut b) = shared("decide-sent");
    edit(&mut b, "[C]a", "[C]a by b");
    edit(&mut b, "[F]b", "[F]b by b");
    let verse = id_of(&mut b, "[C]a by b");
    let chorus = id_of(&mut b, "[F]b by b");
    b.send(&[&verse], 1).unwrap();
    relay(&mut b, &mut a);
    // The chorus was never sent: deciding it does nothing.
    assert_eq!(
        a.decide("tab-b", &[&chorus], Decision::Adopted, "", 2)
            .unwrap(),
        0
    );
    assert_eq!(a.mainline().text(), SONG);

    // b changes the sent verse; a reads it just before deciding.
    edit(&mut b, "[C]a by b", "[C]a by b (draft)");
    relay(&mut b, &mut a);
    assert_eq!(
        a.decide("tab-b", &[&verse], Decision::Adopted, "", 3)
            .unwrap(),
        0
    );
    assert_eq!(
        a.decide("tab-b", &[&verse], Decision::Declined, "", 3)
            .unwrap(),
        0
    );
    assert_eq!(a.mainline().text(), SONG);
    relay(&mut a, &mut b);
    assert!(b.my_results().is_empty());
}

#[test]
fn unsending_after_a_verdict_hides_the_result() {
    let (_f, mut a, mut b) = shared("unsend-result");
    edit(&mut b, "[C]a", "[C]a by b");
    let verse = id_of(&mut b, "[C]a by b");
    b.send(&[&verse], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &[&verse], Decision::Declined, "まだ", 2)
        .unwrap();
    relay(&mut a, &mut b);
    assert_eq!(b.my_results().len(), 1);
    b.unsend(&[&verse]).unwrap();
    assert!(b.my_results().is_empty());
    let mine = b.my_proposals().unwrap();
    assert_eq!(mine[0].state, SendState::Unsent);
    assert!(mine[0].verdict.is_none());
}

#[test]
fn a_pinned_layer_sends_and_reads_its_results() {
    let (_f, mut a, mut b) = shared("pinned");
    let heads = b.mainline_heads();
    b.set_base(Base::Pinned(heads)).unwrap();
    edit(&mut b, "[C]a", "[C]a by b");
    let verse = id_of(&mut b, "[C]a by b");
    assert_eq!(b.send(&[&verse], 1).unwrap(), 1);
    assert_eq!(b.my_proposals().unwrap()[0].state, SendState::Sent);
    relay(&mut b, &mut a);
    assert_eq!(a.inbox().unwrap().len(), 1);
    a.decide("tab-b", &[&verse], Decision::Declined, "", 2)
        .unwrap();
    relay(&mut a, &mut b);
    assert!(matches!(b.base(), Base::Pinned(_)));
    let results = b.my_results();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].decision, Decision::Declined);
    assert_eq!(
        b.my_proposals().unwrap()[0]
            .verdict
            .as_ref()
            .unwrap()
            .decision,
        Decision::Declined
    );
}

#[test]
fn a_message_is_one_line() {
    assert_eq!(validate_message("  ").unwrap(), None);
    assert_eq!(validate_message(" ok ").unwrap().as_deref(), Some("ok"));
    for bad in [
        "a
b",
        "a	b",
        &"x".repeat(101),
    ] {
        assert!(matches!(
            validate_message(bad),
            Err(Error::InvalidMessage(_))
        ));
    }
    assert!(validate_message(&"あ".repeat(100)).is_ok());
}

#[test]
fn reverting_takes_the_mainline_value_back() {
    let (_f, mut a, mut b) = shared("revert");
    // Changed, added and removed blocks.
    let text = b.view().text();
    let changed = text.replace("[C]a", "[C]a by b");
    let removed = changed.replace("{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n", "");
    let added = format!("{removed}\n{{start_of_bridge: C}}\n[G]c\n{{end_of_bridge}}\n");
    b.edit(|s| s.import_text(&added)).unwrap();
    let verse = id_of(&mut b, "[C]a by b");
    b.send(&[&verse], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &[&verse], Decision::Declined, "no", 2)
        .unwrap();
    relay(&mut a, &mut b);

    let ids: Vec<String> = b
        .my_proposals()
        .unwrap()
        .into_iter()
        .map(|p| p.change.id)
        .collect();
    assert!(ids.len() >= 3);
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    assert_eq!(b.revert(&ids).unwrap(), ids.len());
    assert_eq!(b.view().text(), b.mainline().text());
    assert!(b.my_proposals().unwrap().is_empty());
    // The verdict stays as history.
    assert_eq!(b.my_results().len(), 1);
    assert_eq!(b.revert(&ids).unwrap(), 0);
}

#[test]
fn the_report_gives_both_texts_and_the_place() {
    use band_sheets_core::report;
    let (_f, mut a, mut b) = shared("report");
    edit(&mut b, "[F]b", "[F]b by b");
    let chorus = id_of(&mut b, "[F]b by b");
    b.send(&[&chorus], 1).unwrap();
    relay(&mut b, &mut a);
    let inbox = report::inbox(&mut a).unwrap();
    let block = &inbox[0].blocks[0];
    assert_eq!((block.place, block.label.as_deref()), ("chart", Some("B")));
    assert!(block.mainline.as_deref().unwrap().contains("[F]b\n"));
    assert!(block.proposed.as_deref().unwrap().contains("[F]b by b"));
    let json = serde_json::to_value(&inbox).unwrap();
    assert_eq!(json[0]["blocks"][0]["kind"], "changed");

    let mine = report::my_proposals(&mut b).unwrap();
    let json = serde_json::to_value(&mine).unwrap();
    assert_eq!(json[0]["state"], "sent");
    assert_eq!(json[0]["place"], "chart");
    assert!(json[0].get("verdict").is_none());

    // An adopted block is no longer one of my proposals; its result still
    // says where it is.
    a.decide("tab-b", &[&chorus], Decision::Adopted, "", 2)
        .unwrap();
    relay(&mut a, &mut b);
    assert!(report::my_proposals(&mut b).unwrap().is_empty());
    let json = serde_json::to_value(report::my_results(&mut b)).unwrap();
    assert_eq!(json[0]["decision"], "adopted");
    assert_eq!(json[0]["place"], "chart");
    assert_eq!(json[0]["label"], "B");
}

#[test]
fn a_sketch_becomes_a_song_on_every_device() {
    let (_f, mut a, mut b) = shared("sketch");
    assert!(!a.is_sketch());
    a.mark_sketch(1000).unwrap();
    a.mark_sketch(2000).unwrap(); // once is enough
    assert!(a.is_sketch());
    // A member can neither mark nor promote it.
    relay(&mut a, &mut b);
    assert!(b.is_sketch());
    assert!(b.promote_sketch().is_err());
    let json = serde_json::to_value(band_sheets_core::report::Status::of(&mut b)).unwrap();
    assert_eq!(json["isSketch"], true);

    assert!(a.promote_sketch().unwrap());
    assert!(!a.promote_sketch().unwrap());
    assert!(!a.is_sketch());
    relay(&mut a, &mut b);
    assert!(!b.is_sketch());
    // The text is untouched.
    assert_eq!(a.mainline().text(), b.mainline().text());
}
