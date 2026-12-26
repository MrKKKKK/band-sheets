//! Shared fixtures with the web app (issue #127).
//!
//! `fixtures/<name>.summary.json` is what the TS reader (`parseSong` +
//! `partSections`) sees in `<name>.bandsheet`; it is written by
//! apps/web/src/lib/bandsheetFixtures.test.ts. This test rebuilds the same
//! summary from the Rust blocks, so both sides cut a song the same way, and
//! checks that the blocks join back to the exact bytes.
//!
//! Parent projects (#178) the same way: `<name>.bandset` is read by
//! `parseBandset` (apps/web/src/lib/bandsetFixtures.test.ts) and cut by
//! `split_parent`.

use std::fs;
use std::path::Path;

use band_sheets_core::{
    BlockKind, DocKind, MetaField, end_kind, join, parse_directive, split, split_parent,
};
use serde::Deserialize;

#[derive(Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Meta {
    title: String,
    key: Option<String>,
    tempo: Option<f64>,
    time: Option<String>,
    palette: Option<Vec<String>>,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct ChartSection {
    kind: String,
    label: String,
    lines: Vec<String>,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct PartSection {
    label: String,
    header: String,
    body: String,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Part {
    name: String,
    preamble: String,
    sections: Vec<PartSection>,
}

/// A track or clip line (D6-1, #242).
#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct TimelineLine {
    id: String,
    line: String,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Summary {
    meta: Meta,
    chart: Vec<ChartSection>,
    parts: Vec<Part>,
    /// Absent in the summary of a song without a timeline.
    #[serde(default)]
    tracks: Vec<TimelineLine>,
    #[serde(default)]
    clips: Vec<TimelineLine>,
    #[serde(default)]
    mixes: Vec<MixLine>,
    #[serde(default)]
    inserts: Vec<TimelineLine>,
}

/// A `{x_mix:}` line (D7-1) and its channel.
#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct MixLine {
    channel: String,
    line: String,
}

/// The block's lines without their terminators, as the TS reader splits
/// (`/\r?\n/`).
fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n')
        .map(|l| {
            l.strip_suffix("\r\n")
                .or_else(|| l.strip_suffix('\n'))
                .unwrap_or(l)
        })
        .collect()
}

/// A whitespace-only chart line reads as an empty lyric line in TS.
fn chart_line(line: &str) -> String {
    let blank = line
        .chars()
        .all(|c| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}');
    if blank {
        String::new()
    } else {
        line.to_string()
    }
}

fn summarize(text: &str) -> Summary {
    let mut summary = Summary {
        meta: Meta::default(),
        chart: Vec::new(),
        parts: Vec::new(),
        tracks: Vec::new(),
        clips: Vec::new(),
        mixes: Vec::new(),
        inserts: Vec::new(),
    };
    // parseSong keeps an implicit section going across meta (and track /
    // clip) lines.
    let mut implicit_continues = false;
    for block in split(text) {
        let ls = lines(&block.text);
        match &block.kind {
            BlockKind::Trivia | BlockKind::PartEnd { .. } => implicit_continues = false,
            BlockKind::Meta { field } => {
                let value = parse_directive(ls[0]).unwrap().value.unwrap();
                let m = &mut summary.meta;
                match field {
                    MetaField::Title => m.title = value,
                    MetaField::Key => m.key = Some(value),
                    MetaField::Tempo => m.tempo = Some(value.parse().unwrap()),
                    MetaField::Time => m.time = Some(value),
                    MetaField::Palette => {
                        m.palette = Some(value.split_whitespace().map(Into::into).collect())
                    }
                }
            }
            BlockKind::Chart { kind, label } if kind.is_empty() => {
                let new: Vec<String> = ls.iter().map(|l| chart_line(l)).collect();
                match summary.chart.last_mut() {
                    Some(last) if implicit_continues => last.lines.extend(new),
                    _ => summary.chart.push(ChartSection {
                        kind: String::new(),
                        label: String::new(),
                        lines: new,
                    }),
                }
                implicit_continues = true;
            }
            BlockKind::Chart { kind, label } => {
                let mut body = &ls[1..];
                let closed = body
                    .last()
                    .and_then(|l| parse_directive(l))
                    .is_some_and(|d| end_kind(&d).is_some());
                if closed {
                    body = &body[..body.len() - 1];
                }
                summary.chart.push(ChartSection {
                    kind: kind.clone(),
                    label: label.clone(),
                    lines: body.iter().map(|l| chart_line(l)).collect(),
                });
                implicit_continues = false;
            }
            BlockKind::PartPreamble { part } => {
                summary.parts.push(Part {
                    name: part.clone(),
                    preamble: ls[1..].join("\n"),
                    sections: Vec::new(),
                });
                implicit_continues = false;
            }
            BlockKind::Track { id } => summary.tracks.push(TimelineLine {
                id: id.clone(),
                line: ls[0].to_string(),
            }),
            BlockKind::Clip { id } => summary.clips.push(TimelineLine {
                id: id.clone(),
                line: ls[0].to_string(),
            }),
            BlockKind::Mix { channel } => summary.mixes.push(MixLine {
                channel: channel.clone(),
                line: ls[0].to_string(),
            }),
            BlockKind::Insert { id } => summary.inserts.push(TimelineLine {
                id: id.clone(),
                line: ls[0].to_string(),
            }),
            BlockKind::SetMeta { .. } | BlockKind::SetSong { .. } | BlockKind::SetLine => {
                panic!("{:?} in a song", block.kind)
            }
            BlockKind::PartSection { label, .. } => {
                summary
                    .parts
                    .last_mut()
                    .unwrap()
                    .sections
                    .push(PartSection {
                        label: label.clone(),
                        header: ls[0].to_string(),
                        body: ls[1..].join("\n"),
                    });
            }
        }
    }
    summary
}

