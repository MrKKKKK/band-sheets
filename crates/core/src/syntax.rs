//! Line-level syntax shared with the web app's TypeScript parser.
//!
//! Every rule here mirrors a TS function so both sides cut a file the same
//! way: `parseDirective` / `startKind` / `endKind` (apps/web/src/lib/
//! parseSong.ts) and `headerLabel` (apps/web/src/lib/melodyPart.ts). The
//! regexes follow JavaScript semantics, not Rust's defaults: `\s` is JS
//! whitespace (includes U+FEFF, excludes U+0085), `\w` / `\d` are ASCII and
//! `.` stops at JS line terminators.

use std::sync::LazyLock;

use regex::Regex;

/// JS `\s`: Unicode White_Space plus U+FEFF, minus U+0085 (NEL).
const WS: &str = r"[[\s\u{FEFF}]&&[^\u{85}]]";

/// JS `String.prototype.trim` (same character set as [`WS`]).
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

pub(crate) fn js_trim_start(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

static DIRECTIVE: LazyLock<Regex> = LazyLock::new(|| {
    // TS: /^\s*\{\s*([A-Za-z][\w-]*)\s*(?::(.*?))?\s*\}\s*$/
    Regex::new(&format!(
        r"^{WS}*\{{{WS}*([A-Za-z][A-Za-z0-9_-]*){WS}*(?::([^\n\r\u{{2028}}\u{{2029}}]*?))?{WS}*\}}{WS}*$"
    ))
    .expect("directive regex")
});

static SECTION_ANY: LazyLock<Regex> = LazyLock::new(|| {
    // TS: /\\section\s+(?:"([^"]*)"|'([^']*)'|([^\s"'{}|]+))/
    Regex::new(&format!(
        r#"\\section{WS}+(?:"([^"]*)"|'([^']*)'|([^"'{{}}|\u{{FEFF}}[\s&&[^\u{{85}}]]]+))"#
    ))
    .expect("section regex")
});

/// A ChordPro directive line such as `{title: Song}` or `{end_of_chorus}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Directive {
    /// Lowercased name.
    pub name: String,
    /// Trimmed text after `:`; `None` when the directive has no `:`.
    pub value: Option<String>,
}

/// Parses one line (without its line terminator) as a directive.
pub fn parse_directive(line: &str) -> Option<Directive> {
    let m = DIRECTIVE.captures(line)?;
    Some(Directive {
        name: m[1].to_ascii_lowercase(),
        value: m.get(2).map(|v| js_trim(v.as_str()).to_string()),
    })
}

/// Kind of a block start (`verse`, `chorus`, …, `part`), if `d` starts one.
pub fn start_kind(d: &Directive) -> Option<&str> {
    match d.name.strip_prefix("start_of_") {
        Some(kind) if !kind.is_empty() => Some(kind),
        _ => match d.name.as_str() {
            "sov" => Some("verse"),
            "soc" => Some("chorus"),
            "sob" => Some("bridge"),
            _ => None,
        },
    }
}

/// Kind of a block end, if `d` ends one.
pub fn end_kind(d: &Directive) -> Option<&str> {
    match d.name.strip_prefix("end_of_") {
        Some(kind) if !kind.is_empty() => Some(kind),
        _ => match d.name.as_str() {
            "eov" => Some("verse"),
            "eoc" => Some("chorus"),
            "eob" => Some("bridge"),
            _ => None,
        },
    }
}

/// Label of an alphaTex `\section` header line inside a part body, or `None`
/// when the line is not a header (`//` comment lines never are). The label
/// is the first argument: `"A"`, `'A'` or a bare word.
pub fn section_header_label(line: &str) -> Option<String> {
    if js_trim_start(line).starts_with("//") {
        return None;
    }
    let m = SECTION_ANY.captures(line)?;
    let label = m.get(1).or_else(|| m.get(2)).or_else(|| m.get(3))?;
    Some(label.as_str().to_string())
}

