//! The MCP server's messages (issue #218, docs/ice-decisions.md §6): an AI
//! client (Claude Code, Gemini CLI, …) reads songs and writes drafts.
//!
//! Platform-free like [`crate::midi`]: [`handle`] answers one JSON-RPC
//! message through a [`Backend`] (the desktop app's open songs and sync
//! folder); carrying the messages (HTTP on 127.0.0.1, stdio) is the app's.
//!
//! - **Tools**: [`LIST_SONGS`], [`READ_SONG`], [`WRITE_DRAFT`]. A draft is
//!   a layer of its own ([`crate::Project::write_draft`]) and reaches the
//!   inbox as a proposal; the AI never writes the mainline or the person's
//!   own layer.
//! - **Audio files** (D12, docs/import-design.md §4): [`IMPORT_AUDIO`] names
//!   files on the person's PC, which the app reads only once the person
//!   allows it. That can take minutes, longer than some clients wait for a
//!   tool, so the answer may be "asked" or "reading" and [`IMPORT_STATUS`]
//!   waits on. Both are offered only while the app can ask
//!   ([`Backend::takes_imports`]).
//! - **Errors**: a tool that fails answers a result with `isError` (the AI
//!   reads the reason and can try again); a malformed message answers a
//!   JSON-RPC error.
//! - **Notifications** (no `id`) and the client's own answers get no reply.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::project::DraftWritten;

/// Protocol versions this server speaks, newest first.
pub const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
pub const SERVER_NAME: &str = "band-sheets";

pub const LIST_SONGS: &str = "list_songs";
pub const READ_SONG: &str = "read_song";
pub const WRITE_DRAFT: &str = "write_draft";
pub const IMPORT_AUDIO: &str = "import_audio";
pub const IMPORT_STATUS: &str = "import_status";

/// Files in one [`IMPORT_AUDIO`] (a song's audio tracks).
pub const MAX_IMPORT_FILES: usize = 24;
const MAX_FILE_PLACE: usize = 1024;

/// How a song is written, for the AI (the server's `instructions` and the
/// tools' descriptions).
pub const FORMAT_GUIDE: &str = "\
A song is a `.bandsheet` text (ChordPro-like):
- Song info: `{title: ...}`, `{key: C}` (or `Am`), `{tempo: 120}`, `{time: 4/4}`.
- Chart sections: `{start_of_verse: A}` ... `{end_of_verse}` (also chorus, bridge, ...; \
the value is the section's label). Lyric lines carry chords in brackets: `[C]Oh when the \
[G7]saints`. A chord-only line counts eighths with `-` and sixteenths with `=`: \
`[C]--------|[F]----[G]----|`.
- Parts, one per instrument: `{start_of_part: Bass}` ... `{end_of_part}` hold alphaTex. \
Each chart section's music starts with `\\section \"A\"` (the same label), then notes with \
a duration first: `:4 C3 D3 E3 F3 | G3 A3 B3 C4` (`:1` whole ... `:16` sixteenth, `r` = rest, \
`|` = barline). Always write `:N` right after `\\section`. Lyrics on notes: \
`C4{lyrics \"word\"}`.
- Drums: a part with `\\instrument percussion`; pieces BD (bass drum), SD (snare), HH \
(hi-hat), HO (open hi-hat), T1, T2 (toms), FT (floor tom), CR (crash), RD (ride); \
several at once in parentheses: `:8 (HH BD) HH (HH SD) HH`.
- Audio lines at the end of the song: `{x_track: <id> | <name> | audio}` and `{x_clip: <id> | \
<track id> | <file>.wav or .flac | at: <section label>#<n> <bar>.<beat> | bar: <bar>.<beat> | ...}` \
place recorded audio. Never write, change or remove them unless asked: you cannot hear the \
audio, and the file name must stay as it is.
- MIDI lines are like them, with recorded notes in a file: `{x_track: <id> | <name> | midi | \
sound: drums, bass, chords or lead | kit: ...}` and clips on it with `<file>.mid`, whose `in` \
and `len` are in ticks (960 a quarter). The same rule holds.
- Mix lines at the end of the song set a channel's level: `{x_mix: <channel> | gain: -3.5 | \
pan: L20 | send: rv -12}` (gain in dB; pan C, L1-L100 or R1-R100; sends to return tracks \
`{x_track: <id> | <name> | return}`, dB each, separated by commas). The channel is \
`master`, `track:<track id>`, `chart:chords`, `chart:bass` or `part:<part name>`. Change \
them only when asked about the mix. Insert lines `{x_insert: <id> | <channel> | \
vst3:<class id> | <name> | state: <file>.state | bypass: 1}` put an effect plugin on a \
channel, in the order of the lines; never write, change or remove them unless asked (the \
state file must stay as it is).
- Keep every line you do not mean to change exactly as it was: only the blocks you change \
become the draft (a block = the song info, one chart section, one section of a part, or one \
audio, mix or insert line).";

/// One song in [`LIST_SONGS`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongInfo {
    pub id: String,
    pub title: String,
    /// A rough sketch, not a finished song yet.
    pub sketch: bool,
}

