//! Block groups and their order (#269, docs/block-groups-design.md).
//!
//! The file and the document keep ONE order of blocks, but only some
//! blocks' order means anything, and only among blocks of the same group:
//!
//! | group              | blocks                                  | its order        |
//! | ------------------ | --------------------------------------- | ---------------- |
//! | `form`             | chart sections                          | the song's form  |
//! | `parts`            | parts (a preamble with its sections and end) | the score's parts |
//! | `part:<preamble id>` | the sections of one part              | (almost) none    |
//! | `tracks`           | `{x_track:}`                            | the views' rows  |
//! | `inserts:<channel>`| one channel's `{x_insert:}`             | the effect chain |
//! | `songs`            | a `.bandset`'s `{song:}`                | the set's order  |
//!
//! Every other block (meta, clips, mix lines, trivia, set lines) has no
//! order. A layer whose order of a group's common blocks differs from the
//! mainline's has ONE order item for that group (id `order:<group>`), which
//! is sent, adopted, declined and reverted like a block. Adopting it swaps
//! the contents of the group's seats ([`reseat`]): every other block stays
//! where it is.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::syntax::{is_mix_channel, js_trim, parse_directive};

/// The prefix of an order item's id.
pub(crate) const ORDER: &str = "order:";

/// `(id, kind key, text)`, as [`crate::SongDoc`]'s entries.
pub(crate) type Entry = (String, String, String);

/// One unit of a group: its head block and every block that moves with
/// it (a part's sections and end; a single block otherwise).
struct Unit {
    head: String,
    members: Vec<String>,
    /// False for a part without its end line: what comes after it in the
    /// text would be read as part of it.
    closed: bool,
}

/// The group's id inside an order item's id.
pub(crate) fn item_id(group: &str) -> String {
    format!("{ORDER}{group}")
}

/// The group an order item's id names.
pub(crate) fn group_of_item(id: &str) -> Option<&str> {
    id.strip_prefix(ORDER)
}

fn category(key: &str) -> &str {
    key.split(' ').next().unwrap_or(key)
}

/// The channel of an `{x_insert: <id> | <channel> | …}` line, if it is one.
fn insert_channel(text: &str) -> Option<String> {
    let line = text.split('\n').next()?.trim_end_matches('\r');
    let value = parse_directive(line)?.value?;
    let channel = js_trim(value.split('|').nth(1)?);
    is_mix_channel(channel).then(|| channel.to_string())
}

/// Every group's units, in the entries' order.
fn groups(entries: &[Entry]) -> BTreeMap<String, Vec<Unit>> {
    let mut out: BTreeMap<String, Vec<Unit>> = BTreeMap::new();
    let single = |out: &mut BTreeMap<String, Vec<Unit>>, group: String, id: &str| {
        out.entry(group).or_default().push(Unit {
            head: id.to_string(),
            members: vec![id.to_string()],
            closed: true,
        });
    };
    let mut i = 0;
    while i < entries.len() {
        let (id, key, text) = &entries[i];
        i += 1;
        match category(key) {
            "chart" => single(&mut out, "form".into(), id),
            "track" => single(&mut out, "tracks".into(), id),
            "setsong" => single(&mut out, "songs".into(), id),
            "insert" => {
                if let Some(channel) = insert_channel(text) {
                    single(&mut out, format!("inserts:{channel}"), id);
                }
            }
            "part" => {
                // Its sections and end follow it. By category, not by the
                // part's name: a renamed part's sections keep their old
                // kind key in a document until their text changes.
                let mut members = vec![id.clone()];
                let mut closed = false;
                let inner = format!("part:{id}");
                while let Some((next, next_key, _)) = entries.get(i) {
                    match category(next_key) {
                        "section" => {
                            members.push(next.clone());
                            single(&mut out, inner.clone(), next);
                            i += 1;
                        }
                        "end" => {
                            members.push(next.clone());
                            closed = true;
                            i += 1;
                            break;
                        }
                        _ => break,
                    }
                }
                out.entry("parts".into()).or_default().push(Unit {
                    head: id.clone(),
                    members,
                    closed,
                });
            }
            _ => {}
        }
    }
    out
}

