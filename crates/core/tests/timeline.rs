//! Tracks, audio clips and mix lines as blocks (D6-1, #242, D7-1;
//! docs/timeline-design.md §2, §5): each `{x_track:}` / `{x_clip:}` /
//! `{x_mix:}` line is its own block, so they merge, conflict, get proposed
//! and adopted like any other block.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use band_sheets_core::{ChangeKind, Decision, DirStore, Project, SongDoc};

const SONG: &str = "{title: 録音}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n\
    {x_track: t1 | 歌 | audio}\n";

type P = Project<DirStore>;

struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "band-sheets-timeline-{name}-{}-{nanos}",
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

fn clip(id: &str, bar: &str) -> String {
    format!(
        "{{x_clip: {id} | t1 | {}.wav | at: A#1 1.1 | bar: {bar}}}\n",
        "ab".repeat(32)
    )
}

fn set_text(p: &mut P, text: &str) {
    p.edit(|s| s.import_text(text)).unwrap();
}

fn adopt_all(p: &mut P, writer: &str) {
    let ids: Vec<String> = p
        .proposal_changes(writer)
        .unwrap()
        .into_iter()
        .map(|c| c.id)
        .collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    p.adopt(writer, &ids).unwrap();
}

/// `pc-a` founds the song; `tab-b` opens it, as a second mainline device
/// when `both_mainline`, else as a member.
fn shared(name: &str, both_mainline: bool) -> (Folder, P, P) {
    let f = Folder::new(name);
    let mut a = Project::create(DirStore::new(&f.0), "pc-a", "a", "song-1").unwrap();
    set_text(&mut a, SONG);
    adopt_all(&mut a, "pc-a");
    if both_mainline {
        a.register("tab-b.main", "b").unwrap();
    }
    a.save().unwrap();
    let b = Project::open(DirStore::new(&f.0), "tab-b").unwrap();
    assert_eq!(b.is_mainline(), both_mainline);
    (f, a, b)
}

fn exchange(a: &mut P, b: &mut P) {
    a.save().unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    b.pull().unwrap();
}

#[test]
fn clips_added_at_once_on_two_devices_both_stay() {
    let (_f, mut a, mut b) = shared("two-adds", true);
    set_text(&mut a, &format!("{SONG}{}", clip("c1", "1.1")));
    adopt_all(&mut a, "pc-a");
    set_text(&mut b, &format!("{SONG}{}", clip("c2", "1.1")));
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);

    for p in [&a, &b] {
        let text = p.mainline().text();
        assert!(text.contains(&clip("c1", "1.1")), "{text}");
        assert!(text.contains(&clip("c2", "1.1")), "{text}");
        assert!(p.mainline().conflicts().is_empty());
    }
    assert_eq!(a.mainline().text(), b.mainline().text());
}

#[test]
fn one_clip_moved_on_two_devices_gives_alternatives() {
    let (_f, mut a, mut b) = shared("two-moves", true);
    set_text(&mut a, &format!("{SONG}{}", clip("c1", "1.1")));
    adopt_all(&mut a, "pc-a");
    exchange(&mut a, &mut b);
    assert!(b.view().text().contains(&clip("c1", "1.1")));

    let text = a.view().text();
    set_text(&mut a, &text.replace("bar: 1.1", "bar: 2.1"));
    adopt_all(&mut a, "pc-a");
    let text = b.view().text();
    set_text(&mut b, &text.replace("bar: 1.1", "bar: 3.1"));
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);

    let conflicts = a.mainline().conflicts();
    assert_eq!(conflicts.len(), 1, "{conflicts:?}");
    assert!(conflicts[0].id.starts_with("clip \"c1\""));
    let mut candidates = conflicts[0].candidates.clone();
    candidates.sort();
    assert_eq!(candidates, [clip("c1", "2.1"), clip("c1", "3.1")]);
}

#[test]
fn a_members_clip_reaches_the_inbox_and_is_adopted() {
    let (_f, mut a, mut b) = shared("member", false);
    set_text(&mut b, &format!("{SONG}{}", clip("c1", "5.1")));
    let changes = b.proposal_changes("tab-b").unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].kind, ChangeKind::Added);
    let id = changes[0].id.clone();
    assert!(id.starts_with("clip \"c1\""), "{id}");
    assert_eq!(b.send(&[&id], 1000).unwrap(), 1);
    b.save().unwrap();
    a.pull().unwrap();

    let inbox = a.inbox().unwrap();
    assert_eq!(inbox.len(), 1);
    assert_eq!(inbox[0].changes[0].id, id);
    a.decide("tab-b", &[&id], Decision::Adopted, "", 2000)
        .unwrap();
    assert!(a.mainline().text().contains(&clip("c1", "5.1")));
    a.save().unwrap();
    b.pull().unwrap();
    assert!(b.proposal_changes("tab-b").unwrap().is_empty());
}