/// [`READ_SONG`]'s answer: the mainline's text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongRead {
    pub id: String,
    pub title: String,
    /// The mainline version read ([`crate::Project::mainline_revision`]).
    pub revision: String,
    pub text: String,
}

/// [`WRITE_DRAFT`]'s arguments.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DraftRequest {
    pub song: String,
    pub revision: String,
    pub text: String,
    pub title: String,
}

/// [`IMPORT_AUDIO`]'s arguments. All files begin at the same place.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    pub song: String,
    /// Absolute places on this PC ([`local_file`]).
    pub files: Vec<String>,
    /// A section's label: `bar` counts from its first bar. Without one, from
    /// the song's.
    pub section: Option<String>,
    /// Which of the sections with that label, from 1.
    #[serde(default = "one")]
    pub occurrence: u32,
    #[serde(default = "one")]
    pub bar: u32,
    #[serde(default = "one")]
    pub beat: u32,
    /// An audio track's id, for one file only; else a new track per file.
    pub track: Option<String>,
    /// The draft's title.
    pub title: String,
}

fn one() -> u32 {
    1
}

impl ImportRequest {
    /// What can be said without looking at the files (nothing on the disk is
    /// touched before the person allows it).
    fn check(&self) -> Result<(), String> {
        if self.files.is_empty() || self.files.len() > MAX_IMPORT_FILES {
            return Err(format!("give 1-{MAX_IMPORT_FILES} files"));
        }
        for (i, file) in self.files.iter().enumerate() {
            if !local_file(file) {
                return Err(format!(
                    "{file:?} is not an absolute path of a file on this PC (like \
                     C:\\Music\\vocal.wav, without \"..\")"
                ));
            }
            if self.files[..i].contains(file) {
                return Err(format!("{file:?} is given twice"));
            }
        }
        if self.track.is_some() && self.files.len() > 1 {
            return Err("a track takes one file: leave out track to give each file its own".into());
        }
        if self.occurrence == 0 || self.bar == 0 || self.beat == 0 {
            return Err("occurrence, bar and beat count from 1".into());
        }
        match crate::project::validate_message(&self.title) {
            Ok(Some(_)) => Ok(()),
            _ => Err("the title must be one line of 1-100 characters".into()),
        }
    }
}

