//! `.bandsheet` text ⇄ blocks (issue #127; granularity decided 2026-12-05).
//!
//! A block is a run of whole lines (each with its own line terminator) that
//! the sync layer versions as one unit. [`join`] of [`split`] gives back the
//! input byte for byte, whatever it contains: BOM, CRLF or LF, lone CR,
//! unknown directives, comments, unclosed blocks, no final newline.
//!
//! The cut follows the web app's reader (`parseSong` in apps/web/src/lib/
//! parseSong.ts, `partSections` in apps/web/src/lib/melodyPart.ts); the
//! fixtures in `tests/fixtures/` are checked against both:
//!
//! - **Meta** — a top-level directive that `parseSong` takes as song meta:
//!   the first `{title:}`/`{t:}`, `{key:}`/`{k:}`, `{tempo:}` (number
//!   only), `{time:}`, `{x_palette:}` with a non-empty value. One line. A
//!   repeated or empty one is chart text instead, like in `parseSong`.
//! - **Chart** — an explicit `{start_of_<kind>: <label>}` block up to and
//!   including its end directive (any `{end_of_…}` / `{eoc}`… closes it, as
//!   in `parseSong`), or up to the next block start when unclosed. Top-level
//!   lines outside blocks form implicit sections (`kind` and `label` empty),
//!   one per run of non-blank lines. Unlike `parseSong`, a meta line inside
//!   such a run cuts it into two implicit blocks.
//! - **PartPreamble** — `{start_of_part: <name>}` and the part's lines before
//!   its first `\section` header (`\ts`, `\ks`, `\articulation`, …).
//! - **PartSection** — one `\section` header line and the lines after it, up
//!   to the next header or the end of the part.
//! - **PartEnd** — the `{end_of_part}` line (absent when the part is
//!   unclosed).
//! - **Track** / **Clip** — a top-level `{x_track: <id> | …}` / `{x_clip:
//!   <id> | …}` line whose id fits `^[A-Za-z0-9_-]{1,32}$` (#242, design in
//!   docs/timeline-design.md). One line; like a meta line, it cuts an
//!   implicit section it sits in. Another id is chart text.
//! - **Trivia** — the BOM and blank top-level lines between blocks.
//!
//! Labels and names may repeat; blocks carry no identity of their own (the
//! sync layer assigns it).
//!
//! A parent project's `.bandset` (setlist, album, medley: #178, design in
//! docs/proposals-and-parents-design.md §5) is cut by [`split_parent`]
//! instead, one line per block, as `parseBandset` (apps/web/src/lib/
//! bandset.ts) reads it:
//!
//! - **SetSong** — `{song: <id> | <title> | <key>: <value> | …}` with a
//!   non-empty id (the first `|` field, trimmed).
//! - **SetMeta** — another directive with a non-empty value, the first of
//!   its name (`{title:}`, `{kind:}`, …). A repeated one is a SetLine.
//! - **SetLine** — any other non-blank line (comments, unknown text): kept
//!   as it is, ignored by the reader.
//! - **Trivia** — the BOM and blank lines.

use crate::syntax::{
    TimelineKind, end_kind, is_tempo, js_trim, parse_directive, section_header_label, start_kind,
    timeline_line,
};

/// Song meta field a [`BlockKind::Meta`] line sets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MetaField {
    Title,
    Key,
    Tempo,
    Time,
    Palette,
}