#[test]
fn a_new_clip_never_takes_a_removed_clips_id() {
    let mut song = SongDoc::new("song-1").unwrap();
    song.import_text(&format!("{SONG}{}", clip("c1", "1.1")))
        .unwrap();
    let before = song.block_ids();
    let c1 = before.last().unwrap().clone();
    assert!(c1.starts_with("clip \"c1\""), "{c1}");

    // Same place, same (empty) body: a section would count as renamed.
    song.import_text(&format!("{SONG}{}", clip("c2", "1.1")))
        .unwrap();
    let after = song.block_ids();
    let c2 = after.last().unwrap();
    assert!(c2.starts_with("clip \"c2\""), "{c2}");
    assert!(!after.contains(&c1));
    assert_eq!(after[..after.len() - 1], before[..before.len() - 1]);
}

#[test]
fn a_new_track_never_takes_a_removed_tracks_id() {
    let mut song = SongDoc::new("song-1").unwrap();
    song.import_text(SONG).unwrap();
    let t1 = song.block_ids().last().unwrap().clone();
    assert!(t1.starts_with("track \"t1\""), "{t1}");
    song.import_text(&SONG.replace("{x_track: t1 | 歌 | audio}", "{x_track: t2 | 歌 | audio}"))
        .unwrap();
    let t2 = song.block_ids().last().unwrap().clone();
    assert!(t2.starts_with("track \"t2\""), "{t2}");
}

#[test]
fn a_repeated_clip_id_gives_two_blocks() {
    let mut song = SongDoc::new("song-1").unwrap();
    let text = format!("{SONG}{}{}", clip("c1", "1.1"), clip("c1", "2.1"));
    song.import_text(&text).unwrap();
    let ids = song.block_ids();
    assert_eq!(
        ids[ids.len() - 2..],
        ["clip \"c1\"#0".to_string(), "clip \"c1\"#1".to_string()]
    );
    assert_eq!(song.text(), text);
}

/// What is heard of a take from `bar`, `len` bars long (D17).
fn part(id: &str, bar: u32, len: u32) -> String {
    format!(
        "{{x_clip: {id} | t1 | {}.wav | bar: {bar}.1 | in: {} | len: {}}}\n",
        "ab".repeat(32),
        (bar - 1) * 96_000,
        len * 96_000
    )
}

#[test]
fn choices_of_takes_at_once_meet_on_their_lines() {
    // D17, docs/punch-comping-design.md §6: the ids of what is cut from a
    // take say where it begins, so they are the same on every device.
    let comp = |parts: &[String]| format!("{SONG}{}{}", clip("one", "1.1"), parts.concat());
    let whole = comp(&[part("two", 1, 16)]);
    let start = |name: &str, text: &str| {
        let (f, mut a, mut b) = shared(name, true);
        set_text(&mut a, text);
        adopt_all(&mut a, "pc-a");
        exchange(&mut a, &mut b);
        (f, a, b)
    };
    let both = |a: &mut P, b: &mut P, first: &str, second: &str| {
        set_text(a, first);
        adopt_all(a, "pc-a");
        set_text(b, second);
        adopt_all(b, "tab-b");
        exchange(a, b);
        assert_eq!(a.mainline().text(), b.mainline().text());
    };

    // The same range at once: as if one had chosen it.
    let (_f, mut a, mut b) = start("comp-same", &whole);
    let chosen = comp(&[
        part("two-p0", 1, 4),
        part("one-p15360", 5, 2),
        part("two-p23040", 7, 10),
    ]);
    both(&mut a, &mut b, &chosen, &chosen);
    assert!(a.mainline().conflicts().is_empty());
    assert_eq!(a.mainline().text().matches("{x_clip:").count(), 4);

    // One part changed by both: 案A / 案B on its line only.
    both(
        &mut a,
        &mut b,
        &chosen.replace(&part("two-p0", 1, 4), &part("two-p0", 1, 3)),
        &chosen.replace(&part("two-p0", 1, 4), &part("two-p0", 1, 2)),
    );
    let conflicts = a.mainline().conflicts();
    assert_eq!(conflicts.len(), 1, "{conflicts:?}");
    assert!(conflicts[0].id.starts_with("clip \"two-p0\""));

    // Ranges in parts of their own: both stay.
    let (_f, mut a, mut b) = start("comp-apart", &chosen);
    let first = comp(&[
        part("two-p0", 1, 2),
        part("one-p7680", 3, 4),
        part("two-p23040", 7, 10),
    ]);
    let second = comp(&[
        part("two-p0", 1, 4),
        part("one-p15360", 5, 2),
        part("two-p23040", 7, 4),
        part("one-p38400", 11, 6),
    ]);
    both(&mut a, &mut b, &first, &second);
    let text = a.mainline().text();
    assert!(a.mainline().conflicts().is_empty());
    for line in [part("one-p7680", 3, 4), part("one-p38400", 11, 6)] {
        assert!(text.contains(&line), "{text}");
    }
}

fn mix(channel: &str, gain: &str) -> String {
    format!("{{x_mix: {channel} | gain: {gain}}}\n")
}