/// Whether `path` names a file of this PC plainly, so that what the person is
/// shown is what is read: a drive letter (no network place, which would send
/// the person's sign-in there, and no device), no `..`, no stream (`a:b`), and
/// no characters that are not seen or that turn the text around.
pub fn local_file(path: &str) -> bool {
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{00AD}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{FEFF}')
    };
    // "CON.wav" and "com1 .wav" are devices, too; Windows also reads the
    // superscript digits as digits.
    let device = |part: &str| {
        let stem = part.split('.').next().unwrap_or("").trim_end();
        let stem = stem.replace('¹', "1").replace('²', "2").replace('³', "3");
        crate::library::reserved_on_windows(&stem)
            || ["CONIN$", "CONOUT$"]
                .iter()
                .any(|name| stem.eq_ignore_ascii_case(name))
    };
    if path.chars().count() > MAX_FILE_PLACE || path.chars().any(hidden) {
        return false;
    }
    let mut start = path.chars();
    let drive = start.next().is_some_and(|c| c.is_ascii_alphabetic())
        && start.next() == Some(':')
        && matches!(start.next(), Some('\\' | '/'));
    let rest = start.as_str();
    drive
        && !rest.contains([':', '*', '?', '"', '<', '>', '|'])
        && rest.split(['\\', '/']).all(|part| {
            // Windows drops dots and spaces at a name's end.
            !part.is_empty() && !part.ends_with(['.', ' ']) && !device(part)
        })
}

/// A file that did not get into the draft.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeftOutFile {
    pub name: String,
    pub reason: String,
}

/// How an import stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum ImportState {
    /// The person has not answered yet.
    Asked,
    /// Allowed: the files are being read.
    Reading,
    /// A draft with the audio is in the inbox.
    #[serde(rename_all = "camelCase")]
    Done {
        writer: String,
        imported: Vec<String>,
        left_out: Vec<LeftOutFile>,
    },
    /// The person said no, or did not answer in time.
    Refused {
        reason: String,
    },
    Failed {
        reason: String,
    },
}

/// [`IMPORT_AUDIO`]'s and [`IMPORT_STATUS`]'s answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImportAnswer {
    pub request: u32,
    #[serde(flatten)]
    pub state: ImportState,
}

/// What the server reads and writes: the app's songs.
pub trait Backend {
    fn list_songs(&mut self) -> Result<Vec<SongInfo>, String>;
    fn read_song(&mut self, song: &str) -> Result<SongRead, String>;
    /// Writes `draft` as a new AI layer of `client`'s; also gives the
    /// song's title (for the access log).
    fn write_draft(
        &mut self,
        client: &str,
        draft: &DraftRequest,
    ) -> Result<(DraftWritten, String), String>;
    /// Whether the app can ask the person about audio files now.
    fn takes_imports(&self) -> bool {
        false
    }
    /// Asks the person about `request` (checked) and waits a while. The app
    /// keeps its own log of what was asked and what came of it.
    fn import_audio(
        &mut self,
        _client: &str,
        _request: &ImportRequest,
    ) -> Result<ImportAnswer, String> {
        Err("not supported".into())
    }
    /// Waits a while for that request to end.
    fn import_status(&mut self, _request: u32) -> Result<ImportAnswer, String> {
        Err("not supported".into())
    }
}

/// A song text's title (`{title: …}`), empty without one.
pub fn title_of(text: &str) -> String {
    text.lines()
        .filter_map(crate::syntax::parse_directive)
        .find(|d| d.name == "title" || d.name == "t")
        .and_then(|d| d.value)
        .unwrap_or_default()
}

/// What a message did, for the app's access log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Activity {
    /// `initialize`: the client's name and version.
    Connected {
        client: String,
        version: String,
    },
    ListedSongs,
    ReadSong {
        song: String,
        title: String,
    },
    WroteDraft {
        song: String,
        song_title: String,
        /// The draft's own title.
        title: String,
        blocks: usize,
    },
    /// A tool that failed, with the reason.
    Failed {
        tool: String,
        reason: String,
    },
}

/// [`handle`]'s answer.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    /// The JSON-RPC response (`None` for a notification).
    pub reply: Option<Value>,
    pub activity: Option<Activity>,
}

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// The answer to a body that is not JSON.
pub fn parse_error() -> Value {
    error(Value::Null, PARSE_ERROR, "parse error")
}