/// The heads of every group, in order.
pub(crate) fn sequences(entries: &[Entry]) -> BTreeMap<String, Vec<String>> {
    groups(entries)
        .into_iter()
        .map(|(g, units)| (g, units.into_iter().map(|u| u.head).collect()))
        .collect()
}

/// `seq` with only the ids in `keep`.
fn only(seq: &[String], keep: &HashSet<&str>) -> Vec<String> {
    seq.iter()
        .filter(|id| keep.contains(id.as_str()))
        .cloned()
        .collect()
}

/// `a` and `b` restricted to the ids both have.
pub(crate) fn common(a: &[String], b: &[String]) -> (Vec<String>, Vec<String>) {
    let in_a: HashSet<&str> = a.iter().map(String::as_str).collect();
    let in_b: HashSet<&str> = b.iter().map(String::as_str).collect();
    (only(a, &in_b), only(b, &in_a))
}

/// The groups whose order differs: `(group, proposed, mainline)`, each the
/// common blocks' heads in that document's order.
pub(crate) fn differences(
    proposal: &[Entry],
    mainline: &[Entry],
) -> Vec<(String, Vec<String>, Vec<String>)> {
    let main = sequences(mainline);
    sequences(proposal)
        .into_iter()
        .filter_map(|(group, seq)| {
            let (mine, theirs) = common(&seq, main.get(&group)?);
            (mine != theirs).then_some((group, mine, theirs))
        })
        .collect()
}

/// An order item's text: the proposed heads, one a line.
pub(crate) fn item_text(seq: &[String]) -> String {
    seq.join("\n")
}