#[test]
fn mix_lines_of_two_channels_merge_and_one_channel_gives_alternatives() {
    // D7-1: each `{x_mix:}` line is its own block, its channel the id.
    let (_f, mut a, mut b) = shared("mix", true);
    let base = format!("{SONG}{}{}", mix("track:t1", "0"), mix("master", "0"));
    set_text(&mut a, &base);
    adopt_all(&mut a, "pc-a");
    exchange(&mut a, &mut b);

    // Different channels at once: both stay.
    set_text(
        &mut a,
        &base.replace("track:t1 | gain: 0", "track:t1 | gain: -3"),
    );
    adopt_all(&mut a, "pc-a");
    set_text(
        &mut b,
        &base.replace("master | gain: 0", "master | gain: -1"),
    );
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);
    let text = a.mainline().text();
    assert!(text.contains(&mix("track:t1", "-3")), "{text}");
    assert!(text.contains(&mix("master", "-1")), "{text}");
    assert!(a.mainline().conflicts().is_empty());

    // The same channel at once: 案A / 案B, placed at that channel.
    let text = a.view().text();
    set_text(
        &mut a,
        &text.replace("track:t1 | gain: -3", "track:t1 | gain: -6"),
    );
    adopt_all(&mut a, "pc-a");
    let text = b.view().text();
    set_text(
        &mut b,
        &text.replace("track:t1 | gain: -3", "track:t1 | gain: -9"),
    );
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);
    let conflicts = a.mainline().conflicts();
    assert_eq!(conflicts.len(), 1, "{conflicts:?}");
    assert!(
        conflicts[0].id.starts_with("mix \"track:t1\""),
        "{}",
        conflicts[0].id
    );
}

#[test]
fn a_new_mix_line_never_takes_a_removed_ones_id() {
    let mut song = SongDoc::new("song-1").unwrap();
    song.import_text(&format!("{SONG}{}", mix("track:t1", "0")))
        .unwrap();
    let t1 = song.block_ids().last().unwrap().clone();
    assert!(t1.starts_with("mix \"track:t1\""), "{t1}");
    song.import_text(&format!("{SONG}{}", mix("part:ドラム", "0")))
        .unwrap();
    let after = song.block_ids();
    assert!(after.last().unwrap().starts_with("mix \"part:ドラム\""));
    assert!(!after.contains(&t1));
}

fn insert(id: &str, channel: &str, rest: &str) -> String {
    format!("{{x_insert: {id} | {channel} | vst3:0123456789ABCDEF0123456789ABCDEF | Comp{rest}}}\n")
}

#[test]
fn insert_lines_merge_by_id_and_one_insert_gives_alternatives() {
    // D7-3: each `{x_insert:}` line is its own block, its id the block's.
    let (_f, mut a, mut b) = shared("insert", true);
    let base = format!(
        "{SONG}{}{}",
        insert("i1", "track:t1", ""),
        insert("i2", "track:t1", "")
    );
    set_text(&mut a, &base);
    adopt_all(&mut a, "pc-a");
    exchange(&mut a, &mut b);

    // A bypasses i1 while B adds i3 to the master: both stay.
    set_text(
        &mut a,
        &base.replace(
            &insert("i1", "track:t1", ""),
            &insert("i1", "track:t1", " | bypass: 1"),
        ),
    );
    adopt_all(&mut a, "pc-a");
    set_text(&mut b, &format!("{base}{}", insert("i3", "master", "")));
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);
    let text = a.mainline().text();
    assert!(
        text.contains(&insert("i1", "track:t1", " | bypass: 1")),
        "{text}"
    );
    assert!(text.contains(&insert("i3", "master", "")), "{text}");
    assert!(a.mainline().conflicts().is_empty());

    // The same insert at once: 案A / 案B on that insert.
    let text = a.view().text();
    set_text(
        &mut a,
        &text.replace("Comp | bypass: 1", "Comp | bypass: 0"),
    );
    adopt_all(&mut a, "pc-a");
    let text = b.view().text();
    set_text(
        &mut b,
        &text.replace("Comp | bypass: 1", "Comp | bypass: 1 | x: 2"),
    );
    adopt_all(&mut b, "tab-b");
    exchange(&mut a, &mut b);
    let conflicts = a.mainline().conflicts();
    assert_eq!(conflicts.len(), 1, "{conflicts:?}");
    assert!(
        conflicts[0].id.starts_with("insert \"i1\""),
        "{}",
        conflicts[0].id
    );
}

#[test]
fn a_new_insert_never_takes_a_removed_ones_id() {
    let mut song = SongDoc::new("song-1").unwrap();
    song.import_text(&format!("{SONG}{}", insert("i1", "master", "")))
        .unwrap();
    let i1 = song.block_ids().last().unwrap().clone();
    assert!(i1.starts_with("insert \"i1\""), "{i1}");
    song.import_text(&format!("{SONG}{}", insert("i2", "master", "")))
        .unwrap();
    let after = song.block_ids();
    assert!(after.last().unwrap().starts_with("insert \"i2\""));
    assert!(!after.contains(&i1));
}