/// An error answer to `message` (when it has an id) for a server that
/// cannot serve it now, e.g. the stdio bridge with the app not running.
pub fn unavailable(message: &Value, reason: &str) -> Option<Value> {
    let id = message.get("id")?.clone();
    message.get("method")?;
    Some(error(id, -32000, reason))
}

fn import_tools() -> [Value; 2] {
    [
        json!({
            "name": IMPORT_AUDIO,
            "title": "Import audio files",
            "description": format!(
                "Puts audio files of this PC (WAV, AIFF, FLAC, MP3, Ogg Vorbis, M4A/AAC) into a \
                 song, all beginning at the same place, each on a new audio track. The person is \
                 asked in the app first and nothing is read before they allow it, so give all \
                 files that belong together in ONE call. The result is a draft in their inbox, \
                 like write_draft's. The answer's state: asked / reading = not over yet, call \
                 {IMPORT_STATUS} with its request; done = the draft is there (leftOut = files \
                 that could not be used); refused = the person said no: do not ask again unless \
                 they tell you to; failed = see the reason."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "song": { "type": "string", "description": "The song id from list_songs." },
                    "files": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 1,
                        "maxItems": MAX_IMPORT_FILES,
                        "description": "Absolute paths on this PC, e.g. C:\\Music\\vocal.wav.",
                    },
                    "section": {
                        "type": "string",
                        "description": "A chart section's label: bar counts from its first bar. \
                            Without it, bar counts from the song's first bar.",
                    },
                    "occurrence": {
                        "type": "integer", "minimum": 1,
                        "description": "Which of the sections with that label (default 1).",
                    },
                    "bar": { "type": "integer", "minimum": 1, "description": "Default 1." },
                    "beat": { "type": "integer", "minimum": 1, "description": "Default 1." },
                    "track": {
                        "type": "string",
                        "description": "The id of an audio track of the song to put ONE file on, \
                            instead of a new track.",
                    },
                    "title": {
                        "type": "string",
                        "description": "One line (at most 100 characters) saying what this draft \
                            is, in the language of the song.",
                    },
                },
                "required": ["song", "files", "title"],
                "additionalProperties": false,
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false },
        }),
        json!({
            "name": IMPORT_STATUS,
            "title": "Wait for an import",
            "description": format!(
                "Waits up to a minute for an {IMPORT_AUDIO} request and says how it stands. While \
                 the state is asked or reading, call it again."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "request": { "type": "integer", "description": "The request from import_audio." },
                },
                "required": ["request"],
                "additionalProperties": false,
            },
            "annotations": { "readOnlyHint": true },
        }),
    ]
}

fn tools(imports: bool) -> Value {
    let mut tools = song_tools();
    if imports && let Some(list) = tools.as_array_mut() {
        list.extend(import_tools());
    }
    tools
}

fn song_tools() -> Value {
    json!([
        {
            "name": LIST_SONGS,
            "title": "List songs",
            "description": "Lists the songs in the band-sheets (ICE) sync folder: id, title, and \
                whether it is a rough sketch.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true },
        },
        {
            "name": READ_SONG,
            "title": "Read a song",
            "description": format!(
                "Reads a song's current text (its mainline) and the revision it is at. \
                 Pass that revision to write_draft.\n\n{FORMAT_GUIDE}"
            ),
            "inputSchema": {
                "type": "object",
                "properties": { "song": { "type": "string", "description": "The song id from list_songs." } },
                "required": ["song"],
                "additionalProperties": false,
            },
            "annotations": { "readOnlyHint": true },
        },
        {
            "name": WRITE_DRAFT,
            "title": "Write a draft",
            "description": "Proposes a new version of a song: give the WHOLE song text as you \
                want it, changed from the text read_song returned. The blocks you changed \
                become a draft in the person's inbox, where they adopt or decline it; the \
                song itself does not change. Each call is one draft, so call it once per \
                alternative (e.g. three bass lines = three calls). If the song changed since \
                you read it, the call fails: read it again.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "song": { "type": "string", "description": "The song id." },
                    "revision": { "type": "string", "description": "The revision read_song returned." },
                    "text": { "type": "string", "description": "The whole song text with your changes." },
                    "title": {
                        "type": "string",
                        "description": "One line (at most 100 characters) saying what this draft is, \
                            in the language of the song, e.g. 「サビのベース 案1」.",
                    },
                },
                "required": ["song", "revision", "text", "title"],
                "additionalProperties": false,
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false },
        },
    ])
}