/// A timeline line's kind (`{x_track:}` / `{x_clip:}`, #242; `{x_mix:}`,
/// D7-1; `{x_insert:}`, D7-3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimelineKind {
    Track,
    Clip,
    Mix,
    Insert,
}

/// TS `TIMELINE_ID` (apps/web/src/lib/timeline.ts): `^[A-Za-z0-9_-]{1,32}$`.
pub fn is_timeline_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// TS `isMixChannel` (apps/web/src/lib/timeline.ts): the channel of a
/// `{x_mix:}` line (docs/timeline-design.md §2): `master`, `track:<id>`,
/// `chart:<id>` (ids as [`is_timeline_id`]) or `part:<name>` (a name not
/// empty and not starting or ending with white space).
pub fn is_mix_channel(channel: &str) -> bool {
    if channel == "master" {
        return true;
    }
    if let Some(id) = channel
        .strip_prefix("track:")
        .or_else(|| channel.strip_prefix("chart:"))
    {
        return is_timeline_id(id);
    }
    channel
        .strip_prefix("part:")
        .is_some_and(|name| !name.is_empty() && js_trim(name) == name)
}

/// The kind and id of a track, clip, mix or insert line (`timelineLine` in
/// apps/web/src/lib/timeline.ts): `{x_track: <id> | …}` / `{x_clip: <id> |
/// …}` / `{x_insert: <id> | …}` whose first `|` field, trimmed, is a valid
/// id; `{x_mix: <channel> | …}` whose first field, trimmed, is a channel
/// (the id).
pub fn timeline_line(d: &Directive) -> Option<(TimelineKind, String)> {
    let kind = match d.name.as_str() {
        "x_track" => TimelineKind::Track,
        "x_clip" => TimelineKind::Clip,
        "x_mix" => TimelineKind::Mix,
        "x_insert" => TimelineKind::Insert,
        _ => return None,
    };
    let id = js_trim(d.value.as_deref()?.split('|').next().unwrap_or(""));
    let ok = match kind {
        TimelineKind::Mix => is_mix_channel(id),
        _ => is_timeline_id(id),
    };
    ok.then(|| (kind, id.to_string()))
}

