//! Block groups and their order (#269, docs/block-groups-design.md):
//! `pc-a` founds the song (person `a`, mainline); `tab-b` is a member who
//! proposes. A group's order is one item, `order:<group>`.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{ChangeKind, Decision, DirStore, DocKind, Project, SendState, report};

const A: &str = "{start_of_verse: A}\n[C]a\n{end_of_verse}\n";
const B: &str = "{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n";
const C: &str = "{start_of_bridge: C}\n[G]c\n{end_of_bridge}\n";
const TRACKS: &str = "{x_track: a1 | Vo | audio}\n{x_track: a2 | Gt | audio}\n";
const INSERTS: &str = "{x_insert: f1 | master | clap:eq | EQ}\n\
    {x_insert: f2 | master | clap:comp | Comp}\n\
    {x_insert: f3 | track:a1 | clap:verb | Verb}\n";

type P = Project<DirStore>;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "band-sheets-orders-{name}-{}-{nanos}",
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

fn song(parts: &[&str]) -> String {
    format!("{{title: 並び}}\n{}", parts.concat())
}

fn set_text(p: &mut P, text: &str) {
    p.edit(|s| s.import_text(text)).unwrap();
}

/// Saves `from` and pulls into `to`.
fn relay(from: &mut P, to: &mut P) {
    from.save().unwrap();
    to.pull().unwrap();
}

fn shared_with(name: &str, text: &str) -> (Folder, P, P) {
    let f = Folder::new(name);
    let mut a = Project::create(DirStore::new(&f.0), "pc-a", "a", "song-1").unwrap();
    set_text(&mut a, text);
    a.adopt_own().unwrap();
    a.save().unwrap();
    let b = Project::open(DirStore::new(&f.0), "tab-b").unwrap();
    (f, a, b)
}

fn shared(name: &str) -> (Folder, P, P) {
    shared_with(name, &song(&[A, B, C]))
}

/// My layer's changes as `(id, kind)`.
fn mine(p: &mut P) -> Vec<(String, ChangeKind)> {
    p.my_proposals()
        .unwrap()
        .into_iter()
        .map(|m| (m.change.id, m.change.kind))
        .collect()
}

#[test]
fn a_reorder_on_a_mainline_device_reaches_the_mainline() {
    let (_f, mut a, mut b) = shared("mainline");
    set_text(&mut a, &song(&[B, A, C]));
    assert_eq!(
        mine(&mut a),
        [("order:form".to_string(), ChangeKind::Reordered)]
    );
    assert_eq!(a.adopt_own().unwrap(), 1);
    assert_eq!(a.mainline().text(), song(&[B, A, C]));
    assert!(mine(&mut a).is_empty());

    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[B, A, C]));
    assert!(mine(&mut b).is_empty());
}

#[test]
fn a_member_proposes_a_new_form() {
    let (_f, mut a, mut b) = shared("member");
    set_text(&mut b, &song(&[C, A, B]));
    let ids = mine(&mut b);
    assert_eq!(ids, [("order:form".to_string(), ChangeKind::Reordered)]);
    assert_eq!(b.send(&["order:form"], 1000).unwrap(), 1);
    assert_eq!(b.my_proposals().unwrap()[0].state, SendState::Sent);

    relay(&mut b, &mut a);
    let inbox = report::inbox(&mut a).unwrap();
    assert_eq!(inbox.len(), 1);
    let item = &inbox[0].blocks[0];
    assert_eq!(item.kind, ChangeKind::Reordered);
    assert_eq!(item.place, "order");
    assert_eq!(item.label.as_deref(), Some("form"));
    assert_eq!(item.mainline_order.as_deref().unwrap(), ["A", "B", "C"]);
    assert_eq!(item.proposed_order.as_deref().unwrap(), ["C", "A", "B"]);
    assert_eq!(item.proposed.as_deref(), Some("C\nA\nB"));

    let n = a
        .decide("tab-b", &["order:form"], Decision::Adopted, "", 2000)
        .unwrap();
    assert_eq!(n, 1);
    assert_eq!(a.mainline().text(), song(&[C, A, B]));
    assert!(a.inbox().unwrap().is_empty());

    relay(&mut a, &mut b);
    assert!(mine(&mut b).is_empty(), "the order is the mainline's now");
    let results = report::my_results(&mut b);
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].verdict.decision, Decision::Adopted);
    assert_eq!(results[0].place, "order");
    assert_eq!(results[0].label.as_deref(), Some("form"));
}