fn tool_text(value: &impl Serialize) -> Value {
    let structured = serde_json::to_value(value).expect("serializes");
    let text = serde_json::to_string_pretty(&structured).expect("serializes");
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": structured,
        "isError": false,
    })
}

fn tool_error(reason: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": reason }], "isError": true })
}

fn str_arg<'a>(args: &'a Value, name: &str) -> Result<&'a str, String> {
    args.get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing argument {name:?}"))
}

/// Runs one tool. `Err` = the tool failed (the AI is told why).
fn call(
    name: &str,
    args: &Value,
    client: &str,
    backend: &mut impl Backend,
) -> Result<(Value, Option<Activity>), String> {
    match name {
        LIST_SONGS => {
            let songs = backend.list_songs()?;
            Ok((
                tool_text(&json!({ "songs": songs })),
                Some(Activity::ListedSongs),
            ))
        }
        READ_SONG => {
            let song = str_arg(args, "song")?;
            let read = backend.read_song(song)?;
            let activity = Activity::ReadSong {
                song: read.id.clone(),
                title: read.title.clone(),
            };
            Ok((tool_text(&read), Some(activity)))
        }
        WRITE_DRAFT => {
            let draft: DraftRequest =
                serde_json::from_value(args.clone()).map_err(|e| format!("arguments: {e}"))?;
            let (written, song_title) = backend.write_draft(client, &draft)?;
            let activity = Activity::WroteDraft {
                song: draft.song.clone(),
                song_title,
                title: draft.title.clone(),
                blocks: written.blocks.len(),
            };
            Ok((tool_text(&written), Some(activity)))
        }
        IMPORT_AUDIO => {
            let request: ImportRequest =
                serde_json::from_value(args.clone()).map_err(|e| format!("arguments: {e}"))?;
            request.check()?;
            Ok((tool_text(&backend.import_audio(client, &request)?), None))
        }
        IMPORT_STATUS => {
            let request = args
                .get("request")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or("missing argument \"request\"")?;
            Ok((tool_text(&backend.import_status(request)?), None))
        }
        _ => unreachable!("checked by the caller"),
    }
}