#[test]
fn fixtures_match_the_web_reader() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut count = 0;
    for entry in fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "bandsheet") {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        let blocks = split(&text);
        assert_eq!(join(&blocks), text, "{path:?}: join(split) is lossless");

        let expected: Summary = serde_json::from_str(
            &fs::read_to_string(path.with_extension("summary.json"))
                .unwrap_or_else(|e| panic!("{path:?}: summary missing ({e}); run the web test")),
        )
        .unwrap();
        assert_eq!(summarize(&text), expected, "{path:?}");
        count += 1;
    }
    assert!(count >= 6, "found only {count} fixtures");
}

#[test]
fn song_doc_round_trips_every_fixture_in_turn() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut texts: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "bandsheet"))
        .map(|p| fs::read_to_string(p).unwrap())
        .collect();
    texts.sort();
    // Every fixture turns into every other one, in both directions.
    let mut song = band_sheets_core::SongDoc::new("fixtures").unwrap();
    for from in &texts {
        for to in &texts {
            song.import_text(from).unwrap();
            assert_eq!(&song.text(), from);
            song.import_text(to).unwrap();
            assert_eq!(&song.text(), to);
        }
    }
    assert!(song.conflicts().is_empty() && song.orphans().is_empty());
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetSong {
    song: String,
    line: String,
}

#[derive(Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct ParentSummary {
    meta: Vec<(String, String)>,
    songs: Vec<SetSong>,
    other: Vec<String>,
}

fn summarize_parent(text: &str) -> ParentSummary {
    let mut summary = ParentSummary::default();
    for block in split_parent(text) {
        let ls = lines(&block.text);
        match block.kind {
            BlockKind::Trivia => {}
            BlockKind::SetMeta { name } => {
                let value = parse_directive(ls[0]).unwrap().value.unwrap();
                summary.meta.push((name, value));
            }
            BlockKind::SetSong { song } => summary.songs.push(SetSong {
                song,
                line: ls[0].to_string(),
            }),
            BlockKind::SetLine => summary.other.push(ls[0].to_string()),
            other => panic!("{other:?} in a .bandset"),
        }
    }
    summary
}

fn parent_fixtures() -> Vec<(std::path::PathBuf, String)> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut found: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "bandset"))
        .map(|p| {
            let text = fs::read_to_string(&p).unwrap();
            (p, text)
        })
        .collect();
    found.sort();
    assert!(
        found.len() >= 2,
        "found only {} .bandset fixtures",
        found.len()
    );
    found
}

#[test]
fn parent_fixtures_match_the_web_reader() {
    for (path, text) in parent_fixtures() {
        assert_eq!(join(&split_parent(&text)), text, "{path:?}: lossless");
        let expected: ParentSummary = serde_json::from_str(
            &fs::read_to_string(path.with_extension("summary.json"))
                .unwrap_or_else(|e| panic!("{path:?}: summary missing ({e}); run the web test")),
        )
        .unwrap();
        assert_eq!(summarize_parent(&text), expected, "{path:?}");
    }
}

#[test]
fn parent_doc_round_trips_every_fixture_in_turn() {
    let texts: Vec<String> = parent_fixtures().into_iter().map(|(_, t)| t).collect();
    let mut set = band_sheets_core::SongDoc::of_kind("fixtures", DocKind::Parent).unwrap();
    for from in &texts {
        for to in &texts {
            set.import_text(from).unwrap();
            assert_eq!(&set.text(), from);
            set.import_text(to).unwrap();
            assert_eq!(&set.text(), to);
        }
    }
    assert!(set.conflicts().is_empty() && set.orphans().is_empty());
}