#[test]
fn a_declined_order_stays_in_the_member_layer() {
    let (_f, mut a, mut b) = shared("declined");
    set_text(&mut b, &song(&[B, A, C]));
    b.send(&["order:form"], 1000).unwrap();
    relay(&mut b, &mut a);
    a.decide(
        "tab-b",
        &["order:form"],
        Decision::Declined,
        "元の順で",
        2000,
    )
    .unwrap();
    assert_eq!(a.mainline().text(), song(&[A, B, C]));

    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[B, A, C]));
    let p = &b.my_proposals().unwrap()[0];
    assert_eq!(p.verdict.as_ref().unwrap().decision, Decision::Declined);
}

#[test]
fn an_adopted_order_gives_way_to_a_later_mainline_order() {
    let (_f, mut a, mut b) = shared("later");
    set_text(&mut b, &song(&[B, A, C]));
    b.send(&["order:form"], 1000).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:form"], Decision::Adopted, "", 2000)
        .unwrap();
    // The mainline moves on before b reads the adoption.
    set_text(&mut a, &song(&[C, B, A]));
    a.adopt_own().unwrap();
    assert_eq!(a.mainline().text(), song(&[C, B, A]));

    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[C, B, A]));
    assert!(mine(&mut b).is_empty());
}

#[test]
fn an_order_made_after_seeing_the_mainline_is_a_new_proposal() {
    let (_f, mut a, mut b) = shared("again");
    set_text(&mut b, &song(&[B, A, C]));
    b.send(&["order:form"], 1000).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:form"], Decision::Adopted, "", 2000)
        .unwrap();
    set_text(&mut a, &song(&[A, B, C]));
    a.adopt_own().unwrap();
    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[A, B, C]));

    // b, having seen it, wants B first again: an order the mainline once
    // had, but made after the mainline's, so it is not taken back.
    set_text(&mut b, &song(&[B, A, C]));
    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[B, A, C]));
    assert_eq!(
        mine(&mut b),
        [("order:form".to_string(), ChangeKind::Reordered)]
    );
}

#[test]
fn reverting_an_order_leaves_the_other_changes() {
    let text = song(&[A, B, TRACKS]);
    let (_f, _a, mut b) = shared_with("revert", &text);
    let swapped = song(&[B, A.replace("[C]a", "[C]a!").as_str(), TRACKS]);
    let tracks = "{x_track: a2 | Gt | audio}\n{x_track: a1 | Vo | audio}\n";
    set_text(&mut b, &swapped.replace(TRACKS, tracks));
    let kinds = mine(&mut b);
    assert_eq!(kinds.len(), 3, "{kinds:?}");
    assert_eq!(b.revert(&["order:form"]).unwrap(), 1);
    assert_eq!(
        b.view().text(),
        song(&[A.replace("[C]a", "[C]a!").as_str(), B, tracks])
    );
    assert_eq!(b.revert(&["order:tracks"]).unwrap(), 1);
    assert_eq!(
        b.view().text(),
        song(&[A.replace("[C]a", "[C]a!").as_str(), B, TRACKS])
    );
}

#[test]
fn an_order_and_an_added_block_are_adopted_together() {
    let (_f, mut a, mut b) = shared("added");
    let d = "{start_of_verse: D}\n[Am]d\n{end_of_verse}\n";
    set_text(&mut a, &song(&[C, d, A, B]));
    a.adopt_own().unwrap();
    assert_eq!(a.mainline().text(), song(&[C, d, A, B]));
    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[C, d, A, B]));
}