/// Answers one JSON-RPC message from `client` (the name it gave at
/// `initialize`, or empty).
pub fn handle(message: &Value, client: &str, backend: &mut impl Backend) -> Answer {
    let none = Answer {
        reply: None,
        activity: None,
    };
    let Some(object) = message.as_object() else {
        return Answer {
            reply: Some(error(
                Value::Null,
                INVALID_REQUEST,
                "not a JSON-RPC message",
            )),
            activity: None,
        };
    };
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return none; // the client's answer to a request of ours (we send none)
    };
    let Some(id) = object.get("id").cloned() else {
        return none; // a notification
    };
    let params = object.get("params").cloned().unwrap_or(json!({}));
    let reply = |value: Value| Answer {
        reply: Some(value),
        activity: None,
    };
    match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str);
            let version = asked
                .filter(|v| PROTOCOL_VERSIONS.contains(v))
                .unwrap_or(PROTOCOL_VERSIONS[0]);
            let info = params.get("clientInfo");
            let name = info
                .and_then(|i| i.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let client_version = info
                .and_then(|i| i.get("version"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Answer {
                reply: Some(result(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": {
                            "name": SERVER_NAME,
                            "title": "band-sheets (ICE)",
                            "version": env!("CARGO_PKG_VERSION"),
                        },
                        "instructions": format!(
                            "band-sheets keeps a band's songs (chords, lyrics, melody, drums). \
                             Use list_songs, then read_song; propose changes with write_draft. \
                             Drafts go to the person's inbox; nothing is changed without them.\n\n\
                             {FORMAT_GUIDE}"
                        ),
                    }),
                )),
                activity: Some(Activity::Connected {
                    client: name.to_string(),
                    version: client_version.to_string(),
                }),
            }
        }
        "ping" => reply(result(id, json!({}))),
        "tools/list" => reply(result(
            id,
            json!({ "tools": tools(backend.takes_imports()) }),
        )),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return reply(error(id, INVALID_PARAMS, "missing tool name"));
            };
            let known = [LIST_SONGS, READ_SONG, WRITE_DRAFT].contains(&name)
                || ([IMPORT_AUDIO, IMPORT_STATUS].contains(&name) && backend.takes_imports());
            if !known {
                return reply(error(id, INVALID_PARAMS, &format!("unknown tool {name:?}")));
            }
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match call(name, &args, client, backend) {
                Ok((value, activity)) => Answer {
                    reply: Some(result(id, value)),
                    activity,
                },
                Err(reason) => Answer {
                    reply: Some(result(id, tool_error(&reason))),
                    activity: Some(Activity::Failed {
                        tool: name.to_string(),
                        reason,
                    }),
                },
            }
        }
        _ => reply(error(
            id,
            METHOD_NOT_FOUND,
            &format!("method {method:?} not found"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project::{BlockChange, ChangeKind};

    #[derive(Default)]
    struct Fake {
        drafts: Vec<(String, DraftRequest)>,
        takes_imports: bool,
        imports: Vec<ImportRequest>,
    }

    impl Backend for Fake {
        fn list_songs(&mut self) -> Result<Vec<SongInfo>, String> {
            Ok(vec![SongInfo {
                id: "s1".into(),
                title: "曲A".into(),
                sketch: false,
            }])
        }
        fn read_song(&mut self, song: &str) -> Result<SongRead, String> {
            if song != "s1" {
                return Err(format!("no song {song:?}"));
            }
            Ok(SongRead {
                id: "s1".into(),
                title: "曲A".into(),
                revision: "r1".into(),
                text: "{title: 曲A}\n".into(),
            })
        }
        fn write_draft(
            &mut self,
            client: &str,
            draft: &DraftRequest,
        ) -> Result<(DraftWritten, String), String> {
            self.drafts.push((client.into(), draft.clone()));
            let written = DraftWritten {
                writer: "d1.ai-1".into(),
                blocks: vec![BlockChange {
                    id: "b".into(),
                    kind: ChangeKind::Changed,
                    text: Some("x".into()),
                }],
            };
            Ok((written, "曲A".into()))
        }
        fn takes_imports(&self) -> bool {
            self.takes_imports
        }
        fn import_audio(
            &mut self,
            _client: &str,
            request: &ImportRequest,
        ) -> Result<ImportAnswer, String> {
            self.imports.push(request.clone());
            Ok(ImportAnswer {
                request: 4,
                state: ImportState::Asked,
            })
        }
        fn import_status(&mut self, request: u32) -> Result<ImportAnswer, String> {
            let state = ImportState::Done {
                writer: "d1.ai-1".into(),
                imported: vec!["a.wav".into()],
                left_out: vec![],
            };
            Ok(ImportAnswer { request, state })
        }
    }

    fn request(method: &str, params: Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": 7, "method": method, "params": params })
    }

    #[test]
    fn initialize_agrees_on_a_version_and_names_the_client() {
        let mut fake = Fake::default();
        let msg = request(
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "claude-code", "version": "2.1" },
            }),
        );
        let answer = handle(&msg, "", &mut fake);
        let reply = answer.reply.unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(reply["result"]["serverInfo"]["name"], SERVER_NAME);
        assert_eq!(
            answer.activity,
            Some(Activity::Connected {
                client: "claude-code".into(),
                version: "2.1".into()
            })
        );
        // A version we do not know: our newest.
        let msg = request("initialize", json!({ "protocolVersion": "1999-01-01" }));
        let reply = handle(&msg, "", &mut fake).reply.unwrap();
        assert_eq!(reply["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
    }

    #[test]
    fn notifications_and_answers_get_no_reply() {
        let mut fake = Fake::default();
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert_eq!(handle(&note, "", &mut fake).reply, None);
        let answer = json!({ "jsonrpc": "2.0", "id": 1, "result": {} });
        assert_eq!(handle(&answer, "", &mut fake).reply, None);
        let reply = handle(&json!([1, 2]), "", &mut fake).reply.unwrap();
        assert_eq!(reply["error"]["code"], INVALID_REQUEST);
        let reply = handle(&request("resources/list", json!({})), "", &mut fake)
            .reply
            .unwrap();
        assert_eq!(reply["error"]["code"], METHOD_NOT_FOUND);
        let reply = handle(&request("ping", json!({})), "", &mut fake)
            .reply
            .unwrap();
        assert_eq!(reply["result"], json!({}));
    }

    #[test]
    fn tools_are_listed_and_called() {
        let mut fake = Fake::default();
        let reply = handle(&request("tools/list", json!({})), "", &mut fake)
            .reply
            .unwrap();
        let names: Vec<&str> = reply["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, [LIST_SONGS, READ_SONG, WRITE_DRAFT]);

        let call = |name: &str, args: Value| {
            request("tools/call", json!({ "name": name, "arguments": args }))
        };
        let answer = handle(&call(LIST_SONGS, json!({})), "c", &mut fake);
        let result = &answer.reply.unwrap()["result"];
        assert_eq!(result["isError"], false);
        assert_eq!(result["structuredContent"]["songs"][0]["id"], "s1");
        assert_eq!(answer.activity, Some(Activity::ListedSongs));

        let answer = handle(&call(READ_SONG, json!({ "song": "s1" })), "c", &mut fake);
        let result = &answer.reply.unwrap()["result"];
        assert_eq!(result["structuredContent"]["revision"], "r1");

        let args = json!({ "song": "s1", "revision": "r1", "text": "t", "title": "案1" });
        let answer = handle(&call(WRITE_DRAFT, args), "gemini-cli", &mut fake);
        assert_eq!(
            answer.reply.unwrap()["result"]["structuredContent"]["writer"],
            "d1.ai-1"
        );
        assert_eq!(fake.drafts[0].0, "gemini-cli");
        assert_eq!(fake.drafts[0].1.title, "案1");
        assert_eq!(
            answer.activity,
            Some(Activity::WroteDraft {
                song: "s1".into(),
                song_title: "曲A".into(),
                title: "案1".into(),
                blocks: 1
            })
        );
    }

    #[test]
    fn a_failing_tool_tells_the_ai_why() {
        let mut fake = Fake::default();
        let msg = request(
            "tools/call",
            json!({ "name": READ_SONG, "arguments": { "song": "nope" } }),
        );
        let answer = handle(&msg, "", &mut fake);
        let result = &answer.reply.unwrap()["result"];
        assert_eq!(result["isError"], true);
        assert!(
            result["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("nope")
        );
        // Missing arguments are a tool failure too.
        let msg = request(
            "tools/call",
            json!({ "name": WRITE_DRAFT, "arguments": { "song": "s1" } }),
        );
        assert_eq!(
            handle(&msg, "", &mut fake).reply.unwrap()["result"]["isError"],
            true
        );
        // An unknown tool is a protocol error.
        let msg = request("tools/call", json!({ "name": "delete_everything" }));
        let reply = handle(&msg, "", &mut fake).reply.unwrap();
        assert_eq!(reply["error"]["code"], INVALID_PARAMS);
    }

    fn tool(fake: &mut Fake, name: &str, args: Value) -> Answer {
        let params = json!({ "name": name, "arguments": args });
        handle(&request("tools/call", params), "ai", fake)
    }

    #[test]
    fn audio_files_are_asked_for_only_when_the_app_can_ask() {
        let mut fake = Fake::default();
        let args = json!({ "song": "s1", "files": ["C:\\Music\\a.wav"], "title": "歌" });
        let count = |fake: &mut Fake| {
            let reply = handle(&request("tools/list", json!({})), "", fake).reply;
            reply.unwrap()["result"]["tools"].as_array().unwrap().len()
        };
        assert_eq!(count(&mut fake), 3);
        let reply = tool(&mut fake, IMPORT_AUDIO, args.clone()).reply.unwrap();
        assert_eq!(reply["error"]["code"], INVALID_PARAMS);

        fake.takes_imports = true;
        assert_eq!(count(&mut fake), 5);
        let answer = tool(&mut fake, IMPORT_AUDIO, args);
        // The app logs it itself.
        assert_eq!(answer.activity, None);
        let said = &answer.reply.unwrap()["result"]["structuredContent"];
        assert_eq!(*said, json!({ "request": 4, "state": "asked" }));
        let asked = &fake.imports[0];
        assert_eq!((asked.occurrence, asked.bar, asked.beat), (1, 1, 1));
        let reply = tool(&mut fake, IMPORT_STATUS, json!({ "request": 4 })).reply;
        let said = &reply.unwrap()["result"]["structuredContent"];
        assert_eq!(said["state"], "done");
        assert_eq!(said["leftOut"], json!([]));

        for wrong in [
            json!({ "song": "s1", "files": [], "title": "歌" }),
            json!({ "song": "s1", "files": ["a.wav"], "title": "歌" }),
            json!({ "song": "s1", "files": ["C:\\a.wav", "C:\\a.wav"], "title": "歌" }),
            json!({ "song": "s1", "files": ["C:\\a.wav", "C:\\b.wav"], "track": "a1", "title": "歌" }),
            json!({ "song": "s1", "files": ["C:\\a.wav"], "bar": 0, "title": "歌" }),
            json!({ "song": "s1", "files": ["C:\\a.wav"], "title": "" }),
            json!({ "song": "s1", "files": ["C:\\a.wav"], "title": "歌", "place": 3 }),
        ] {
            let reply = tool(&mut fake, IMPORT_AUDIO, wrong.clone()).reply.unwrap();
            assert_eq!(reply["result"]["isError"], true, "{wrong}");
        }
        assert_eq!(fake.imports.len(), 1);
    }

    #[test]
    fn a_file_is_named_plainly() {
        for good in [
            r"C:\Music\ギター ソロ 🎸.wav",
            "d:/stems/v1.2/bass.flac",
            r"C:\.hidden\a",
            r"C:\Console\com10.wav",
        ] {
            assert!(local_file(good), "{good}");
        }
        for bad in [
            "",
            "a.wav",
            r"\music\a.wav",
            r"C:a.wav",
            r"C:\",
            r"\\server\share\a.wav",
            r"\\?\C:\a.wav",
            "/etc/passwd",
            r"C:\Music\..\secret.wav",
            r"C:\Music\.\a.wav",
            r"C:\Music\\a.wav",
            r"C:\a.wav:stream",
            r"C:\a.wav.",
            r"C:\Music\con.wav",
            r"C:\COM¹ .x.wav",
            r"C:\nul\a.wav",
            "C:\\a\u{202E}vaw.exe",
            "C:\\a\n.wav",
            "C:\\a\u{200B}.wav",
        ] {
            assert!(!local_file(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_title_is_read_from_the_text() {
        assert_eq!(title_of("{key: C}\n{title: 聖者の行進}\n"), "聖者の行進");
        assert_eq!(title_of("{t:  短く }"), "短く");
        assert_eq!(title_of("[C]no title"), "");
    }

    #[test]
    fn the_bridge_answers_requests_only_when_the_app_is_away() {
        let msg = request("tools/list", json!({}));
        let reply = unavailable(&msg, "start the app").unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["error"]["message"], "start the app");
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert_eq!(unavailable(&note, "x"), None);
    }
}