impl MetaField {
    /// Directive name (lowercased) → field, as `META_ALIASES` in parseSong.ts.
    pub fn from_directive_name(name: &str) -> Option<Self> {
        Some(match name {
            "title" | "t" => Self::Title,
            "key" | "k" => Self::Key,
            "tempo" => Self::Tempo,
            "time" => Self::Time,
            "x_palette" => Self::Palette,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockKind {
    Trivia,
    Meta {
        field: MetaField,
    },
    /// `kind`: lowercased (`verse`, `chorus`, …); both empty for an implicit
    /// section.
    Chart {
        kind: String,
        label: String,
    },
    PartPreamble {
        part: String,
    },
    PartSection {
        part: String,
        label: String,
    },
    PartEnd {
        part: String,
    },
    /// A track of the timeline (`{x_track: <id> | …}`).
    Track {
        id: String,
    },
    /// An audio clip on the timeline (`{x_clip: <id> | …}`).
    Clip {
        id: String,
    },
    /// A channel's mix (`{x_mix: <channel> | …}`, D7-1).
    Mix {
        channel: String,
    },
    /// A plugin inserted on a channel (`{x_insert: <id> | …}`, D7-3).
    Insert {
        id: String,
    },
    /// `.bandset`: the first directive of its name (lowercased).
    SetMeta {
        name: String,
    },
    /// `.bandset`: one song of the parent project.
    SetSong {
        song: String,
    },
    /// `.bandset`: a line the reader ignores.
    SetLine,
}

/// What a project's text is, which decides how it is cut into blocks.
/// `project.json` says it (`kind`, absent for a song).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum DocKind {
    /// A `.bandsheet`.
    #[default]
    Song,
    /// A `.bandset` (setlist, album, medley).
    Parent,
}

impl DocKind {
    /// [`split`] or [`split_parent`].
    pub fn split(self, text: &str) -> Vec<Block> {
        match self {
            Self::Song => split(text),
            Self::Parent => split_parent(text),
        }
    }

    pub fn is_song(&self) -> bool {
        *self == Self::Song
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Block {
    pub kind: BlockKind,
    /// The block's lines, verbatim, each with its line terminator (the last
    /// line of the file may have none).
    pub text: String,
}

/// Puts blocks back together: `join(&split(t)) == t` for every `t`.
pub fn join(blocks: &[Block]) -> String {
    blocks.iter().map(|b| b.text.as_str()).collect()
}

enum State {
    Top,
    /// Inside an explicit chart block.
    Section,
    Part(String),
}

struct Builder {
    blocks: Vec<Block>,
    /// The last block is an implicit section that a non-blank top-level line
    /// continues.
    implicit_open: bool,
}

impl Builder {
    fn start(&mut self, kind: BlockKind, line: &str) {
        self.implicit_open = false;
        self.blocks.push(Block {
            kind,
            text: line.to_string(),
        });
    }

    fn append(&mut self, line: &str) {
        self.blocks
            .last_mut()
            .expect("append needs a block")
            .text
            .push_str(line);
    }

    fn last_is(&self, pred: impl Fn(&BlockKind) -> bool) -> bool {
        self.blocks.last().is_some_and(|b| pred(&b.kind))
    }
}

/// Line content without its terminator (`\n` or `\r\n`, as `/\r?\n/`).
fn content(line: &str) -> &str {
    line.strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line)
}

/// Cuts `text` into blocks (see the module docs for the rules).
pub fn split(text: &str) -> Vec<Block> {
    let mut b = Builder {
        blocks: Vec::new(),
        implicit_open: false,
    };
    let mut rest = text;
    if let Some(r) = text.strip_prefix('\u{FEFF}') {
        b.start(BlockKind::Trivia, "\u{FEFF}");
        rest = r;
    }
    let mut state = State::Top;
    let mut seen_meta: Vec<MetaField> = Vec::new();

    for line in rest.split_inclusive('\n') {
        let c = content(line);
        let d = parse_directive(c);
        let start = d.as_ref().and_then(|d| start_kind(d).map(str::to_string));

        // Inside a part every line is part text, except the part's end and
        // the start of another part (handled below, like a top-level one).
        if let State::Part(name) = &state
            && start.as_deref() != Some("part")
        {
            if d.as_ref().and_then(end_kind) == Some("part") {
                let part = name.clone();
                b.start(BlockKind::PartEnd { part }, line);
                state = State::Top;
            } else if let Some(label) = section_header_label(c) {
                let part = name.clone();
                b.start(BlockKind::PartSection { part, label }, line);
            } else {
                b.append(line);
            }
            continue;
        }

        if let Some(kind) = start {
            let label = d.and_then(|d| d.value).unwrap_or_default();
            if kind == "part" {
                b.start(
                    BlockKind::PartPreamble {
                        part: label.clone(),
                    },
                    line,
                );
                state = State::Part(label);
            } else {
                b.start(BlockKind::Chart { kind, label }, line);
                state = State::Section;
            }
            continue;
        }

        if let State::Section = state {
            b.append(line);
            if d.as_ref().and_then(end_kind).is_some() {
                state = State::Top;
            }
            continue;
        }

        // Top level.
        if js_trim(c).is_empty() {
            if b.last_is(|k| *k == BlockKind::Trivia) && !b.implicit_open {
                b.append(line);
            } else {
                b.start(BlockKind::Trivia, line);
            }
            continue;
        }
        if let Some((kind, id)) = d.as_ref().and_then(timeline_line) {
            let kind = match kind {
                TimelineKind::Track => BlockKind::Track { id },
                TimelineKind::Clip => BlockKind::Clip { id },
                TimelineKind::Mix => BlockKind::Mix { channel: id },
                TimelineKind::Insert => BlockKind::Insert { id },
            };
            b.start(kind, line);
            continue;
        }
        if let Some(field) = d.as_ref().and_then(|d| meta_field(d, &seen_meta)) {
            seen_meta.push(field);
            b.start(BlockKind::Meta { field }, line);
            continue;
        }
        if b.implicit_open {
            b.append(line);
        } else {
            b.start(
                BlockKind::Chart {
                    kind: String::new(),
                    label: String::new(),
                },
                line,
            );
            b.implicit_open = true;
        }
    }
    b.blocks
}

/// Cuts a `.bandset` text into blocks (see the module docs for the rules).
pub fn split_parent(text: &str) -> Vec<Block> {
    let mut b = Builder {
        blocks: Vec::new(),
        implicit_open: false,
    };
    let mut rest = text;
    if let Some(r) = text.strip_prefix('\u{FEFF}') {
        b.start(BlockKind::Trivia, "\u{FEFF}");
        rest = r;
    }
    let mut seen: Vec<String> = Vec::new();
    for line in rest.split_inclusive('\n') {
        let c = content(line);
        if js_trim(c).is_empty() {
            if b.last_is(|k| *k == BlockKind::Trivia) {
                b.append(line);
            } else {
                b.start(BlockKind::Trivia, line);
            }
            continue;
        }
        let kind = match parse_directive(c) {
            Some(d) => match d.value.as_deref() {
                Some(value) if d.name == "song" => match set_song_id(value) {
                    "" => BlockKind::SetLine,
                    song => BlockKind::SetSong { song: song.into() },
                },
                Some(value) if !value.is_empty() && !seen.contains(&d.name) => {
                    seen.push(d.name.clone());
                    BlockKind::SetMeta { name: d.name }
                }
                _ => BlockKind::SetLine,
            },
            None => BlockKind::SetLine,
        };
        b.start(kind, line);
    }
    b.blocks
}

/// The song id of a `{song:}` value: its first `|` field, trimmed.
pub fn set_song_id(value: &str) -> &str {
    js_trim(value.split('|').next().unwrap_or(""))
}

/// The field `d` sets as song meta, as `applyMeta` in parseSong.ts.
fn meta_field(d: &crate::Directive, seen: &[MetaField]) -> Option<MetaField> {
    let field = MetaField::from_directive_name(&d.name)?;
    let value = d.value.as_deref()?;
    if seen.contains(&field) || value.is_empty() {
        return None;
    }
    if field == MetaField::Tempo && !is_tempo(value) {
        return None;
    }
    Some(field)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(text: &str) -> Vec<String> {
        split(text)
            .iter()
            .map(|b| match &b.kind {
                BlockKind::Trivia => "trivia".into(),
                BlockKind::Meta { field } => format!("meta:{field:?}"),
                BlockKind::Chart { kind, label } => format!("chart:{kind}:{label}"),
                BlockKind::PartPreamble { part } => format!("pre:{part}"),
                BlockKind::PartSection { part, label } => format!("sec:{part}:{label}"),
                BlockKind::PartEnd { part } => format!("end:{part}"),
                BlockKind::Track { id } => format!("track:{id}"),
                BlockKind::Clip { id } => format!("clip:{id}"),
                BlockKind::Mix { channel } => format!("mix:{channel}"),
                BlockKind::Insert { id } => format!("insert:{id}"),
                BlockKind::SetMeta { name } => format!("smeta:{name}"),
                BlockKind::SetSong { song } => format!("song:{song}"),
                BlockKind::SetLine => "line".into(),
            })
            .collect()
    }

    fn parent_kinds(text: &str) -> Vec<String> {
        let blocks = split_parent(text);
        assert_eq!(join(&blocks), text);
        blocks
            .iter()
            .map(|b| match &b.kind {
                BlockKind::Trivia => "trivia".into(),
                BlockKind::SetMeta { name } => format!("smeta:{name}"),
                BlockKind::SetSong { song } => format!("song:{song}"),
                BlockKind::SetLine => "line".into(),
                other => panic!("{other:?} in a .bandset"),
            })
            .collect()
    }

    #[test]
    fn typical_setlist() {
        let text = "{title: 2027 春ライブ}\n{kind: setlist}\n\n\
                    {song: a1 | 夜明けの歌 | base: latest | transpose: -2}\n\
                    {song: d4 | 帰り道 | next: gap 8s}\n";
        assert_eq!(
            parent_kinds(text),
            ["smeta:title", "smeta:kind", "trivia", "song:a1", "song:d4"]
        );
        assert_eq!(
            split_parent(text)[3].text,
            "{song: a1 | 夜明けの歌 | base: latest | transpose: -2}\n"
        );
    }

    #[test]
    fn parent_lines() {
        assert_eq!(
            parent_kinds(
                "\u{FEFF}{TITLE: a}\r\n{title: b}\r\n{song:}\n{song: | x}\n{song}\n\
                 {kind:}\n# memo\n{song:  s1 }\n\n \n{song: s1}\n{date: 4/1}"
            ),
            [
                "trivia",
                "smeta:title",
                "line",
                "line",
                "line",
                "line",
                "line",
                "line",
                "song:s1",
                "trivia",
                "song:s1",
                "smeta:date",
            ]
        );
    }

    #[test]
    fn parent_bytes_are_kept_for_generated_texts() {
        const PIECES: &[&str] = &[
            "{title: T}",
            "{kind: setlist}",
            "{song: a | A}",
            "{song: b | B | tempo: 90}",
            "{song: | x}",
            "{song}",
            "{start_of_verse}",
            "# comment",
            "",
            "  ",
            "\u{FEFF}",
            "\r",
        ];
        const EOLS: &[&str] = &["\n", "\r\n", ""];
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        for _ in 0..2000 {
            let mut text = String::new();
            for _ in 0..next(12) {
                text.push_str(PIECES[next(PIECES.len())]);
                text.push_str(EOLS[next(EOLS.len())]);
            }
            let blocks = split_parent(&text);
            assert_eq!(join(&blocks), text, "{text:?}");
            assert!(blocks.iter().all(|b| !b.text.is_empty()), "{text:?}");
        }
    }

    #[test]
    fn typical_song() {
        let text = "{title: S}\n{key: C}\n\n{start_of_verse: A}\n[C]la\n{end_of_verse}\n\n\
                    {start_of_part: Vo}\n\\ts 4 4\n\\section \"A\"\n:4 C4 D4 E4 F4\n{end_of_part}\n";
        assert_eq!(
            kinds(text),
            [
                "meta:Title",
                "meta:Key",
                "trivia",
                "chart:verse:A",
                "trivia",
                "pre:Vo",
                "sec:Vo:A",
                "end:Vo",
            ]
        );
        let blocks = split(text);
        assert_eq!(
            blocks[3].text,
            "{start_of_verse: A}\n[C]la\n{end_of_verse}\n"
        );
        assert_eq!(blocks[6].text, "\\section \"A\"\n:4 C4 D4 E4 F4\n");
        assert_eq!(join(&blocks), text);
    }

    #[test]
    fn implicit_runs() {
        assert_eq!(
            kinds("a\nb\n\nc\n{title: x}\nd\n{title: y}\n"),
            ["chart::", "trivia", "chart::", "meta:Title", "chart::"]
        );
        assert_eq!(split("a\nb\n")[0].text, "a\nb\n");
        // The second {title:} is chart text, continuing the run.
        assert_eq!(
            split("{title: x}\nd\n{title: y}\n")[1].text,
            "d\n{title: y}\n"
        );
    }

    #[test]
    fn meta_rules() {
        assert_eq!(
            kinds("{title:}\n{tempo: fast}\n{tempo: 90}\n{t: set}\n{tempo: 80}\n"),
            // An empty value does not count as set; a repeat is chart text.
            ["chart::", "meta:Tempo", "meta:Title", "chart::"]
        );
    }

    #[test]
    fn timeline_lines() {
        let text = "{title: S}\na\n{x_clip: c1 | t1 | x.wav}\nb\n\n{x_track: t1 | 歌 | audio}\n\
                    {x_clip: c1 | t1}\n{x_clip: | t1}\n{x_clip: c.1}\n\
                    {start_of_verse}\n{x_clip: c2}\n{end_of_verse}\n\
                    {start_of_part: P}\n{x_clip: c3}\n{end_of_part}\n{x_clip: c4}";
        assert_eq!(
            kinds(text),
            [
                "meta:Title",
                "chart::",
                "clip:c1",
                "chart::",
                "trivia",
                "track:t1",
                "clip:c1",
                "chart::",
                "chart:verse:",
                "pre:P",
                "end:P",
                "clip:c4",
            ]
        );
        let blocks = split(text);
        assert_eq!(blocks[7].text, "{x_clip: | t1}\n{x_clip: c.1}\n");
        assert_eq!(join(&blocks), text);
    }

    #[test]
    fn unclosed_and_stray() {
        assert_eq!(
            kinds("{soc: S}\nx\n{sov: V}\ny\n{end_of_chorus}\n{eov}\n"),
            ["chart:chorus:S", "chart:verse:V", "chart::"]
        );
        assert_eq!(
            kinds("{start_of_part: A}\nx\n{start_of_part: B}\n\\section C\n"),
            ["pre:A", "pre:B", "sec:B:C"]
        );
        assert_eq!(
            kinds("{start_of_verse}\n{start_of_part}\n"),
            ["chart:verse:", "pre:"]
        );
    }

    #[test]
    fn part_lines_stay_in_the_part() {
        assert_eq!(
            kinds(
                "{start_of_part: D}\n\n{title: x}\n{start_of_verse}\n// \\section X\n{end_of_part}\nz\n"
            ),
            ["pre:D", "end:D", "chart::"]
        );
    }

    #[test]
    fn bytes_are_kept() {
        for text in [
            "",
            "\u{FEFF}",
            "\u{FEFF}{title: a}\r\n\r\n[C]x\r\n",
            "no newline",
            "a\r\nb\rc\n\n\n",
            "{start_of_part: P}\r\n\\section A\r\nC4\r\n",
            "  \n\t\n{eoc}\n",
        ] {
            assert_eq!(join(&split(text)), text, "{text:?}");
        }
        assert!(split("").is_empty());
    }

    #[test]
    fn bytes_are_kept_for_generated_texts() {
        const PIECES: &[&str] = &[
            "{title: T}",
            "{t:}",
            "{tempo: 1.5}",
            "{key: C}",
            "{x_palette: C G}",
            "{start_of_verse: A}",
            "{soc}",
            "{end_of_verse}",
            "{eoc}",
            "{start_of_part: Vo}",
            "{end_of_part}",
            "\\section \"A\"",
            "\\section B",
            "// \\section C",
            ":4 C4 D4",
            "[C]la [G]la",
            "# comment",
            "",
            "   ",
            "\u{FEFF}x",
            "\r",
            "é{",
            "{x_track: t1 | 歌 | audio}",
            "{x_clip: c1 | t1 | a.wav | bar: 1.1}",
            "{x_clip: | t1}",
        ];
        const EOLS: &[&str] = &["\n", "\r\n", ""];
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        let mut next = |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        for _ in 0..2000 {
            let mut text = String::new();
            if next(5) == 0 {
                text.push('\u{FEFF}');
            }
            for _ in 0..next(14) {
                text.push_str(PIECES[next(PIECES.len())]);
                text.push_str(EOLS[next(EOLS.len())]);
            }
            let blocks = split(&text);
            assert_eq!(join(&blocks), text, "{text:?}");
            assert!(blocks.iter().all(|b| !b.text.is_empty()), "{text:?}");
        }
    }
}