/// The heads an order item's text lists.
pub(crate) fn item_seq(text: &str) -> Vec<String> {
    text.split('\n')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// `entries` with `group`'s seats holding the units of the heads `want`,
/// in that order (heads not in the group, or units `want` does not name,
/// keep their places). Every block outside the group stays where it is.
pub(crate) fn reseat(entries: &[Entry], group: &str, want: &[String]) -> Vec<Entry> {
    let Some(units) = groups(entries).remove(group) else {
        return entries.to_vec();
    };
    let heads: HashSet<&str> = units.iter().map(|u| u.head.as_str()).collect();
    let want: Vec<&str> = want
        .iter()
        .map(String::as_str)
        .filter(|h| heads.contains(h))
        .collect();
    let wanted: HashSet<&str> = want.iter().copied().collect();
    let moving: Vec<&Unit> = units
        .iter()
        .filter(|u| wanted.contains(u.head.as_str()))
        .collect();
    if moving.len() != want.len() {
        // A head named twice: leave the order as it is.
        return entries.to_vec();
    }
    let member_of: HashMap<&str, &str> = moving
        .iter()
        .flat_map(|u| u.members.iter().map(|m| (m.as_str(), u.head.as_str())))
        .collect();
    let unit_of: HashMap<&str, &Unit> = moving.iter().map(|u| (u.head.as_str(), *u)).collect();
    let by_id: HashMap<&str, &Entry> = entries.iter().map(|e| (e.0.as_str(), e)).collect();
    let mut seat = 0;
    let mut out = Vec::with_capacity(entries.len());
    for e in entries {
        match member_of.get(e.0.as_str()) {
            Some(head) if *head == e.0 => {
                let unit = unit_of[want[seat]];
                seat += 1;
                out.extend(unit.members.iter().map(|m| by_id[m.as_str()].clone()));
            }
            Some(_) => {}
            None => out.push(e.clone()),
        }
    }
    // A part without its end takes in what follows it, unless that is the
    // end of the text or another part: leave such an order as it is.
    let ends_open = moving.iter().filter(|u| !u.closed).any(|u| {
        let last = u.members.last().map(String::as_str);
        let at = out.iter().position(|e| Some(e.0.as_str()) == last);
        at.and_then(|i| out.get(i + 1))
            .is_some_and(|next| category(&next.1) != "part")
    });
    if ends_open {
        return entries.to_vec();
    }
    out
}

/// Whether `seq` holds every id of `target`, in that order.
pub(crate) fn holds_in_order(seq: &[String], target: &[String]) -> bool {
    let mut rest = seq.iter();
    target.iter().all(|t| rest.any(|s| s == t))
}

/// Gives every block but the last a final line break, so that a block
/// that was last (a file may end without one) does not run into the next
/// one after a move.
pub(crate) fn close_lines(entries: &mut [Entry]) {
    let Some(last) = entries.len().checked_sub(1) else {
        return;
    };
    for e in &mut entries[..last] {
        // The BOM is a block of its own: it never gets a line.
        if !e.2.is_empty() && !e.2.ends_with('\n') && e.2 != "\u{FEFF}" {
            e.2.push('\n');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn e(id: &str, key: &str, text: &str) -> Entry {
        (id.into(), key.into(), text.into())
    }

    fn ids(entries: &[Entry]) -> Vec<&str> {
        entries.iter().map(|e| e.0.as_str()).collect()
    }

    fn song() -> Vec<Entry> {
        vec![
            e("t", "meta Title", "{title: x}\n"),
            e(
                "a",
                "chart \"verse\" \"A\"",
                "{start_of_verse: A}\n{end_of_verse}\n",
            ),
            e("c1", "clip \"c1\"", "{x_clip: c1 | a1}\n"),
            e(
                "b",
                "chart \"chorus\" \"B\"",
                "{start_of_chorus: B}\n{end_of_chorus}\n",
            ),
            e("p", "part \"Lead\"", "{start_of_part: Lead}\n"),
            e("pa", "section \"Lead\" \"A\"", "\\section \"A\"\n"),
            e("pb", "section \"Lead\" \"B\"", "\\section \"B\"\n"),
            e("pe", "end \"Lead\"", "{end_of_part}\n"),
            e("q", "part \"Bass\"", "{start_of_part: Bass}\n"),
            e("qe", "end \"Bass\"", "{end_of_part}\n"),
            e(
                "f1",
                "insert \"f1\"",
                "{x_insert: f1 | master | clap:a | A}\n",
            ),
            e(
                "f2",
                "insert \"f2\"",
                "{x_insert: f2 | track:a1 | clap:b | B}\n",
            ),
            e(
                "f3",
                "insert \"f3\"",
                "{x_insert: f3 | master | clap:c | C}",
            ),
        ]
    }

    #[test]
    fn blocks_fall_into_groups() {
        let s = sequences(&song());
        let get = |g: &str| s[g].iter().map(String::as_str).collect::<Vec<_>>();
        assert_eq!(get("form"), ["a", "b"]);
        assert_eq!(get("parts"), ["p", "q"]);
        assert_eq!(get("part:p"), ["pa", "pb"]);
        assert_eq!(get("inserts:master"), ["f1", "f3"]);
        assert_eq!(get("inserts:track:a1"), ["f2"]);
        assert!(!s.contains_key("tracks") && !s.contains_key("part:q"));
    }

    #[test]
    fn a_renamed_part_keeps_its_sections() {
        let entries = [
            e("p", "part \"Vo\"", "{start_of_part: Vo}\n"),
            e("pa", "section \"Lead\" \"A\"", "\\section \"A\"\n"),
            e("pe", "end \"Lead\"", "{end_of_part}\n"),
            e("q", "part \"Bass\"", "{start_of_part: Bass}\n"),
            e("qe", "end \"Bass\"", "{end_of_part}\n"),
        ];
        let moved = reseat(&entries, "parts", &["q".into(), "p".into()]);
        assert_eq!(ids(&moved), ["q", "qe", "p", "pa", "pe"]);
        assert_eq!(sequences(&entries)["part:p"], ["pa"]);
    }

    #[test]
    fn a_part_without_its_end_is_not_moved_off_the_end() {
        let entries = [
            e("p", "part \"Lead\"", "{start_of_part: Lead}\n"),
            e("pe", "end \"Lead\"", "{end_of_part}\n"),
            e("t", "track \"t1\"", "{x_track: t1 | Vo | audio}\n"),
            e("q", "part \"Bass\"", "{start_of_part: Bass}\n"),
            e("qa", "section \"Bass\" \"A\"", "\\section \"A\"\n"),
        ];
        let moved = reseat(&entries, "parts", &["q".into(), "p".into()]);
        assert_eq!(ids(&moved), ids(&entries));
    }

    #[test]
    fn a_part_without_its_end_may_be_followed_by_another_part() {
        let entries = [
            e("p", "part \"Lead\"", "{start_of_part: Lead}\n"),
            e("q", "part \"Bass\"", "{start_of_part: Bass}\n"),
            e("qe", "end \"Bass\"", "{end_of_part}\n"),
        ];
        let moved = reseat(&entries, "parts", &["q".into(), "p".into()]);
        assert_eq!(ids(&moved), ["q", "qe", "p"]);
        let back = reseat(&moved, "parts", &["p".into(), "q".into()]);
        assert_eq!(ids(&back), ["p", "q", "qe"]);
    }

    #[test]
    fn the_bom_gets_no_line() {
        let mut entries = vec![
            e("bom", "trivia", "\u{FEFF}"),
            e("t", "meta Title", "{title: x}"),
            e("a", "chart \"verse\" \"A\"", "{start_of_verse: A}\n"),
        ];
        close_lines(&mut entries);
        assert_eq!(entries[0].2, "\u{FEFF}");
        assert_eq!(entries[1].2, "{title: x}\n");
    }

    #[test]
    fn an_order_is_held_in_order() {
        let seq: Vec<String> = ["a", "x", "b", "c"].map(String::from).to_vec();
        assert!(holds_in_order(&seq, &["a".into(), "c".into()]));
        assert!(!holds_in_order(&seq, &["c".into(), "a".into()]));
        assert!(!holds_in_order(&seq, &["a".into(), "z".into()]));
    }

    #[test]
    fn an_insert_with_another_channel_has_no_order() {
        let entries = [e("f", "insert \"f\"", "{x_insert: f | nowhere | clap:a}\n")];
        assert!(sequences(&entries).is_empty());
    }

    #[test]
    fn reseating_moves_only_the_group() {
        let s = song();
        let form = reseat(&s, "form", &["b".into(), "a".into()]);
        assert_eq!(
            ids(&form),
            [
                "t", "b", "c1", "a", "p", "pa", "pb", "pe", "q", "qe", "f1", "f2", "f3"
            ]
        );
        let parts = reseat(&s, "parts", &["q".into(), "p".into()]);
        assert_eq!(
            ids(&parts),
            [
                "t", "a", "c1", "b", "q", "qe", "p", "pa", "pb", "pe", "f1", "f2", "f3"
            ]
        );
        let inserts = reseat(&s, "inserts:master", &["f3".into(), "f1".into()]);
        assert_eq!(
            ids(&inserts),
            [
                "t", "a", "c1", "b", "p", "pa", "pb", "pe", "q", "qe", "f3", "f2", "f1"
            ]
        );
    }

    #[test]
    fn a_head_the_want_does_not_name_keeps_its_seat() {
        let s = song();
        let form = reseat(&s, "form", &["b".into()]);
        assert_eq!(ids(&form), ids(&s));
    }

    #[test]
    fn orders_are_compared_on_common_blocks() {
        let a: Vec<String> = ["x", "a", "b"].map(String::from).to_vec();
        let b: Vec<String> = ["a", "y", "b"].map(String::from).to_vec();
        let (x, y) = common(&a, &b);
        assert_eq!(x, y);
        let c: Vec<String> = ["b", "a"].map(String::from).to_vec();
        let (x, y) = common(&a, &c);
        assert_ne!(x, y);
        let main = song();
        let mut mine = main.clone();
        mine.swap(1, 3);
        let d = differences(&mine, &main);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].0, "form");
        assert_eq!(d[0].1, ["b", "a"]);
    }

    #[test]
    fn a_last_block_gets_its_line_break_when_it_moves() {
        let mut s = reseat(&song(), "inserts:master", &["f3".into(), "f1".into()]);
        close_lines(&mut s);
        assert!(s.iter().all(|e| e.2.ends_with('\n')));
        let mut last = song();
        close_lines(&mut last);
        assert!(!last.last().unwrap().2.ends_with('\n'));
    }
}