#[test]
fn a_last_block_without_a_line_break_keeps_its_lines_when_moved() {
    let last = "{start_of_bridge: C}\n[G]c\n{end_of_bridge}";
    let (_f, mut a, mut b) = shared_with("newline", &song(&[A, B, last]));
    // In b's text the bridge comes first, so it now ends with a line break
    // (a change of its own) and the chorus is last without one.
    let moved = song(&[C, A, "{start_of_chorus: B}\n[F]b\n{end_of_chorus}"]);
    set_text(&mut b, &moved);
    b.send(&["order:form"], 1000).unwrap();
    relay(&mut b, &mut a);
    // Only the order is adopted: the bridge, no longer last, gets its line
    // break; the chorus keeps the mainline's text.
    a.decide("tab-b", &["order:form"], Decision::Adopted, "", 2000)
        .unwrap();
    assert_eq!(a.mainline().text(), song(&[C, A, B]));
}

#[test]
fn each_channel_has_its_own_insert_order() {
    let (_f, mut a, mut b) = shared_with("inserts", &song(&[A, TRACKS, INSERTS]));
    let swapped = INSERTS
        .replace("{x_insert: f1 | master | clap:eq | EQ}\n", "")
        .replace(
            "{x_insert: f2 | master | clap:comp | Comp}\n",
            "{x_insert: f2 | master | clap:comp | Comp}\n{x_insert: f1 | master | clap:eq | EQ}\n",
        );
    set_text(&mut b, &song(&[A, TRACKS, &swapped]));
    assert_eq!(
        mine(&mut b),
        [("order:inserts:master".to_string(), ChangeKind::Reordered)]
    );
    b.send(&["order:inserts:master"], 1000).unwrap();
    relay(&mut b, &mut a);
    let inbox = report::inbox(&mut a).unwrap();
    let item = &inbox[0].blocks[0];
    assert_eq!(item.label.as_deref(), Some("inserts"));
    assert_eq!(item.part.as_deref(), Some("master"));
    assert_eq!(item.proposed_order.as_deref().unwrap(), ["f2", "f1"]);
    a.decide("tab-b", &["order:inserts:master"], Decision::Adopted, "", 2)
        .unwrap();
    assert_eq!(a.mainline().text(), song(&[A, TRACKS, &swapped]));
}