/// TS `/^\d+(\.\d+)?$/` (ASCII digits).
pub(crate) fn is_tempo(value: &str) -> bool {
    let (int, frac) = match value.split_once('.') {
        Some((i, f)) => (i, Some(f)),
        None => (value, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    digits(int) && frac.is_none_or(digits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str, value: Option<&str>) -> Option<Directive> {
        Some(Directive {
            name: name.into(),
            value: value.map(Into::into),
        })
    }

    #[test]
    fn directives() {
        assert_eq!(parse_directive("{title: Song}"), dir("title", Some("Song")));
        assert_eq!(parse_directive("  { T :  a b  }  "), dir("t", Some("a b")));
        assert_eq!(parse_directive("{title:}"), dir("title", Some("")));
        assert_eq!(
            parse_directive("{end_of_chorus}"),
            dir("end_of_chorus", None)
        );
        // The value runs up to the LAST closing brace.
        assert_eq!(parse_directive("{c: a } b}"), dir("c", Some("a } b")));
        assert_eq!(parse_directive("{1x: a}"), None);
        assert_eq!(parse_directive("{title: a} x"), None);
        assert_eq!(parse_directive("{té: a}"), None, "\\w is ASCII");
        assert_eq!(parse_directive("\u{FEFF}{t: a}"), dir("t", Some("a")));
        assert_eq!(
            parse_directive("{t: a\u{2028}b}"),
            None,
            ". stops at U+2028"
        );
    }

    #[test]
    fn kinds() {
        let d = |s: &str| parse_directive(s).unwrap();
        assert_eq!(start_kind(&d("{start_of_Verse: A}")), Some("verse"));
        assert_eq!(start_kind(&d("{soc}")), Some("chorus"));
        assert_eq!(start_kind(&d("{start_of_}")), None);
        assert_eq!(end_kind(&d("{end_of_part}")), Some("part"));
        assert_eq!(end_kind(&d("{eob}")), Some("bridge"));
        assert_eq!(end_kind(&d("{title: x}")), None);
    }

    #[test]
    fn section_headers() {
        let l = |s: &str| section_header_label(s);
        assert_eq!(l(r#"\section "A" "Verse""#).as_deref(), Some("A"));
        assert_eq!(l(r"\section 'サビ'").as_deref(), Some("サビ"));
        assert_eq!(l(r"  \section Intro :4 C4").as_deref(), Some("Intro"));
        assert_eq!(l(r"C4 D4 \section B").as_deref(), Some("B"));
        assert_eq!(l(r#"\section """#).as_deref(), Some(""));
        assert_eq!(l(r#"  // \section "A""#), None);
        assert_eq!(l(r"\section"), None);
        assert_eq!(l(r"\sectionA"), None);
    }

    #[test]
    fn timeline_lines() {
        let t = |s: &str| timeline_line(&parse_directive(s).unwrap());
        assert_eq!(
            t("{x_track: t1 | 歌 | audio}"),
            Some((TimelineKind::Track, "t1".into()))
        );
        assert_eq!(
            t("{X_CLIP:  c-1_A |t1|x.wav}"),
            Some((TimelineKind::Clip, "c-1_A".into()))
        );
        assert_eq!(t("{x_clip: c1}"), Some((TimelineKind::Clip, "c1".into())));
        assert_eq!(t("{x_clip:}"), None);
        assert_eq!(t("{x_clip}"), None);
        assert_eq!(t("{x_clip: | t1}"), None);
        assert_eq!(t("{x_clip: c.1 | t1}"), None);
        assert_eq!(t("{x_clip: く | t1}"), None);
        assert!(t(&format!("{{x_clip: {} | t1}}", "a".repeat(32))).is_some());
        assert_eq!(t(&format!("{{x_clip: {} | t1}}", "a".repeat(33))), None);
        assert_eq!(t("{x_tracks: t1}"), None);
    }

    #[test]
    fn insert_lines() {
        let t = |s: &str| parse_directive(s).as_ref().and_then(timeline_line);
        let insert = |id: &str| Some((TimelineKind::Insert, id.to_string()));
        assert_eq!(
            t("{x_insert: i1 | track:a1 | vst3:0123 | Comp | bypass: 1}"),
            insert("i1")
        );
        assert_eq!(t("{x_insert:  ins_2 }"), insert("ins_2"));
        for no in ["{x_insert: i.1 | master}", "{x_insert:}", "{x_insert}"] {
            assert_eq!(t(no), None, "{no}");
        }
    }

    #[test]
    fn mix_lines() {
        let t = |s: &str| timeline_line(&parse_directive(s).unwrap());
        let mix = |c: &str| Some((TimelineKind::Mix, c.to_string()));
        assert_eq!(t("{x_mix: master | gain: -1}"), mix("master"));
        assert_eq!(t("{x_mix:  track:a1 |gain: -3}"), mix("track:a1"));
        assert_eq!(t("{x_mix: chart:chords}"), mix("chart:chords"));
        assert_eq!(t("{x_mix: part:ドラム 2 | pan: L20}"), mix("part:ドラム 2"));
        assert_eq!(t("{x_mix: part:a%7Cb}"), mix("part:a%7Cb"));
        for bad in [
            "{x_mix: Master}",
            "{x_mix: track:}",
            "{x_mix: track:a.1}",
            "{x_mix: chart:コード}",
            "{x_mix: part:}",
            "{x_mix: part: ドラム}",
            "{x_mix: a1}",
            "{x_mix:}",
            "{x_mix}",
        ] {
            assert_eq!(t(bad), None, "{bad}");
        }
    }

    #[test]
    fn tempo() {
        assert!(is_tempo("120"));
        assert!(is_tempo("92.5"));
        assert!(!is_tempo("1.2.3"));
        assert!(!is_tempo("120."));
        assert!(!is_tempo(".5"));
        assert!(!is_tempo("１２０"));
        assert!(!is_tempo(""));
    }
}