#[test]
fn a_part_moves_with_its_sections() {
    let lead =
        "{start_of_part: Lead}\n\\section \"A\"\n:4 C4\n\\section \"B\"\n:4 D4\n{end_of_part}\n";
    let bass = "{start_of_part: Bass}\n\\section \"A\"\n:4 C2\n{end_of_part}\n";
    let (_f, mut a, mut b) = shared_with("parts", &song(&[A, B, lead, bass]));
    set_text(&mut b, &song(&[A, B, bass, lead]));
    assert_eq!(
        mine(&mut b),
        [("order:parts".to_string(), ChangeKind::Reordered)]
    );
    b.send(&["order:parts"], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:parts"], Decision::Adopted, "", 2)
        .unwrap();
    assert_eq!(a.mainline().text(), song(&[A, B, bass, lead]));
}

#[test]
fn a_setlist_order_is_proposed_and_adopted() {
    let f = Folder::new("setlist");
    let set = "{title: ライブ}\n{kind: setlist}\n{song: s1 | 一曲目}\n{song: s2 | 二曲目}\n{song: s3 | 三曲目}\n";
    let mut a =
        Project::create_kind(DirStore::new(&f.0), "pc-a", "a", "set-1", DocKind::Parent).unwrap();
    set_text(&mut a, set);
    a.adopt_own().unwrap();
    a.save().unwrap();
    let mut b = Project::open(DirStore::new(&f.0), "tab-b").unwrap();
    let moved = "{title: ライブ}\n{kind: setlist}\n{song: s3 | 三曲目}\n{song: s1 | 一曲目}\n{song: s2 | 二曲目}\n";
    set_text(&mut b, moved);
    assert_eq!(
        mine(&mut b),
        [("order:songs".to_string(), ChangeKind::Reordered)]
    );
    b.send(&["order:songs"], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:songs"], Decision::Adopted, "", 2)
        .unwrap();
    assert_eq!(a.mainline().text(), moved);
}

const D: &str = "{start_of_verse: D}\n[Am]d\n{end_of_verse}\n";

#[test]
fn an_adopted_order_follows_a_mainline_order_that_merges_with_it() {
    let (_f, mut a, mut b) = shared_with("merged", &song(&[A, B, C, D]));
    set_text(&mut b, &song(&[B, A, C, D]));
    b.send(&["order:form"], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:form"], Decision::Adopted, "", 2)
        .unwrap();
    set_text(&mut a, &song(&[A, D, C, B]));
    a.adopt_own().unwrap();
    assert_eq!(a.mainline().text(), song(&[A, D, C, B]));

    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[A, D, C, B]));
    assert!(mine(&mut b).is_empty());
}

#[test]
fn another_order_change_after_the_adoption_does_not_hide_it() {
    let (_f, mut a, mut b) = shared_with("other", &song(&[A, B, C, TRACKS]));
    set_text(&mut b, &song(&[B, A, C, TRACKS]));
    b.send(&["order:form"], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:form"], Decision::Adopted, "", 2)
        .unwrap();
    relay(&mut a, &mut b);
    // b then changes the order of another group (not sent).
    let tracks = "{x_track: a2 | Gt | audio}\n{x_track: a1 | Vo | audio}\n";
    set_text(&mut b, &song(&[B, A, C, tracks]));
    set_text(&mut a, &song(&[C, B, A, TRACKS]));
    a.adopt_own().unwrap();

    relay(&mut a, &mut b);
    assert_eq!(b.view().text(), song(&[C, B, A, tracks]));
    assert_eq!(
        mine(&mut b),
        [("order:tracks".to_string(), ChangeKind::Reordered)]
    );
}

#[test]
fn a_block_taken_out_and_back_does_not_take_my_order() {
    let (_f, mut a, mut b) = shared("out-and-back");
    set_text(&mut b, &song(&[B, A, C]));
    // Meanwhile the mainline takes B out and puts it back at the end.
    set_text(&mut a, &song(&[A, C]));
    a.adopt_own().unwrap();
    set_text(&mut a, &song(&[A, C, B]));
    a.adopt_own().unwrap();

    relay(&mut a, &mut b);
    assert_eq!(
        mine(&mut b),
        [("order:form".to_string(), ChangeKind::Reordered)],
        "{}",
        b.view().text()
    );
}

#[test]
fn a_renamed_part_moves_with_its_sections() {
    let lead = "{start_of_part: Lead}\n\\section \"A\"\n:4 C4\n{end_of_part}\n";
    let vo = "{start_of_part: Vo}\n\\section \"A\"\n:4 C4\n{end_of_part}\n";
    let bass = "{start_of_part: Bass}\n\\section \"A\"\n:4 C2\n{end_of_part}\n";
    let (_f, mut a, mut b) = shared_with("renamed", &song(&[A, lead, bass]));
    set_text(&mut a, &song(&[A, vo, bass]));
    a.adopt_own().unwrap();
    relay(&mut a, &mut b);
    set_text(&mut b, &song(&[A, bass, vo]));
    b.send(&["order:parts"], 1).unwrap();
    relay(&mut b, &mut a);
    a.decide("tab-b", &["order:parts"], Decision::Adopted, "", 2)
        .unwrap();
    assert_eq!(a.mainline().text(), song(&[A, bass, vo]));
}

#[test]
fn a_part_sections_order_names_its_sections() {
    let lead =
        "{start_of_part: Lead}\n\\section \"A\"\n:4 C4\n\\section \"B\"\n:4 D4\n{end_of_part}\n";
    let moved =
        "{start_of_part: Lead}\n\\section \"B\"\n:4 D4\n\\section \"A\"\n:4 C4\n{end_of_part}\n";
    let (_f, mut a, mut b) = shared_with("sections", &song(&[A, B, lead]));
    set_text(&mut b, &song(&[A, B, moved]));
    let ids = mine(&mut b);
    assert_eq!(ids.len(), 1, "{ids:?}");
    assert!(ids[0].0.starts_with("order:part:"));
    b.send(&[ids[0].0.as_str()], 1).unwrap();
    relay(&mut b, &mut a);
    let inbox = report::inbox(&mut a).unwrap();
    let item = &inbox[0].blocks[0];
    assert_eq!(item.label.as_deref(), Some("part"));
    assert_eq!(item.part.as_deref(), Some("Lead"));
    assert_eq!(item.mainline_order.as_deref().unwrap(), ["A", "B"]);
    assert_eq!(item.proposed_order.as_deref().unwrap(), ["B", "A"]);
}
