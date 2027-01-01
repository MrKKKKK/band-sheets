//! The audio engine as the app sees it (D4 spike, #226): `ice-engine.exe`
//! (the `engine/` crate, a Tauri sidecar next to this exe) run as a child
//! process and driven over its stdin / stdout with JSON-RPC, one message
//! per line.
//!
//! - It starts when first needed (`engine_start`, the settings' audio page)
//!   and ends with the app: the app's end closes the pipe, and the engine
//!   exits on that.
//! - A crash (the pipe closes without `engine.shutdown`) or silence (no
//!   line for [`SILENCE_LIMIT`]: the engine sends meters 30 times a second,
//!   so it hangs or is dying) leaves the app as it was: pending calls fail,
//!   the state says what happened, and the engine starts again by itself up
//!   to [`RESTARTS_PER_MINUTE`] times a minute, then waits for 「再起動」.
//!   Silence matters even for a crash: inside the app, Windows Error
//!   Reporting holds a crashed engine for ~2.5 s (the pipe closes only
//!   then), while from a console it ends in ~0.1 s. The old process is
//!   waited for on its own thread (its exit code is shown when it comes)
//!   and killed after [`REAP_LIMIT`]. A restarted engine gets the tempo,
//!   the projects and the master gain back; the transport stays stopped, so
//!   nothing starts sounding by itself.
//! - `engine.meters` notifications (30 a second) are kept as the latest
//!   value; the page reads them with `engine_status`. `engine.device` (the
//!   engine reopened a lost output by itself) replaces `hello`.
//! - Audio settings (D5-1, #231): output / input / sample rate / buffer,
//!   this installation's, in `audio.json` in the app config folder (written
//!   through a temp name). The engine starts with them (`--audio`), and
//!   `engine_set_audio` saves them and reopens the output (`audio.open`).
//! - Clips (D6-2, docs/recording-design.md §2): the page sends `clip.set`
//!   with `blob` (the blob's name); [`clip_path`] turns it into the file's
//!   path in the sync root, or answers `{waiting: true}` while the file has
//!   not come (the page sends it again later). The engine reads the file
//!   before it answers, so `clip.set` waits up to [`CLIP_TIMEOUT`], also
//!   when a restarted engine gets its clips back.
//! - Recording (D6-2, docs/recording-design.md §4; several takes at once:
//!   #303, docs/multitrack-recording-design.md §3): `engine_record_start`
//!   has the engine write the takes to `takes/` in the app's local data
//!   folder (never the sync root), `engine_record_stop` stops them and makes
//!   each a blob in the sync root (`put_blob_file`), removing a take only
//!   once that worked. A crash forgets the recording; the restarted engine
//!   does not record again (the takes' files stay in `takes/`).
//! - Plugins' faults (D7-3b, docs/mix-design.md §3): the engine marks each
//!   call into a plugin in shared memory made here (`--crumbs`), so after a
//!   crash the crumbs say which insert it was (by the number given with
//!   each insert in `insert.set`, `crumb`). An insert that took the engine down twice within a
//!   minute is stopped (left out of `insert.set`, answered `crashed`; a
//!   project removed forgets its own); an
//!   engine that dies while it is given everything back starts again
//!   without plugins. Both last until 「再起動」. An audio thread stuck in a
//!   plugin sends meters whose `callbacks` no longer grow: after
//!   [`SILENCE_LIMIT`] the engine is killed and treated as crashed.
//! - Peaks (D6-3, docs/arrange-design.md §2): `engine_peaks(blob)` asks the
//!   engine for a blob's waveform (`clip.peaks` with its path; not one of
//!   [`METHODS`]), `{waiting: true}` while the file has not come.
//! - MIDI tracks (D11, docs/midi-design.md §5): the page's `midi.set` names
//!   the track's clips and their `.mid` blobs; [`crate::midi_track`] reads
//!   them into the notes the engine plays, and the answer says the clips
//!   left out (`waiting`, `failed`).
//! - Loudness (D7-4): the page's `loudness.measure` (in [`METHODS`]) waits
//!   up to [`CLIP_TIMEOUT`], as the engine reads every clip of the song.
//! - The next song without a gap (#240, docs/attacca-design.md): the page's
//!   `project.set {standby}` and `transport.next`. A restarted engine gets
//!   back only the song that plays ([`Wanted::went_on`],
//!   [`Wanted::only_current`]): the page prepares the next one again.
//! - SYNCROOM (D8-3, docs/syncroom-design.md, [`crate::send`]):
//!   `engine_set_send(settings, on)` keeps what is sent in `audio.json` and
//!   gives the engine `send.set` with the bridge this PC found (not one of
//!   [`METHODS`]: the page names no path). A restarted engine gets it back;
//!   its crashes count like an insert's (`{kind: "send", insert:
//!   "bridge"}`). `send.talk` is the page's, and never given back: a
//!   restarted engine starts with the microphone shut.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Map, Value, json};
use tauri::{AppHandle, State};

use crate::send::{SendSettings, SendUse};

/// Automatic restarts allowed within a minute before waiting for the user.
pub const RESTARTS_PER_MINUTE: usize = 3;
const RESTART_DELAY: Duration = Duration::from_millis(300);
const CALL_TIMEOUT: Duration = Duration::from_secs(3);
/// `clip.set` answers once the engine has read the file.
pub const CLIP_TIMEOUT: Duration = Duration::from_secs(30);
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// The highest input channel a track may record (the engine's
/// `MAX_INPUT_CHANNEL`).
pub const MAX_INPUT_CHANNEL: u16 = 64;
/// The engine's code for an input that cannot be used.
const INPUT_FAILED: i64 = -32007;
/// No line from a running engine for this long = it hangs or is dying.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(1);
const WATCH_EVERY: Duration = Duration::from_millis(100);
/// How long a dead engine's process may take to end before it is killed.
pub const REAP_LIMIT: Duration = Duration::from_secs(5);

/// What the page may ask of the engine (`engine_call`).
const METHODS: [&str; 27] = [
    "engine.ping",
    "engine.status",
    "transport.play",
    "transport.stop",
    "transport.seek",
    "transport.tempo",
    "transport.loop",
    "transport.click",
    "transport.next",
    "project.set",
    "project.remove",
    "master.gain",
    "test.tone",
    "part.set",
    "part.remove",
    "part.mix",
    "midi.set",
    "midi.remove",
    "clip.set",
    "clip.remove",
    "channel.set",
    "channel.remove",
    "insert.set",
    "insert.editor",
    "loudness.measure",
    "send.talk",
    "debug.crash",
];

/// The clips' memory (`clip.room`), in bytes at the output's rate.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipRoom {
    pub left: u64,
    pub limit: u64,
    pub rate: Option<u32>,
}

/// This installation's audio settings (`audio.json`); `None` = the default.
#[derive(Debug, Clone, Default, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSettings {
    pub output: Option<String>,
    pub input: Option<String>,
    pub sample_rate: Option<u32>,
    pub buffer_frames: Option<u32>,
    /// How the input is opened (#257); the output is always shared.
    #[serde(default)]
    pub input_mode: InputMode,
    /// The loopback's offsets (D6-2, docs/recording-design.md §5.2), one per
    /// output, input, buffer and input mode as chosen here (None = the default). Only
    /// `measure_latency` changes them; `set_audio` keeps them.
    #[serde(default)]
    pub latency_offsets: Vec<LatencyOffset>,
    /// The input channel each song's tracks record (D6-3c,
    /// docs/arrange-design.md §8 5: this installation's, by song id × track
    /// id; none = channel 1). Only `set_track_input` changes them;
    /// `set_audio` keeps them.
    #[serde(default)]
    pub track_inputs: Vec<TrackInput>,
    /// The MIDI instrument each song's MIDI tracks listen to (D11: this
    /// installation's, like `track_inputs`), the one chosen last at the end.
    /// Only `set_track_midi` changes them; `set_audio` keeps them.
    #[serde(default)]
    pub track_midi: Vec<TrackMidi>,
    /// What this PC sends to SYNCROOM (D8-3). Only `set_send` changes it;
    /// `set_audio` keeps it.
    #[serde(default)]
    pub send: SendSettings,
    /// The SYNCROOM bridge's file chosen by hand (D8-4; `None` = the one
    /// found). Only `engine_pick_bridge` changes it; `set_audio` keeps it.
    #[serde(default)]
    pub bridge_path: Option<String>,
}

/// How the engine opens the input (#257, docs/multichannel-input-design.md).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InputMode {
    /// Through Windows' mixer, with other apps.
    #[default]
    Shared,
    /// Alone, with every channel it has.
    Exclusive,
}

/// The input channel (from 1) a song's track records on this installation.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInput {
    pub song: String,
    pub track: String,
    pub channel: u16,
    /// `channel` and the next one, as one stereo take (#303).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stereo: bool,
}

/// The MIDI port a song's MIDI track listens to on this installation.
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMidi {
    pub song: String,
    pub track: String,
    /// The port's name: it may not be there now.
    pub device: String,
    /// It sounds in ICE while played (「弾いた音を ICE で鳴らす」).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub live: bool,
}

/// One take of `engine_record_start` (#303): the input's channels it gets
/// (from 1), one or two.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
pub struct WantedTake {
    pub channels: Vec<u16>,
}

/// How much later a sound comes in than the engine's clocks say, for one
/// setup (ms).
#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencyOffset {
    pub output: Option<String>,
    pub input: Option<String>,
    pub buffer_frames: Option<u32>,
    /// None in an older file = shared, the only one then.
    #[serde(default)]
    pub input_mode: InputMode,
    pub ms: f64,
}

impl LatencyOffset {
    fn is_for(&self, s: &AudioSettings) -> bool {
        self.output == s.output
            && self.input == s.input
            && self.buffer_frames == s.buffer_frames
            && self.input_mode == s.input_mode
    }
}

impl AudioSettings {
    /// The offset measured for the setup chosen now, if any.
    pub fn latency_offset(&self) -> Option<f64> {
        self.latency_offsets
            .iter()
            .find(|o| o.is_for(self))
            .map(|o| o.ms)
    }

    /// Keeps `ms` for the setup chosen now (replacing an older one).
    #[cfg(test)]
    fn set_latency_offset(&mut self, ms: f64) {
        let setup = self.clone();
        self.keep_latency_offset(&setup, ms);
    }

    /// Keeps `ms` for the setup `setup` chooses (replacing an older one).
    fn keep_latency_offset(&mut self, setup: &AudioSettings, ms: f64) {
        let offset = LatencyOffset {
            output: setup.output.clone(),
            input: setup.input.clone(),
            buffer_frames: setup.buffer_frames,
            input_mode: setup.input_mode,
            ms,
        };
        self.latency_offsets.retain(|o| !o.is_for(setup));
        self.latency_offsets.push(offset);
    }

    /// The channel `song`'s `track` records (1 when none is kept); the
    /// page reads `trackInputs` itself.
    #[cfg(test)]
    fn track_input(&self, song: &str, track: &str) -> u16 {
        self.track_inputs
            .iter()
            .find(|t| t.song == song && t.track == track)
            .map_or(1, |t| t.channel)
    }

    /// Keeps `channel` (with the next one: `stereo`) for `song`'s `track`;
    /// channel 1 alone (the default) or `None` is not kept.
    fn keep_track_input(&mut self, song: &str, track: &str, channel: Option<u16>, stereo: bool) {
        self.track_inputs
            .retain(|t| !(t.song == song && t.track == track));
        if let Some(channel) = channel.filter(|&c| c > 1 || stereo) {
            self.track_inputs.push(TrackInput {
                song: song.to_string(),
                track: track.to_string(),
                channel,
                stereo,
            });
        }
    }

    /// Keeps `device` for `song`'s `track` (`None` = no input), as the one
    /// chosen last.
    fn keep_track_midi(
        &mut self,
        song: &str,
        track: &str,
        device: Option<String>,
        live: Option<bool>,
    ) {
        let was = (self.track_midi.iter()).find(|t| t.song == song && t.track == track);
        let live = live.unwrap_or(was.is_some_and(|t| t.live));
        self.track_midi
            .retain(|t| !(t.song == song && t.track == track));
        if let Some(device) = device {
            self.track_midi.push(TrackMidi {
                song: song.to_string(),
                track: track.to_string(),
                device,
                live,
            });
        }
    }

    fn load(file: &Path) -> Self {
        std::fs::read_to_string(file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn save(&self, file: &Path) -> Result<(), String> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = file.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, file).map_err(|e| e.to_string())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineState {
    /// Not started yet.
    Stopped,
    Starting,
    Running,
    /// Died; starting again by itself.
    Restarting,
    /// Died too often (or could not start): waits for 「再起動」.
    Down,
}

/// `engine_status`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub state: EngineState,
    /// The engine's `engine.hello` answer (its output device).
    pub hello: Option<Value>,
    /// The latest `engine.meters` params.
    pub meters: Option<Value>,
    /// Why it last went down (exit code, missing file, …).
    pub last_exit: Option<String>,
    /// Times it went down since the app started.
    pub crashes: u32,
    /// How long the last automatic restart took: from the crash seen
    /// (including the 300 ms wait) to `engine.hello` answered and the
    /// settings sent again.
    pub restart_ms: Option<u64>,
    /// The inserts whose editor is open (`{project, kind, id?, insert}`,
    /// D7-3b): the page saves an insert's state when its editor leaves
    /// this list.
    pub editors: Vec<Value>,
    /// The insert the last crash (or hang) came from, with what it was
    /// doing (`{project, kind, id?, insert, doing}`); none when the crumbs
    /// named no plugin. Until 「再起動」.
    pub crashed_in: Option<Value>,
    /// The inserts stopped for taking the engine down twice in a minute
    /// (`{project, kind, id?, insert}`), until 「再起動」.
    pub stopped: Vec<Value>,
    /// The engine died while it was given everything back, so it runs
    /// without plugins until 「再起動」.
    pub without_plugins: bool,
    /// Whether this PC sends to SYNCROOM (D8-3).
    pub send: SendUse,
}

/// The send turned on: its settings, and the bridge's file and plugin id
/// (none = not found on this PC).
#[derive(Debug, Clone, PartialEq)]
struct SendOn {
    settings: SendSettings,
    bridge: Option<(String, String)>,
}

/// Who the bridge is in the crumbs.
fn bridge_who() -> Value {
    json!({ "kind": "send", "insert": "bridge" })
}

/// What a restarted engine gets back.
#[derive(Debug, Default, Clone)]
struct Wanted {
    tempo: Option<Map<String, Value>>,
    click: Option<Map<String, Value>>,
    loop_bars: Option<Map<String, Value>>,
    projects: BTreeMap<String, Map<String, Value>>,
    /// `part.set` params by (project, part id), with the mix of later
    /// `part.mix` calls folded in.
    parts: BTreeMap<(String, String), Map<String, Value>>,
    /// `midi.set` params (as notes) by (project, track id).
    midi: BTreeMap<(String, String), Map<String, Value>>,
    /// `clip.set` params (with the path) by (project, clip id).
    clips: BTreeMap<(String, String), Map<String, Value>>,
    /// `channel.set` params by (project, kind, id), later calls folded in
    /// (their `sends` replace the earlier ones, as in the engine).
    channels: BTreeMap<(String, String, String), Map<String, Value>>,
    /// `insert.set` params as the engine took them (with the paths) by
    /// (project, kind, id; "" for the master).
    inserts: BTreeMap<(String, String, String), Map<String, Value>>,
    master: Option<Map<String, Value>>,
    /// The projects whose song ended when the next one took over (#240).
    ended: BTreeSet<String>,
}

impl Wanted {
    /// Forgets a project and all it has.
    fn forget(&mut self, id: &str) {
        self.projects.remove(id);
        self.parts.retain(|(project, _), _| project != id);
        self.midi.retain(|(project, _), _| project != id);
        self.clips.retain(|(project, _), _| project != id);
        self.channels.retain(|(project, _, _), _| project != id);
        self.inserts.retain(|(project, _, _), _| project != id);
        self.ended.remove(id);
    }

    /// Folds a `project.set` in. Only a project that waits has a tempo, and
    /// `standby` is there only for one.
    fn set_project(&mut self, id: String, mut params: Map<String, Value>) {
        let entry = self.projects.entry(id).or_default();
        if params.get("standby") == Some(&Value::Bool(true)) {
            // Beats not given are the engine's default, not the last ones.
            entry.remove("beatsPerBar");
        } else {
            for key in ["standby", "bpm", "beatsPerBar"] {
                params.remove(key);
            }
        }
        entry.extend(params);
    }

    /// Reads the meters' `songs`: once a waiting project plays, its tempo is
    /// the transport's and the others have ended.
    fn went_on(&mut self, meters: &Value) {
        let plays = |id: &str| meters["songs"][id] == "current";
        let Some((id, project)) = self
            .projects
            .iter_mut()
            .find(|(id, p)| p.contains_key("standby") && plays(id))
        else {
            return;
        };
        project.remove("standby");
        let mut tempo = Map::new();
        for key in ["bpm", "beatsPerBar"] {
            tempo.extend(project.remove(key).map(|v| (key.to_string(), v)));
        }
        self.tempo = Some(tempo);
        let id = id.clone();
        let ended = self.projects.keys().filter(|o| **o != id && !plays(o));
        self.ended = ended.cloned().collect();
    }

    /// Forgets the projects that wait or have ended.
    fn only_current(&mut self) {
        let mut gone = std::mem::take(&mut self.ended);
        let waiting = self
            .projects
            .iter()
            .filter(|(_, p)| p.contains_key("standby"));
        gone.extend(waiting.map(|(id, _)| id.clone()));
        for id in gone {
            self.forget(&id);
        }
    }
}

type Pending = mpsc::Sender<Result<Value, String>>;

struct Inner {
    state: EngineState,
    generation: u64,
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    next_id: u64,
    pending: HashMap<u64, Pending>,
    hello: Option<Value>,
    meters: Option<Value>,
    last_exit: Option<String>,
    crashes: u32,
    recent: VecDeque<Instant>,
    restart_ms: Option<u64>,
    /// When the last crash was seen, until the engine runs again.
    crashed_at: Option<Instant>,
    /// Set by a shutdown the app asked for: its exit is no crash.
    stopping: bool,
    wanted: Wanted,
    /// When the running engine last sent a line.
    last_seen: Instant,
    /// The takes being recorded.
    recording: Vec<PathBuf>,
    /// The generation `last_exit` is about (its exit code may come later).
    last_crash: u64,
    /// [`EngineStatus::editors`].
    editors: Vec<Value>,
    /// The number the crumbs name each insert by (its `who` as JSON → the
    /// number, from 1), given with every `insert.set`; never reused.
    crumb_ids: HashMap<String, u32>,
    /// Who each number is.
    crumb_who: HashMap<u32, Value>,
    /// Each insert's crashes of the last minute, by its `who` as JSON.
    insert_crashes: BTreeMap<String, VecDeque<Instant>>,
    crashed_in: Option<Value>,
    stopped: Vec<Value>,
    without_plugins: bool,
    /// The running engine is being given everything back.
    replaying: bool,
    /// The last `callbacks` the meters gave and when it changed.
    callbacks_seen: Option<(u64, Instant)>,
    /// The output is being reopened (`audio.open`): no callbacks then.
    reopening: bool,
    /// The generation killed for a stuck audio thread.
    hung: u64,
    /// None = off. `send_changes` counts what `set_send` changed, so that a
    /// starting engine gets the latest.
    send: Option<SendOn>,
    send_changes: u64,
}

impl Inner {
    /// The number the crumbs name `who` by.
    fn crumb(&mut self, who: Value) -> u32 {
        let next = self.crumb_ids.len() as u32 + 1;
        let crumb = *self.crumb_ids.entry(who.to_string()).or_insert(next);
        self.crumb_who.entry(crumb).or_insert(who);
        crumb
    }

    fn send_use(&self) -> SendUse {
        match &self.send {
            None => SendUse::Off,
            Some(SendOn { bridge: None, .. }) => SendUse::Missing,
            Some(_) if self.without_plugins || self.stopped.contains(&bridge_who()) => {
                SendUse::Crashed
            }
            Some(_) => SendUse::On,
        }
    }

    /// `send.set`'s params for the engine now: no bridge when it is off or
    /// cannot be used.
    fn send_params(&mut self) -> Value {
        let used = self.send_use() == SendUse::On;
        let on = self.send.clone().filter(|_| used);
        match on {
            Some(SendOn {
                settings,
                bridge: Some(bridge),
            }) => settings.params(&bridge, self.crumb(bridge_who())),
            _ => json!({ "plugin": null }),
        }
    }
}

/// The engine process, shared by the commands and its reader threads.
#[derive(Clone)]
pub struct Engine {
    program: PathBuf,
    /// `audio.json`; none in tests that do not keep settings.
    settings_file: Option<PathBuf>,
    /// Where takes are written (`<local data>/takes`); none = no recording.
    takes_dir: Option<PathBuf>,
    inner: Arc<Mutex<Inner>>,
    /// Held while `audio.json` is read, or read, changed and written.
    settings_lock: Arc<Mutex<()>>,
    /// Held through a whole `set_send`: the engine must hear of 「オフ」
    /// after the 「オン」 before it, never the other way round.
    send_lock: Arc<Mutex<()>>,
    /// The crumbs' slots (Windows), made once and kept open, so they
    /// outlive a crashed engine.
    #[cfg(windows)]
    crumbs: Option<Arc<(String, ice_engine::shared::SharedCrumbs)>>,
}

/// The crumbs the engine left: who each names (by the numbers it was
/// given) and what it was doing. Empty slots and unknown numbers are left
/// out.
#[cfg(windows)]
fn crumbs_read(engine: &Engine, who: &HashMap<u32, Value>) -> Vec<Value> {
    let Some(crumbs) = &engine.crumbs else {
        return Vec::new();
    };
    crumbs
        .1
        .crumbs()
        .read_all()
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let mut who = who.get(&c.insert)?.clone();
            who["doing"] = json!(c.doing.name());
            Some(who)
        })
        .collect()
}

#[cfg(not(windows))]
fn crumbs_read(_engine: &Engine, _who: &HashMap<u32, Value>) -> Vec<Value> {
    Vec::new()
}

/// An insert's `who` without what it was doing (the key it is counted by).
fn without_doing(who: &Value) -> Value {
    let mut who = who.clone();
    if let Some(o) = who.as_object_mut() {
        o.remove("doing");
    }
    who
}

/// An engine's error as the page gets it: its message, after `input
/// <reason>: ` when the input could not be used (#257), so that the page can
/// say why in its own words.
fn error_text(error: &Value) -> String {
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("error");
    match error.pointer("/data/reason").and_then(Value::as_str) {
        Some(reason) if error.get("code") == Some(&json!(INPUT_FAILED)) => {
            format!("input {reason}: {message}")
        }
        _ => message.to_string(),
    }
}

fn exit_text(status: Option<std::process::ExitStatus>) -> String {
    match status.and_then(|s| s.code()) {
        Some(0) => "終了しました（コード 0）".into(),
        Some(code) => format!("終了しました（コード 0x{:08X}）", code as u32),
        None => "終了しました".into(),
    }
}

impl Engine {
    pub fn new(
        program: PathBuf,
        settings_file: Option<PathBuf>,
        takes_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            program,
            settings_file,
            takes_dir,
            inner: Arc::new(Mutex::new(Inner {
                state: EngineState::Stopped,
                generation: 0,
                child: None,
                stdin: None,
                next_id: 1,
                pending: HashMap::new(),
                hello: None,
                meters: None,
                last_exit: None,
                crashes: 0,
                recent: VecDeque::new(),
                restart_ms: None,
                crashed_at: None,
                stopping: false,
                wanted: Wanted::default(),
                last_seen: Instant::now(),
                recording: Vec::new(),
                last_crash: 0,
                editors: Vec::new(),
                crumb_ids: HashMap::new(),
                crumb_who: HashMap::new(),
                insert_crashes: BTreeMap::new(),
                crashed_in: None,
                stopped: Vec::new(),
                without_plugins: false,
                replaying: false,
                callbacks_seen: None,
                reopening: false,
                hung: 0,
                send: None,
                send_changes: 0,
            })),
            settings_lock: Arc::default(),
            send_lock: Arc::default(),
            #[cfg(windows)]
            crumbs: {
                // One name per engine of this process (tests make several).
                static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
                let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let name = format!("Local\\ice-engine-crumbs-{}-{n}", std::process::id());
                match ice_engine::shared::SharedCrumbs::create(&name) {
                    Ok(shared) => Some(Arc::new((name, shared))),
                    Err(e) => {
                        log::warn!("ice-engine: {e}");
                        None
                    }
                }
            },
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn status(&self) -> EngineStatus {
        let i = self.lock();
        EngineStatus {
            state: i.state,
            hello: i.hello.clone(),
            meters: i.meters.clone(),
            last_exit: i.last_exit.clone(),
            crashes: i.crashes,
            restart_ms: i.restart_ms,
            editors: i.editors.clone(),
            crashed_in: i.crashed_in.clone(),
            stopped: i.stopped.clone(),
            without_plugins: i.without_plugins,
            send: i.send_use(),
        }
    }

    /// Starts the engine unless it runs (or is starting). Waits for its
    /// `engine.hello`.
    pub fn start(&self) -> Result<(), String> {
        {
            let mut i = self.lock();
            match i.state {
                EngineState::Running | EngineState::Starting | EngineState::Restarting => {
                    return Ok(());
                }
                _ => {
                    i.state = EngineState::Starting;
                    i.crashed_at = None;
                }
            }
        }
        self.spawn().inspect_err(|e| {
            let mut i = self.lock();
            i.state = EngineState::Down;
            i.last_exit = Some(e.clone());
        })
    }

    /// 「再起動」: ends a running engine and starts a new one; the crash
    /// count of the last minute starts again.
    pub fn restart(&self) -> Result<(), String> {
        {
            let mut i = self.lock();
            i.recent.clear();
            i.crashed_at = None;
            i.stopping = true;
            i.recording.clear();
            // The old engine's windows go with it (its reader, no longer
            // current, does not clear them).
            i.editors.clear();
            // Every plugin gets another chance.
            i.insert_crashes.clear();
            i.crashed_in = None;
            i.stopped.clear();
            i.without_plugins = false;
            if let Some(mut child) = i.child.take() {
                let _ = child.kill();
                std::thread::spawn(move || child.wait());
            }
            i.state = EngineState::Starting;
        }
        // The old reader sees the pipe close; `stopping` keeps that from
        // counting as a crash, and its generation is no longer current.
        self.spawn()
    }

    fn spawn(&self) -> Result<(), String> {
        let mut command = Command::new(&self.program);
        let audio = serde_json::to_string(&self.audio_settings()).unwrap_or_default();
        command.arg("--audio").arg(audio);
        #[cfg(windows)]
        if let Some(crumbs) = &self.crumbs {
            crumbs.1.crumbs().clear();
            command.arg("--crumbs").arg(&crumbs.0);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|e| {
            format!(
                "エンジン（{}）を起動できません: {e}",
                self.program.display()
            )
        })?;
        let stdout = child.stdout.take().expect("piped");
        let stderr = child.stderr.take().expect("piped");
        let stdin = child.stdin.take().expect("piped");
        let generation = {
            let mut i = self.lock();
            i.generation += 1;
            i.child = Some(child);
            i.stdin = Some(stdin);
            i.stopping = false;
            i.hello = None;
            i.meters = None;
            i.last_seen = Instant::now();
            i.replaying = true;
            i.callbacks_seen = None;
            i.generation
        };
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("ice-engine: {line}");
            }
        });
        let engine = self.clone();
        std::thread::spawn(move || engine.read(generation, stdout));
        let engine = self.clone();
        std::thread::spawn(move || engine.watch(generation));

        // This engine died meanwhile: `died` has set the state (and maybe a
        // restart), which nothing here may overwrite.
        let gone = || {
            let i = self.lock();
            i.generation != generation || i.child.is_none()
        };
        let hello = match self.request("engine.hello", Value::Object(Map::new()), HELLO_TIMEOUT) {
            Ok(hello) => hello,
            Err(_) if gone() => return Ok(()),
            Err(e) => return Err(e),
        };
        let wanted = {
            let mut i = self.lock();
            i.wanted.only_current();
            i.wanted.clone()
        };
        for (method, params) in wanted
            .tempo
            .map(|p| ("transport.tempo", p))
            .into_iter()
            .chain(wanted.click.map(|p| ("transport.click", p)))
            .chain(wanted.loop_bars.map(|p| ("transport.loop", p)))
            .chain(wanted.projects.into_values().map(|p| ("project.set", p)))
            .chain(wanted.parts.into_values().map(|p| ("part.set", p)))
            .chain(wanted.midi.into_values().map(|p| ("midi.set", p)))
            .chain(wanted.channels.into_values().map(|p| ("channel.set", p)))
            .chain(wanted.master.map(|p| ("master.gain", p)))
        {
            match self.request(method, Value::Object(params), CALL_TIMEOUT) {
                Ok(_) => {}
                Err(_) if gone() => return Ok(()),
                Err(e) => return Err(e),
            }
        }
        // Plugins load slowly; one that fails is in the answer, not an error.
        // None after a death while they were given back; never a stopped one.
        let plugins = !self.lock().without_plugins;
        for mut params in wanted.inserts.into_values().filter(|_| plugins) {
            self.prepare_inserts(&mut params);
            if let Err(e) = self.request("insert.set", Value::Object(params), CLIP_TIMEOUT) {
                if gone() {
                    return Ok(());
                }
                log::warn!("ice-engine: inserts were not given back: {e}");
            }
        }
        // A clip that cannot be read now (its file gone) must not keep the
        // engine down: the page hears of it when it sends the clip again.
        for params in wanted.clips.into_values() {
            if let Err(e) = self.request("clip.set", Value::Object(params), CLIP_TIMEOUT) {
                if gone() {
                    return Ok(());
                }
                log::warn!("ice-engine: a clip was not given back: {e}");
            }
        }
        // The bridge last, and again if it was changed meanwhile.
        let mut given = None;
        loop {
            let params = {
                let mut i = self.lock();
                if i.generation != generation || i.child.is_none() {
                    return Ok(());
                }
                let nothing = given.is_none() && i.send_use() != SendUse::On;
                if nothing || given == Some(i.send_changes) {
                    i.hello = Some(hello);
                    i.state = EngineState::Running;
                    i.replaying = false;
                    if let Some(at) = i.crashed_at.take() {
                        i.restart_ms = Some(at.elapsed().as_millis() as u64);
                    }
                    return Ok(());
                }
                given = Some(i.send_changes);
                i.send_params()
            };
            // How it went is in the meters.
            if let Err(e) = self.request("send.set", params, CLIP_TIMEOUT)
                && !gone()
            {
                log::warn!("ice-engine: the send was not given back: {e}");
            }
        }
    }

    /// The engine's stdout, until it closes.
    fn read(&self, generation: u64, stdout: std::process::ChildStdout) {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let mut i = self.lock();
            if i.generation != generation {
                return;
            }
            i.last_seen = Instant::now();
            if let Some(id) = message.get("id").and_then(Value::as_u64) {
                if let Some(tx) = i.pending.remove(&id) {
                    let answer = match message.get("error") {
                        Some(e) => Err(error_text(e)),
                        None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(answer);
                }
            } else {
                match message.get("method").and_then(Value::as_str) {
                    Some("engine.meters") => {
                        i.meters = message.get("params").cloned();
                        let Inner { meters, wanted, .. } = &mut *i;
                        if let Some(meters) = meters {
                            wanted.went_on(meters);
                        }
                    }
                    Some("engine.device") => i.hello = message.get("params").cloned(),
                    Some("engine.editor") => {
                        if let Some(params) = message.get("params") {
                            let closed = editor_of(params);
                            i.editors.retain(|e| *e != closed);
                        }
                    }
                    _ => {}
                }
            }
        }
        self.died(generation);
    }

    /// Ends a running engine that has said nothing for [`SILENCE_LIMIT`],
    /// or whose audio thread is stuck (its meters' `callbacks` have not
    /// grown for as long: killed, then treated as crashed).
    fn watch(&self, generation: u64) {
        loop {
            std::thread::sleep(WATCH_EVERY);
            {
                let mut i = self.lock();
                if i.generation != generation || i.child.is_none() {
                    return;
                }
                if i.state != EngineState::Running {
                    continue;
                }
                if i.last_seen.elapsed() < SILENCE_LIMIT {
                    if !audio_stuck(&mut i) {
                        continue;
                    }
                    i.hung = generation;
                    if let Some(child) = i.child.as_mut() {
                        let _ = child.kill();
                    }
                }
            }
            self.died(generation);
            return;
        }
    }

    /// The engine of `generation` is gone (its pipe closed) or silent: a
    /// crash unless the app asked for it. Runs once per generation: the
    /// first of the reader and the watchdog takes the child.
    fn died(&self, generation: u64) {
        let restart = {
            let mut i = self.lock();
            if i.generation != generation {
                return;
            }
            let Some(mut child) = i.child.take() else {
                return;
            };
            // Usually it has ended already; never wait here (the lock).
            let status = child.try_wait().ok().flatten();
            if status.is_none() {
                let engine = self.clone();
                std::thread::spawn(move || engine.reap(generation, child));
            }
            i.stdin = None;
            i.recording.clear();
            i.editors.clear();
            let crumbs = crumbs_read(self, &i.crumb_who);
            for (_, tx) in i.pending.drain() {
                let _ = tx.send(Err("the engine stopped".into()));
            }
            i.meters = None;
            if i.stopping {
                i.state = EngineState::Stopped;
                return;
            }
            i.crashes += 1;
            i.crashed_at = Some(Instant::now());
            i.last_crash = generation;
            i.last_exit = Some(match status {
                _ if i.hung == generation => "音の処理が止まったため止めました".into(),
                Some(status) => exit_text(Some(status)),
                None => "応答がなくなりました".into(),
            });
            let now = Instant::now();
            // Dying while everything was given back: no plugins next time.
            if i.replaying {
                i.without_plugins = true;
            }
            i.replaying = false;
            i.crashed_in = crumbs.first().cloned();
            // Both threads may be in one plugin: it counts once.
            let mut named: Vec<Value> = crumbs.iter().map(without_doing).collect();
            named.dedup();
            for who in named {
                let times = i.insert_crashes.entry(who.to_string()).or_default();
                times.push_back(now);
                times.retain(|t| now.duration_since(*t) <= Duration::from_secs(60));
                if times.len() >= 2 && !i.stopped.contains(&who) {
                    i.stopped.push(who);
                }
            }
            i.recent.push_back(now);
            while i
                .recent
                .front()
                .is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60))
            {
                i.recent.pop_front();
            }
            let again = i.recent.len() <= RESTARTS_PER_MINUTE;
            if again {
                i.state = EngineState::Restarting;
            } else {
                i.state = EngineState::Down;
                i.crashed_at = None;
            }
            again
        };
        if restart {
            std::thread::sleep(RESTART_DELAY);
            // 「再起動」 during the wait started one already (it sets
            // `Starting` before it spawns): never start a second.
            {
                let i = self.lock();
                if i.generation != generation || i.state != EngineState::Restarting {
                    return;
                }
            }
            if let Err(e) = self.spawn() {
                let mut i = self.lock();
                i.state = EngineState::Down;
                i.crashed_at = None;
                i.last_exit = Some(e);
            }
        }
    }

    /// Waits for a dead engine's process to end (Windows Error Reporting
    /// may hold a crashed one for seconds), killing it after [`REAP_LIMIT`],
    /// and says how it ended if that is still the last crash.
    fn reap(&self, generation: u64, mut child: Child) {
        let until = Instant::now() + REAP_LIMIT;
        let text = loop {
            match child.try_wait() {
                Ok(Some(status)) => break exit_text(Some(status)),
                Ok(None) if Instant::now() < until => std::thread::sleep(WATCH_EVERY),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break "応答がないため止めました".into();
                }
            }
        };
        let mut i = self.lock();
        if i.last_crash == generation && i.hung != generation {
            i.last_exit = Some(text);
        }
    }

    /// Takes out of `insert.set`'s params the inserts stopped (all of them
    /// while the engine runs without plugins), answering their ids, and
    /// gives the others the number the crumbs name them by.
    fn prepare_inserts(&self, params: &mut Map<String, Value>) -> Vec<String> {
        let mut i = self.lock();
        let i = &mut *i;
        let mut out = Vec::new();
        let channel = channel_who(params);
        if let Some(Value::Array(inserts)) = params.get_mut("inserts") {
            inserts.retain_mut(|insert| {
                let id = insert.get("id").and_then(Value::as_str).unwrap_or_default();
                let mut who = channel.clone();
                who["insert"] = json!(id);
                if i.without_plugins || i.stopped.contains(&who) {
                    out.push(id.to_string());
                    return false;
                }
                insert["crumb"] = json!(i.crumb(who));
                true
            });
        }
        out
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let rx = {
            let mut i = self.lock();
            let id = i.next_id;
            i.next_id += 1;
            let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            let Some(stdin) = i.stdin.as_mut() else {
                return Err("the engine is not running".into());
            };
            if writeln!(stdin, "{line}")
                .and_then(|()| stdin.flush())
                .is_err()
            {
                return Err("the engine is not running".into());
            }
            // It will not answer these.
            if method.starts_with("debug.") {
                return Ok(Value::Null);
            }
            let (tx, rx) = mpsc::channel();
            i.pending.insert(id, tx);
            rx
        };
        rx.recv_timeout(timeout)
            .map_err(|_| format!("the engine did not answer {method}"))?
    }

    /// One of [`METHODS`], remembering what a restarted engine gets back.
    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        if !METHODS.contains(&method) {
            return Err(format!("not allowed: {method}"));
        }
        let mut params = match params {
            Value::Null => Map::new(),
            Value::Object(m) => m,
            _ => return Err("params must be an object".into()),
        };
        // A measurement reads every clip of the song.
        let timeout = if ["clip.set", "insert.set", "loudness.measure"].contains(&method) {
            CLIP_TIMEOUT
        } else {
            CALL_TIMEOUT
        };
        let id = params.get("id").and_then(Value::as_str).map(str::to_string);
        let answer = if method == "insert.set" {
            // Stopped inserts are not sent, but kept for after 「再起動」.
            let mut sent = params.clone();
            let stopped = self.prepare_inserts(&mut sent);
            self.request(method, Value::Object(sent), timeout)
                .map(|mut answer| {
                    if let Some(Value::Array(list)) = answer.get_mut("inserts") {
                        list.extend(
                            stopped
                                .iter()
                                .map(|id| json!({ "id": id, "state": "crashed" })),
                        );
                    }
                    answer
                })
        } else {
            self.request(method, Value::Object(params.clone()), timeout)
        };
        let mut i = self.lock();
        let clip_key = || {
            let project = params.get("project").and_then(Value::as_str);
            Some((project?.to_string(), id.clone()?))
        };
        if method == "clip.set"
            && let Some(key) = clip_key()
        {
            // A clip that failed is gone from the engine too.
            match &answer {
                Ok(_) => i
                    .wanted
                    .clips
                    .entry(key)
                    .or_default()
                    .extend(params.clone()),
                Err(_) => {
                    i.wanted.clips.remove(&key);
                }
            }
        }
        let answer = answer?;
        match (method, id.clone()) {
            ("transport.tempo", _) => i.wanted.tempo = Some(params),
            ("transport.click", _) => i.wanted.click = Some(params),
            ("transport.loop", _) => i.wanted.loop_bars = Some(params),
            ("master.gain", _) => i.wanted.master = Some(params),
            ("project.set", Some(id)) => i.wanted.set_project(id, params),
            ("project.remove", Some(id)) => {
                i.wanted.forget(&id);
                i.editors
                    .retain(|e| e.get("project").and_then(Value::as_str) != Some(&id));
                // Another song may give its inserts the same ids: what this
                // project's did is forgotten.
                let ours = |who: &Value| who.get("project").and_then(Value::as_str) == Some(&id);
                i.stopped.retain(|who| !ours(who));
                i.insert_crashes
                    .retain(|who, _| serde_json::from_str::<Value>(who).is_ok_and(|w| !ours(&w)));
                if i.crashed_in.as_ref().is_some_and(ours) {
                    i.crashed_in = None;
                }
            }
            ("insert.editor", _) => {
                let who = editor_of(&Value::Object(params.clone()));
                i.editors.retain(|e| *e != who);
                if answer.get("open").and_then(Value::as_bool) == Some(true) {
                    i.editors.push(who);
                }
            }
            ("insert.set", _) => {
                let text = |key: &str| {
                    params
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string()
                };
                let kind = text("kind");
                let channel = if kind == "master" {
                    String::new()
                } else {
                    text("id")
                };
                let key = (text("project"), kind, channel);
                let empty = params
                    .get("inserts")
                    .and_then(Value::as_array)
                    .is_none_or(Vec::is_empty);
                if empty {
                    i.wanted.inserts.remove(&key);
                } else {
                    i.wanted.inserts.insert(key, params);
                }
            }
            ("channel.set" | "channel.remove", Some(id)) => {
                let text = |key: &str| {
                    params
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string()
                };
                let key = (text("project"), text("kind"), id);
                if method == "channel.set" {
                    i.wanted.channels.entry(key).or_default().extend(params);
                } else {
                    i.wanted.channels.remove(&key);
                }
            }
            ("midi.set" | "midi.remove", _) => {
                // Only about what sounds now.
                params.remove("keep");
                let text = |key: &str| params.get(key).and_then(Value::as_str);
                let key = (text("project"), text("track"));
                if let (Some(project), Some(track)) = key {
                    let key = (project.to_string(), track.to_string());
                    if method == "midi.set" {
                        i.wanted.midi.entry(key).or_default().extend(params);
                    } else {
                        i.wanted.midi.remove(&key);
                    }
                }
            }
            ("clip.remove", _) => {
                if let Some(key) = clip_key() {
                    i.wanted.clips.remove(&key);
                }
            }
            ("part.set" | "part.remove" | "part.mix", _) => {
                let project = params
                    .get("project")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let key = |id: &str| (project.clone(), id.to_string());
                match (method, id) {
                    ("part.set", Some(id)) => {
                        i.wanted.parts.entry(key(&id)).or_default().extend(params);
                    }
                    ("part.remove", Some(id)) => {
                        i.wanted.parts.remove(&key(&id));
                    }
                    ("part.mix", _) => {
                        let changes = params.get("parts").and_then(Value::as_object);
                        for (id, change) in changes.into_iter().flatten() {
                            if let (Some(part), Some(change)) =
                                (i.wanted.parts.get_mut(&key(id)), change.as_object())
                            {
                                part.extend(change.clone());
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        Ok(answer)
    }

    /// Whether the running engine's MIDI track is as `params` (`midi.set`'s,
    /// as notes) would make it.
    fn has_midi(&self, params: &Map<String, Value>) -> bool {
        let text = |key: &str| Some(params.get(key)?.as_str()?.to_string());
        let (Some(project), Some(track)) = (text("project"), text("track")) else {
            return false;
        };
        let i = self.lock();
        i.state == EngineState::Running
            && i.wanted
                .midi
                .get(&(project, track))
                .is_some_and(|has| params.iter().all(|(k, v)| has.get(k) == Some(v)))
    }

    /// The saved audio settings (the default when none are saved).
    pub fn audio_settings(&self) -> AudioSettings {
        let _held = self.settings_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.read_settings()
    }

    /// [`Self::audio_settings`] for who holds `settings_lock`.
    fn read_settings(&self) -> AudioSettings {
        self.settings_file
            .as_deref()
            .map(AudioSettings::load)
            .unwrap_or_default()
    }

    /// Changes the saved settings one change at a time; the settings as
    /// saved.
    fn change_settings(
        &self,
        change: impl FnOnce(&mut AudioSettings),
    ) -> Result<AudioSettings, String> {
        let _held = self.settings_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut settings = self.read_settings();
        change(&mut settings);
        if let Some(file) = &self.settings_file {
            settings.save(file)?;
        }
        Ok(settings)
    }

    /// Keeps the bridge's file chosen by hand.
    fn set_bridge_path(&self, path: String) -> Result<(), String> {
        self.change_settings(|s| s.bridge_path = Some(path))?;
        Ok(())
    }

    /// Keeps what this PC sends to SYNCROOM, and starts or stops sending it
    /// through `bridge` (the file and id of the plugin found; none = not on
    /// this PC). Answers the engine's `send.set` (`{bridge, talk, error,
    /// latency}`), or `{bridge}` alone: null when off, `missing`, `crashed`,
    /// or `loading` while the engine is not running (it gets it once it is).
    /// `on` = `None` leaves it on or off as it is.
    pub fn set_send(
        &self,
        settings: SendSettings,
        bridge: Option<(String, String)>,
        on: Option<bool>,
    ) -> Result<Value, String> {
        settings.check()?;
        let _held = self.send_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut kept = SendSettings::default();
        self.change_settings(|s| kept = std::mem::replace(&mut s.send, settings.clone()))?;
        let (before, used, told, params) = {
            let mut i = self.lock();
            let had = i.send_use() == SendUse::On;
            let on = on.unwrap_or(i.send.is_some());
            let before = i.send.take();
            i.send = on.then_some(SendOn { settings, bridge });
            i.send_changes += 1;
            let used = i.send_use();
            let running = i.state == EngineState::Running;
            // Nothing to take off, nothing to put on: it need not know.
            let told = running && (had || used == SendUse::On);
            (before, used, told, i.send_params())
        };
        let answer = match told.then(|| self.request("send.set", params, CLIP_TIMEOUT)) {
            None => None,
            Some(Ok(answer)) => Some(answer),
            // It died (it gets it once it is back) or never answered (it
            // may still do it): what was asked for stands.
            Some(Err(e)) if e.starts_with("the engine ") => {
                log::warn!("ice-engine: send.set: {e}");
                None
            }
            // Refused (the latency is being measured): as it was.
            Some(Err(e)) => {
                let mut i = self.lock();
                i.send = before;
                i.send_changes += 1;
                drop(i);
                self.change_settings(|s| s.send = kept)?;
                return Err(e);
            }
        };
        Ok(match used {
            SendUse::Off => json!({ "bridge": null }),
            SendUse::Missing => json!({ "bridge": "missing" }),
            SendUse::Crashed => json!({ "bridge": "crashed" }),
            SendUse::On => answer.unwrap_or_else(|| json!({ "bridge": "loading" })),
        })
    }

    /// Saves `settings` and, when the engine runs, reopens its output with
    /// them (the transport stops there). A failed open keeps the settings:
    /// the engine tries again by itself, and so does the next start.
    pub fn set_audio(&self, settings: AudioSettings) -> Result<(), String> {
        let settings = self.change_settings(|kept| {
            *kept = AudioSettings {
                latency_offsets: std::mem::take(&mut kept.latency_offsets),
                track_inputs: std::mem::take(&mut kept.track_inputs),
                track_midi: std::mem::take(&mut kept.track_midi),
                send: std::mem::take(&mut kept.send),
                bridge_path: kept.bridge_path.take(),
                ..settings
            }
        })?;
        if self.lock().state != EngineState::Running {
            return Ok(());
        }
        let params = serde_json::to_value(&settings).map_err(|e| e.to_string())?;
        // The output stops while it reopens: no stuck audio thread.
        self.lock().reopening = true;
        let opened = self.request("audio.open", params, HELLO_TIMEOUT);
        // A failed open may have closed the old output: its `hello` says so.
        let hello = match &opened {
            Ok(hello) => Ok(hello.clone()),
            Err(_) => self.request("engine.hello", json!({}), CALL_TIMEOUT),
        };
        let mut i = self.lock();
        i.reopening = false;
        i.callbacks_seen = None;
        if let Ok(hello) = hello {
            i.hello = Some(hello);
        }
        opened.map(|_| ())
    }

    /// Keeps the input channel `song`'s `track` records (`None` / 1 = the
    /// first; at most `MAX_INPUT_CHANNEL`, as the engine's `record.start`;
    /// `stereo` = with the next one, #303)
    /// in `audio.json`; the settings as saved.
    pub fn set_track_input(
        &self,
        song: &str,
        track: &str,
        channel: Option<u16>,
        stereo: bool,
    ) -> Result<AudioSettings, String> {
        let last = MAX_INPUT_CHANNEL - u16::from(stereo);
        if channel.is_some_and(|c| c == 0 || c > last) {
            return Err(format!("a channel is 1…{last}"));
        }
        self.change_settings(|s| s.keep_track_input(song, track, channel, stereo))
    }

    /// Keeps the MIDI port `song`'s `track` listens to (`None` = none), and
    /// whether it sounds while played (`None` = as it was), in `audio.json`;
    /// the settings as saved.
    pub fn set_track_midi(
        &self,
        song: &str,
        track: &str,
        device: Option<String>,
        live: Option<bool>,
    ) -> Result<AudioSettings, String> {
        self.change_settings(|s| s.keep_track_midi(song, track, device, live))
    }

    /// Starts recording `takes` (#303: each one or two of the input's
    /// channels, all from the same beat) where the transport is (stopped):
    /// the engine opens the input and counts in. Answers the engine's
    /// `{tick, inputRate, input, inputId, fallback, channelFallback, takes:
    /// [{channels}]}`. With `midi` it may be without takes: then no input
    /// is opened (`{tick, takes: []}`), and only then may it go on over the
    /// loop (`looped`).
    pub fn record_start(
        &self,
        takes: &[WantedTake],
        midi: bool,
        looped: bool,
    ) -> Result<Value, String> {
        let dir = self.takes_dir.as_ref().ok_or("no folder for takes")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        // The counter keeps names apart even if the clock goes back.
        static TAKES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let mut paths = Vec::with_capacity(takes.len());
        let mut wanted = Vec::with_capacity(takes.len());
        for take in takes {
            let n = TAKES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = dir.join(format!("take-{nanos}-{}-{n}.wav", std::process::id()));
            let text = path.to_str().ok_or("the take's path is not UTF-8")?;
            wanted.push(json!({ "path": text, "channels": take.channels }));
            paths.push(path);
        }
        let mut params = json!({ "takes": wanted, "midi": midi, "loop": looped });
        if let Some(ms) = self.audio_settings().latency_offset() {
            params["offsetMs"] = json!(ms);
        }
        // Opening an input can take a moment.
        let answer = self.request("record.start", params, HELLO_TIMEOUT)?;
        self.lock().recording = paths;
        Ok(answer)
    }

    /// Where takes are written.
    pub fn takes_dir(&self) -> Option<&Path> {
        self.takes_dir.as_deref()
    }

    /// The engine's clock less `now` (ns), by the quickest of a few round
    /// trips (a third of a millisecond at most as measured, docs/midi-design.md
    /// §0).
    pub fn clock_offset(&self, now: impl Fn() -> u64) -> Result<i64, String> {
        let mut best: Option<(u64, i64)> = None;
        for _ in 0..10 {
            let before = now();
            let answer = self.request("engine.clock", json!({}), CALL_TIMEOUT)?;
            let after = now();
            let there = answer["ns"].as_u64().ok_or("the engine told no time")?;
            let trip = after.saturating_sub(before);
            if best.is_none_or(|(t, _)| trip < t) {
                best = Some((trip, there as i64 - (before + trip / 2) as i64));
            }
        }
        Ok(best.map_or(0, |(_, offset)| offset))
    }

    /// Where in the song what was heard at `times` was, while it records:
    /// `{len, ticks, lap?}`, null in the count-in.
    pub fn record_ticks(&self, times: &[u64]) -> Result<Value, String> {
        self.request("record.ticks", json!({ "times": times }), CALL_TIMEOUT)
    }

    /// The `midi.set` a MIDI track has: what the page last gave it.
    pub fn midi_params(&self, project: &str, track: &str) -> Option<Map<String, Value>> {
        let i = self.lock();
        let key = (project.to_string(), track.to_string());
        i.wanted.midi.get(&key).cloned()
    }

    /// Gives a MIDI track notes that are not the page's (an overdub's
    /// passes): the ones that sound go on, a restarted engine does not get
    /// them.
    pub fn midi_over(&self, mut params: Map<String, Value>) -> Result<Value, String> {
        params.insert("keep".into(), json!(true));
        self.request("midi.set", Value::Object(params), CALL_TIMEOUT)
    }

    /// A key played now on a MIDI track (D11); `velocity` 0 lets it go.
    /// Nothing when the engine does not run or has no such track.
    pub fn midi_note(&self, project: &str, track: &str, key: u8, velocity: u8) {
        let params =
            json!({ "project": project, "track": track, "key": key, "velocity": velocity });
        let _ = self.request("midi.note", params, CALL_TIMEOUT);
    }

    /// `insert.state` (D7-3b): has the engine write a running insert's state
    /// to a file of its own in the takes' folder, stores it with `put` (→
    /// the blob's name) and removes the file. Answers `{state, bytes}`.
    pub fn insert_state(
        &self,
        mut params: Map<String, Value>,
        put: impl FnOnce(&Path) -> Result<String, String>,
    ) -> Result<Value, String> {
        let dir = self.takes_dir.as_ref().ok_or("no folder for states")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        static STATES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = STATES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = dir.join(format!("state-{nanos}-{}-{n}.bin", std::process::id()));
        let text = path.to_str().ok_or("the state's path is not UTF-8")?;
        params.insert("path".into(), json!(text));
        let answer = self.request("insert.state", Value::Object(params), CLIP_TIMEOUT);
        let stored = answer.and_then(|answer| {
            let state = put(&path)?;
            Ok(json!({ "state": state, "bytes": answer.get("bytes") }))
        });
        let _ = std::fs::remove_file(&path);
        stored
    }

    /// Writes the state of insert `who` as it runs now to `file` (#328),
    /// without counting it as saved; false when it does not run here as
    /// `insert` (`path` and `plugin`) says.
    pub fn live_state(&self, who: &Value, insert: &Map<String, Value>, file: &Path) -> bool {
        let Some(path) = file.to_str() else {
            return false;
        };
        {
            let i = self.lock();
            if i.state != EngineState::Running || i.without_plugins {
                return false;
            }
        }
        let mut params = who.clone();
        params["path"] = json!(path);
        params["keep"] = json!(true);
        // Checked by the engine itself, which knows what runs by now.
        params["of"] = json!({ "path": insert.get("path"), "plugin": insert.get("plugin") });
        self.request("insert.state", params, CLIP_TIMEOUT)
            .inspect_err(|e| log::warn!("export: a plugin's state was not read: {e}"))
            .is_ok()
    }

    /// Stops the recording and stores its takes one by one with `put` (→
    /// the blob's name), removing each take's file once it is stored.
    /// Answers `{rate, in, len, tick, dropped, limited, measured, takes:
    /// [{blob, channels} | {error, path, channels}], error?}` in the order
    /// asked for, or `{cancelled: true, error?}` (stopped during the
    /// count-in). A take that `put` fails for keeps its file (`path`) and
    /// does not hold up the others; the answer's own `error` = why the
    /// engine could not write on, and what it had is stored. `times` = when
    /// something was played on MIDI, on the engine's clock: with a recording
    /// begun with `midi` the answer has `midi: {len, ticks}`.
    pub fn record_stop(
        &self,
        times: &[u64],
        mut put: impl FnMut(&Path) -> Result<String, String>,
    ) -> Result<Value, String> {
        let answer = self.request("record.stop", json!({ "times": times }), CLIP_TIMEOUT);
        self.lock().recording.clear();
        let mut answer = answer?;
        if answer.get("cancelled").and_then(Value::as_bool) == Some(true) {
            return Ok(answer);
        }
        let takes = answer
            .get_mut("takes")
            .and_then(Value::as_array_mut)
            .ok_or("the engine gave no takes")?;
        // All of them first: nothing is stored of an answer that is wrong.
        let paths: Vec<PathBuf> = (takes.iter())
            .map(|t| t.get("path").and_then(Value::as_str).map(PathBuf::from))
            .collect::<Option<_>>()
            .ok_or("the engine gave no path")?;
        let smaller = crate::flac::smaller(&paths, || false);
        for ((take, path), smaller) in takes.iter_mut().zip(paths).zip(&smaller) {
            let channels = take.get("channels").cloned();
            *take = match put(smaller.path()) {
                Ok(blob) => {
                    let _ = std::fs::remove_file(&path);
                    json!({ "blob": blob, "channels": channels })
                }
                Err(e) => {
                    json!({ "error": e, "path": path.to_string_lossy(), "channels": channels })
                }
            };
        }
        Ok(answer)
    }

    /// The loopback measurement (stopped): the engine plays clicks and
    /// finds them in the input. A result that counts is kept for the setup
    /// chosen now: `{offsetMs, spreadMs, found, clicks, input, inputId}`;
    /// one that does not is `{failed: tooFew | unstable | outOfRange |
    /// noInput}`.
    pub fn measure_latency(&self) -> Result<Value, String> {
        // The setup measured is the one chosen when it began.
        let measured = self.audio_settings();
        let answer = match self.request("latency.measure", json!({}), CLIP_TIMEOUT) {
            Ok(answer) => answer,
            Err(e) => {
                // The engine's `MEASURE_FAILED` + the reason.
                return match e.strip_prefix("the latency could not be measured: ") {
                    Some(reason) => Ok(json!({ "failed": reason })),
                    None => Err(e),
                };
            }
        };
        let ms = answer
            .get("offsetMs")
            .and_then(Value::as_f64)
            .ok_or("the engine gave no offset")?;
        self.change_settings(|s| s.keep_latency_offset(&measured, ms))?;
        Ok(answer)
    }

    /// Opens or closes the input for its level (the settings page).
    pub fn monitor_input(&self, on: bool) -> Result<Value, String> {
        self.request("input.monitor", json!({ "on": on }), HELLO_TIMEOUT)
    }

    /// The peaks of the WAV at `path` (`clip.peaks`; the engine reads the
    /// whole file the first time, so it waits up to [`CLIP_TIMEOUT`]).
    pub fn peaks(&self, path: &std::path::Path) -> Result<Value, String> {
        let path = path.to_str().ok_or("the blob's path is not UTF-8")?;
        self.request("clip.peaks", json!({ "path": path }), CLIP_TIMEOUT)
    }

    /// The loudest sample of `len` frames from `start` of the file at `path`
    /// (`clip.level`, D14): `{peak}` in dBFS, null for silence.
    pub fn clip_level(
        &self,
        path: &std::path::Path,
        start: u64,
        len: u64,
    ) -> Result<Value, String> {
        let path = path.to_str().ok_or("the blob's path is not UTF-8")?;
        let params = json!({ "path": path, "in": start, "len": len });
        self.request("clip.level", params, CLIP_TIMEOUT)
    }

    /// What is left for more clips (`clip.room`, D12), once the clips being
    /// read are counted, at the output's rate.
    /// Starts the engine when it does not run.
    pub fn clip_room(&self) -> Result<ClipRoom, String> {
        self.start()?;
        let until = Instant::now() + CLIP_TIMEOUT;
        // One that starts again gets the song's clips back first.
        while matches!(
            self.status().state,
            EngineState::Starting | EngineState::Restarting
        ) && Instant::now() < until
        {
            std::thread::sleep(WATCH_EVERY);
        }
        loop {
            let room = self.request("clip.room", Value::Object(Map::new()), CALL_TIMEOUT)?;
            if room["reading"].as_u64().unwrap_or(0) == 0 || Instant::now() > until {
                let bytes = |key: &str| room[key].as_u64().ok_or("the engine told no room");
                return Ok(ClipRoom {
                    left: bytes("left")?,
                    limit: bytes("limit")?,
                    rate: room["rate"].as_u64().and_then(|r| u32::try_from(r).ok()),
                });
            }
            std::thread::sleep(WATCH_EVERY);
        }
    }

    /// The takes being recorded.
    #[cfg(test)]
    fn recording(&self) -> Vec<PathBuf> {
        self.lock().recording.clone()
    }

    /// The engine's outputs and inputs (`engine.devices`).
    pub fn devices(&self) -> Result<Value, String> {
        self.request("engine.devices", Value::Object(Map::new()), HELLO_TIMEOUT)
    }

    /// Ends the engine (tests; the app's end closes the pipe instead).
    #[cfg(test)]
    pub fn shutdown(&self) {
        self.lock().stopping = true;
        let _ = self.request("engine.shutdown", Value::Object(Map::new()), CALL_TIMEOUT);
    }
}

/// The sidecar next to this exe (Tauri copies `binaries/ice-engine-<triple>`
/// there, and the installer puts it beside the app), with the settings in
/// `config_dir/audio.json` and takes in `local_dir/takes`.
pub fn state(config_dir: Option<PathBuf>, local_dir: Option<PathBuf>) -> Engine {
    let name = if cfg!(windows) {
        "ice-engine.exe"
    } else {
        "ice-engine"
    };
    let program = std::env::current_exe()
        .map(|p| p.with_file_name(name))
        .unwrap_or_else(|_| PathBuf::from(name));
    let takes = local_dir.map(|d| d.join("takes"));
    if let Some(dir) = &takes {
        crate::flac::clean(dir);
    }
    Engine::new(program, config_dir.map(|d| d.join("audio.json")), takes)
}

#[tauri::command(async)]
pub fn engine_start(engine: State<'_, Engine>) -> Result<EngineStatus, String> {
    engine.start()?;
    Ok(engine.status())
}

#[tauri::command(async)]
pub fn engine_restart(engine: State<'_, Engine>) -> Result<EngineStatus, String> {
    engine.restart()?;
    Ok(engine.status())
}

#[tauri::command(async)]
pub fn engine_status(engine: State<'_, Engine>) -> EngineStatus {
    engine.status()
}

#[tauri::command(async)]
pub fn engine_devices(engine: State<'_, Engine>) -> Result<Value, String> {
    engine.devices()
}

#[tauri::command(async)]
pub fn engine_audio_settings(engine: State<'_, Engine>) -> AudioSettings {
    engine.audio_settings()
}

#[tauri::command(async)]
pub fn engine_set_audio(
    engine: State<'_, Engine>,
    settings: AudioSettings,
) -> Result<EngineStatus, String> {
    engine.set_audio(settings)?;
    Ok(engine.status())
}

/// The bridge this PC would use: `{path}` (null = not found).
#[tauri::command(async)]
pub fn engine_send_bridge(
    engine: State<'_, Engine>,
    plugins: State<'_, Arc<crate::plugins::Plugins>>,
) -> Value {
    let picked = engine.audio_settings().bridge_path;
    json!({ "path": plugins.bridge(picked.as_deref()).map(|(path, _)| path) })
}

/// Opens the OS folder picker for the bridge (a `.vst3` is a folder; one
/// that holds it does too) and keeps it once it was found to be the bridge.
/// Answers as [`engine_send_bridge`]; cancelled = no change.
#[tauri::command(async)]
pub fn engine_pick_bridge(
    app: AppHandle,
    engine: State<'_, Engine>,
    plugins: State<'_, Arc<crate::plugins::Plugins>>,
) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title(
            "SYNCROOM のブリッジ（syncroom_vst_bridge2.vst3）か、それが入っているフォルダを選ぶ",
        )
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok());
    if let Some(path) = picked {
        engine.set_bridge_path(plugins.check_bridge(&path.display().to_string())?)?;
    }
    Ok(engine_send_bridge(engine, plugins))
}

/// Keeps what is sent to SYNCROOM and turns it on or off, `None` = as it is
/// ([`Engine::set_send`]).
#[tauri::command(async)]
pub fn engine_set_send(
    engine: State<'_, Engine>,
    plugins: State<'_, Arc<crate::plugins::Plugins>>,
    settings: SendSettings,
    on: Option<bool>,
) -> Result<Value, String> {
    let picked = engine.audio_settings().bridge_path;
    engine.set_send(settings, plugins.bridge(picked.as_deref()), on)
}

/// `clip.set`'s params from the page (`blob` = the blob's name) as the
/// engine takes them (`path`), through `resolve` (the blob's path, `None`
/// while it has not come). `Err(answer)` = answer the page with this
/// (`{waiting: true}`) without calling the engine.
pub fn clip_path(
    mut params: Map<String, Value>,
    resolve: impl FnOnce(&str) -> Result<Option<PathBuf>, String>,
) -> Result<Result<Map<String, Value>, Value>, String> {
    if params.contains_key("path") {
        return Err("clip.set takes blob, not path".into());
    }
    let blob = params
        .remove("blob")
        .and_then(|b| b.as_str().map(str::to_string))
        .ok_or("blob is required")?;
    let Some(path) = resolve(&blob)? else {
        return Ok(Err(json!({ "waiting": true })));
    };
    let path = path.to_str().ok_or("the blob's path is not UTF-8")?;
    params.insert("path".into(), Value::String(path.to_string()));
    Ok(Ok(params))
}

#[tauri::command(async)]
pub fn engine_record_start(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    midi: State<'_, crate::midi::Midi>,
    takes: Vec<WantedTake>,
    midi_tracks: Option<Vec<crate::midi_take::MidiTrackWant>>,
    midi_loop: Option<crate::midi_take::MidiLoop>,
) -> Result<Value, String> {
    if !sync.has_root()? {
        return Err("no sync folder: a take needs one".into());
    }
    let tracks = midi_tracks.unwrap_or_default();
    crate::midi_take::record_start(&engine, &midi, &takes, tracks, midi_loop)
}

/// A running insert's state as a `.state` blob in the sync root (D7-3b):
/// `{project, kind, id?, insert}` → `{state, bytes}`.
#[tauri::command(async)]
pub fn engine_insert_state(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    params: Map<String, Value>,
) -> Result<Value, String> {
    if !sync.has_root()? {
        return Err("no sync folder: a state needs one".into());
    }
    engine.insert_state(params, |file| sync.put_state_file(file))
}

/// Whether the running engine's audio thread is stuck: its meters'
/// `callbacks` have not grown for [`SILENCE_LIMIT`], while it has an output
/// (no `hello.error`, not `outputLost`) that is not being reopened.
fn audio_stuck(i: &mut Inner) -> bool {
    let has_output = i
        .hello
        .as_ref()
        .is_some_and(|h| h.get("error").is_none_or(Value::is_null));
    let callbacks = i
        .meters
        .as_ref()
        .filter(|m| m.get("outputLost") != Some(&json!(true)))
        .and_then(|m| m.get("callbacks"))
        .and_then(Value::as_u64);
    let (Some(callbacks), true, false) = (callbacks, has_output, i.reopening) else {
        i.callbacks_seen = None;
        return false;
    };
    match i.callbacks_seen {
        Some((seen, since)) if seen == callbacks => since.elapsed() >= SILENCE_LIMIT,
        _ => {
            i.callbacks_seen = Some((callbacks, Instant::now()));
            false
        }
    }
}

/// The channel `insert.set`'s params name, as an insert's `who` lacking
/// its `insert`.
pub fn channel_who(params: &Map<String, Value>) -> Value {
    let text = |key: &str| params.get(key).cloned().unwrap_or(Value::Null);
    editor_of(&Value::Object(Map::from_iter([
        ("project".into(), text("project")),
        ("kind".into(), text("kind")),
        ("id".into(), text("id")),
    ])))
}

/// The insert an `insert.editor` call or an `engine.editor` notification
/// names: `{project, kind, id?, insert}` (no id for the master).
fn editor_of(params: &Value) -> Value {
    let mut who = json!({
        "project": params.get("project"),
        "kind": params.get("kind"),
        "insert": params.get("insert"),
    });
    if params.get("kind").and_then(Value::as_str) != Some("master") {
        who["id"] = params.get("id").cloned().unwrap_or(Value::Null);
    }
    who
}

/// The input channel a song's track records (D6-3c; `stereo`: with the next
/// one, #303): kept in `audio.json`.
#[tauri::command(async)]
pub fn engine_set_track_input(
    engine: State<'_, Engine>,
    song: String,
    track: String,
    channel: Option<u16>,
    stereo: Option<bool>,
) -> Result<AudioSettings, String> {
    engine.set_track_input(&song, &track, channel, stereo.unwrap_or(false))
}

/// The MIDI port a song's MIDI track listens to (D11; `None` = none), and
/// whether it sounds while played (`None` = as it was): kept in `audio.json`.
#[tauri::command(async)]
pub fn engine_set_track_midi(
    engine: State<'_, Engine>,
    song: String,
    track: String,
    device: Option<String>,
    live: Option<bool>,
) -> Result<AudioSettings, String> {
    engine.set_track_midi(&song, &track, device, live)
}

#[tauri::command(async)]
pub fn engine_measure_latency(engine: State<'_, Engine>) -> Result<Value, String> {
    engine.measure_latency()
}

#[tauri::command(async)]
pub fn engine_monitor_input(engine: State<'_, Engine>, on: bool) -> Result<Value, String> {
    engine.monitor_input(on)
}

#[tauri::command(async)]
pub fn engine_record_stop(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    midi: State<'_, crate::midi::Midi>,
) -> Result<Value, String> {
    crate::midi_take::record_stop(
        &engine,
        &midi,
        |take| sync.put_blob_file(take),
        |clip| sync.put_midi(clip),
    )
}

/// The waveform peaks of a blob for the arrange view (D6-3): `{rate,
/// frames, every, peaks}` from the engine, or `{waiting: true}` while the
/// file has not come.
#[tauri::command(async)]
pub fn engine_peaks(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    blob: String,
) -> Result<Value, String> {
    match sync.blob_path(&blob)? {
        Some(path) => engine.peaks(&path),
        None => Ok(json!({ "waiting": true })),
    }
}

/// The loudest sample of a clip's range of a blob (「ノーマライズ」, D14):
/// `{peak}` from the engine, or `{waiting: true}` like [`engine_peaks`].
#[tauri::command(async)]
pub fn engine_clip_level(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    blob: String,
    start: u64,
    len: u64,
) -> Result<Value, String> {
    match sync.blob_path(&blob)? {
        Some(path) => engine.clip_level(&path, start, len),
        None => Ok(json!({ "waiting": true })),
    }
}

/// What was played over a MIDI clip added to it (overdub, D11):
/// [`crate::midi_track::merge`]. Needs no engine.
#[tauri::command(async)]
pub fn engine_midi_merge(
    sync: State<'_, crate::sync::Sync>,
    over: crate::midi_track::Over,
    add: String,
    at: u32,
) -> Result<Value, String> {
    let blob = |name: &str| sync.blob_path(name);
    crate::midi_track::merge(&over, &add, at, &blob, |clip| sync.put_midi(clip))
}

/// The notes of the recording that runs, from the `after`th message on (D11);
/// null when none runs.
#[tauri::command(async)]
pub fn engine_recorded_midi(midi: State<'_, crate::midi::Midi>, after: usize) -> Value {
    midi.takes().recorded(after)
}

/// The notes of a MIDI clip's file (D11) for the arrange view: `{notes: [[at,
/// len, key, velocity], …]}` in ticks from the file's start, as played (no
/// kit, no transposing), or `{waiting: true}` while it has not come. Needs
/// no engine.
#[tauri::command(async)]
pub fn engine_midi_notes(
    sync: State<'_, crate::sync::Sync>,
    blob: String,
) -> Result<Value, String> {
    crate::midi_track::notes(&blob, &|name| sync.blob_path(name))
}

/// Why an insert of the page is not given to the engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeftOut {
    /// Given.
    No,
    /// This device lacks its plugin (`missing`).
    Plugin,
    /// Its state blob has not come yet (`waiting`): loaded with its
    /// defaults, its state could be saved over the one its line names.
    State,
}

/// The page's insert ids in order, with why each is left out.
pub type InsertOrder = Vec<(String, LeftOut)>;

/// `insert.set`'s params from the page (each insert's `plugin` as its line
/// names it: `vst3:<class id>` / `clap:<id>`, `state` as a blob name) as
/// the engine takes them (`path` + the plugin's id, `state` as the blob's
/// path), through `find` (the plugins this device found,
/// [`crate::plugins::Plugins::find`]) and `state_path` (the blob's path
/// once it is here, [`crate::sync::Sync::blob_path`]). An insert whose
/// plugin this device lacks, or whose state has not come, is left out:
/// the second value lists the page's ids in order with why
/// ([`insert_answer`]).
pub fn insert_params(
    mut params: Map<String, Value>,
    find: impl Fn(&str) -> Option<(String, String)>,
    state_path: impl Fn(&str) -> Result<Option<PathBuf>, String>,
) -> Result<(Map<String, Value>, InsertOrder), String> {
    let inserts = params
        .remove("inserts")
        .and_then(|v| match v {
            Value::Array(a) => Some(a),
            _ => None,
        })
        .ok_or("inserts is [{id, plugin, bypass?}]")?;
    let mut order = Vec::new();
    let mut found = Vec::new();
    for insert in inserts {
        let Value::Object(mut insert) = insert else {
            return Err("each insert is {id, plugin, bypass?}".into());
        };
        if insert.contains_key("path") {
            return Err("insert.set takes plugin, not path".into());
        }
        let id = insert
            .get("id")
            .and_then(Value::as_str)
            .ok_or("each insert's id is required")?
            .to_string();
        let plugin = insert
            .remove("plugin")
            .and_then(|p| p.as_str().map(str::to_string))
            .ok_or("each insert's plugin is required")?;
        let state = match insert.remove("state") {
            None | Some(Value::Null) => None,
            Some(Value::String(name)) => Some(name),
            Some(_) => return Err("each insert's state is a blob name".into()),
        };
        let Some((path, plugin_id)) = find(&plugin) else {
            order.push((id, LeftOut::Plugin));
            continue;
        };
        if let Some(name) = state {
            let Some(file) = state_path(&name)? else {
                order.push((id, LeftOut::State));
                continue;
            };
            let file = file
                .to_str()
                .ok_or_else(|| format!("{}: not UTF-8", file.display()))?;
            insert.insert("state".into(), Value::String(file.to_string()));
        }
        insert.insert("path".into(), Value::String(path));
        insert.insert("plugin".into(), Value::String(plugin_id));
        found.push(Value::Object(insert));
        order.push((id, LeftOut::No));
    }
    params.insert("inserts".into(), Value::Array(found));
    Ok((params, order))
}

/// The engine's `insert.set` answer with the inserts this device lacks put
/// back in the page's order as `{id, state: "missing"}`.
pub fn insert_answer(answer: Value, order: &[(String, LeftOut)]) -> Value {
    let given: Vec<Value> = answer
        .get("inserts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let inserts: Vec<Value> = order
        .iter()
        .map(|(id, left_out)| {
            match left_out {
                LeftOut::Plugin => return json!({ "id": id, "state": "missing" }),
                LeftOut::State => return json!({ "id": id, "state": "waiting" }),
                LeftOut::No => {}
            }
            given
                .iter()
                .find(|g| g.get("id").and_then(Value::as_str) == Some(id))
                .cloned()
                .unwrap_or_else(|| {
                    // A part not set yet: the engine keeps them for it.
                    let state = if answer.get("waiting") == Some(&json!(true)) {
                        "waiting"
                    } else {
                        "failed"
                    };
                    json!({ "id": id, "state": state })
                })
        })
        .collect();
    let mut answer = answer;
    if let Some(obj) = answer.as_object_mut() {
        obj.insert("inserts".into(), Value::Array(inserts));
    }
    answer
}

#[tauri::command(async)]
pub fn engine_call(
    engine: State<'_, Engine>,
    sync: State<'_, crate::sync::Sync>,
    plugins: State<'_, Arc<crate::plugins::Plugins>>,
    edits: State<'_, crate::midi_edit::Edits>,
    method: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let params = params.unwrap_or(Value::Null);
    if method == "insert.set" {
        let Value::Object(params) = params else {
            return Err("params must be an object".into());
        };
        let (params, order) =
            insert_params(params, |p| plugins.find(p), |name| sync.blob_path(name))?;
        let answer = engine.call(&method, Value::Object(params))?;
        return Ok(insert_answer(answer, &order));
    }
    if method == "midi.set" {
        let Value::Object(params) = params else {
            return Err("params must be an object".into());
        };
        let blob = |name: &str| sync.blob_path(name);
        let track = crate::midi_track::midi_track(&params, &blob, &|id| edits.clip(id))?;
        // Asked again for a file that still has not come: sending the same
        // notes would cut the ones that sound.
        let answer = if engine.has_midi(&track.params) {
            json!({})
        } else {
            let mut params = track.params.clone();
            if track.edited {
                params.insert("keep".into(), json!(true));
            }
            engine.call(&method, Value::Object(params))?
        };
        return Ok(track.answer(answer));
    }
    if method == "clip.set" {
        let Value::Object(params) = params else {
            return Err("params must be an object".into());
        };
        return match clip_path(params, |blob| sync.blob_path(blob))? {
            Ok(params) => engine.call(&method, Value::Object(params)),
            Err(waiting) => Ok(waiting),
        };
    }
    engine.call(&method, params)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The engine `npm run build:engine -w apps/desktop` put in `binaries/`
    /// (tauri-build needs it there anyway).
    pub fn engine() -> Engine {
        engine_with(None)
    }

    pub fn engine_with(settings: Option<PathBuf>) -> Engine {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
        let file = std::fs::read_dir(&dir)
            .expect("run `npm run build:engine -w apps/desktop` first")
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("ice-engine-"))
            })
            .expect("binaries/ice-engine-<triple>");
        Engine::new(
            file,
            settings,
            Some(std::env::temp_dir().join("band-sheets-engine-takes")),
        )
    }

    fn wait_until(engine: &Engine, done: impl Fn(&EngineStatus) -> bool) -> EngineStatus {
        let until = Instant::now() + Duration::from_secs(15);
        loop {
            let status = engine.status();
            if done(&status) {
                return status;
            }
            assert!(Instant::now() < until, "still {status:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_for(engine: &Engine, state: EngineState) -> EngineStatus {
        wait_until(engine, |s| s.state == state)
    }

    #[test]
    fn insert_params_resolve_plugins_and_the_answer_says_which_are_missing() {
        let params = json!({ "project": "song", "kind": "track", "id": "a1", "inserts": [
            { "id": "eq", "plugin": "vst3:ABC", "bypass": true, "state": "x.state" },
            { "id": "gone", "plugin": "clap:org.gone" },
            { "id": "comp", "plugin": "clap:org.comp" },
        ] });
        let Value::Object(params) = params else {
            unreachable!()
        };
        let find = |p: &str| match p {
            "vst3:ABC" => Some(("C:/eq.vst3".to_string(), "ABC".to_string())),
            "clap:org.comp" => Some(("C:/comp.clap".to_string(), "org.comp".to_string())),
            _ => None,
        };
        let here = |name: &str| Ok((name == "x.state").then(|| PathBuf::from("C:/b/x.state")));
        let (engine_params, order) = insert_params(params.clone(), find, here).unwrap();
        assert_eq!(
            Value::Object(engine_params),
            json!({ "project": "song", "kind": "track", "id": "a1", "inserts": [
                { "id": "eq", "path": "C:/eq.vst3", "plugin": "ABC", "bypass": true,
                  "state": "C:/b/x.state" },
                { "id": "comp", "path": "C:/comp.clap", "plugin": "org.comp" },
            ] })
        );
        // A state that has not come leaves its insert out, `waiting`.
        let (coming, coming_order) = insert_params(params.clone(), find, |_| Ok(None)).unwrap();
        assert_eq!(coming["inserts"].as_array().unwrap().len(), 1);
        let answer = insert_answer(
            json!({ "inserts": [{ "id": "comp", "state": "running" }] }),
            &coming_order,
        );
        assert_eq!(
            answer["inserts"][0],
            json!({ "id": "eq", "state": "waiting" })
        );
        let answer = insert_answer(
            json!({ "inserts": [
                { "id": "eq", "state": "bypassed" },
                { "id": "comp", "state": "failed", "error": "no" },
            ] }),
            &order,
        );
        assert_eq!(
            answer["inserts"],
            json!([
                { "id": "eq", "state": "bypassed" },
                { "id": "gone", "state": "missing" },
                { "id": "comp", "state": "failed", "error": "no" },
            ])
        );
        let waiting = insert_answer(json!({ "inserts": [], "waiting": true }), &order);
        assert_eq!(waiting["inserts"][0]["state"], "waiting");
        let mut with_path = params.clone();
        with_path["inserts"][0]["path"] = json!("C:/x");
        assert!(insert_params(with_path, find, here).is_err());
        let mut no_plugin = params;
        no_plugin["inserts"][0]
            .as_object_mut()
            .unwrap()
            .remove("plugin");
        assert!(insert_params(no_plugin, find, here).is_err());
    }

    /// The engine's test CLAP plugin, built with cargo; a copy for each
    /// test (one an engine has open cannot be written over).
    pub fn test_clap() -> PathBuf {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
        let status = Command::new(cargo)
            .args(["build", "-p", "ice-test-clap"])
            .status()
            .expect("cargo runs");
        assert!(status.success(), "the test plugin builds");
        let built = std::env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"))
            .join("debug")
            .join("ice_test_clap.dll");
        static COPIES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COPIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!("band-sheets-inserts-{pid}-{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ICE Test Gain.clap");
        std::fs::copy(built, &file).unwrap();
        file
    }

    /// A state file for the test plugin: gain 1 and `fault` (1 = crash in
    /// `process`, 2 = hang there).
    pub fn fault_state(fault: u8) -> PathBuf {
        let mut bytes = b"ICET\x01".to_vec();
        bytes.extend_from_slice(&1.0f32.to_le_bytes());
        bytes.push(fault);
        let file = std::env::temp_dir().join(format!(
            "band-sheets-fault-{}-{fault}.state",
            std::process::id()
        ));
        std::fs::write(&file, bytes).unwrap();
        file
    }

    /// The test CLAP on the master of project `song`, with `state`.
    fn faulty_master(engine: &Engine, clap: &Path, state: &Path) -> Value {
        engine
            .call(
                "insert.set",
                json!({ "project": "song", "kind": "master", "inserts": [{
                    "id": "fx1",
                    "path": clap.display().to_string(),
                    "state": state.display().to_string(),
                }] }),
            )
            .unwrap()
    }

    fn fx1() -> Value {
        json!({ "project": "song", "kind": "master", "insert": "fx1" })
    }

    #[test]
    fn a_running_inserts_state_is_read_for_a_file() {
        let engine = engine();
        let clap = test_clap();
        let file = clap.with_file_name("now.state");
        let mut insert = Map::new();
        insert.insert("path".into(), json!(clap.display().to_string()));
        assert!(!engine.live_state(&fx1(), &insert, &file), "not running");
        engine.start().unwrap();
        engine.call("project.set", json!({ "id": "song" })).unwrap();
        faulty_master(&engine, &clap, &fault_state(0));
        assert!(engine.live_state(&fx1(), &insert, &file));
        assert_eq!(
            std::fs::read(&file).unwrap(),
            std::fs::read(fault_state(0)).unwrap()
        );
        // The line names another plugin by now.
        insert.insert("path".into(), json!("C:/other.clap"));
        assert!(!engine.live_state(&fx1(), &insert, &file));
        engine.shutdown();
    }

    #[test]
    fn the_page_may_measure_a_projects_loudness() {
        let engine = engine();
        engine.start().unwrap();
        engine.call("project.set", json!({ "id": "song" })).unwrap();
        engine
            .call(
                "part.set",
                json!({ "project": "song", "id": "chart:bass", "instrument": "bass",
                        "notes": [[0, 960, 40, 100], [960, 960, 43, 100]] }),
            )
            .unwrap();
        let answer = engine
            .call("loudness.measure", json!({ "project": "song", "bpm": 120 }))
            .unwrap();
        assert!(answer["parts"]["chart:bass"].as_f64().unwrap() < 0.0);
        assert_eq!(answer["tracks"], json!({}));
        engine.shutdown();
    }

    #[test]
    fn a_plugin_that_crashes_twice_in_a_minute_is_stopped() {
        let clap = test_clap();
        let engine = engine();
        engine.start().unwrap();
        engine.call("project.set", json!({ "id": "song" })).unwrap();
        // It crashes as soon as the audio thread runs it.
        let _ = faulty_master(&engine, &clap, &fault_state(1));
        let first = wait_until(&engine, |s| s.crashes >= 1);
        assert_eq!(
            first.crashed_in,
            Some(
                json!({ "project": "song", "kind": "master", "insert": "fx1", "doing": "process" })
            )
        );
        // The restarted engine gets it back and crashes again: stopped.
        let status = wait_until(&engine, |s| {
            s.crashes >= 2 && s.state == EngineState::Running && !s.stopped.is_empty()
        });
        assert_eq!(status.stopped, vec![fx1()]);
        assert_eq!(status.crashes, 2);
        // Asked again, it is answered stopped and not loaded.
        let answer = faulty_master(&engine, &clap, &fault_state(1));
        assert_eq!(
            answer["inserts"],
            json!([{ "id": "fx1", "state": "crashed" }])
        );
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(engine.status().crashes, 2);
        // Another song in the project (its ids may repeat): forgotten.
        engine
            .call("project.remove", json!({ "id": "song" }))
            .unwrap();
        let status = engine.status();
        assert!(status.stopped.is_empty() && status.crashed_in.is_none());
        engine.call("project.set", json!({ "id": "song" })).unwrap();

        // Without plugins nothing is sent; 「再起動」 gives them back.
        engine.lock().without_plugins = true;
        let fine = fault_state(0);
        let answer = faulty_master(&engine, &clap, &fine);
        assert_eq!(
            answer["inserts"],
            json!([{ "id": "fx1", "state": "crashed" }])
        );
        engine.restart().unwrap();
        let status = engine.status();
        assert!(status.stopped.is_empty() && !status.without_plugins);
        assert_eq!(status.crashed_in, None);
        let answer = faulty_master(&engine, &clap, &fine);
        assert_eq!(answer["inserts"][0]["state"], "running");
        engine.shutdown();
    }

    #[test]
    fn the_bridge_comes_back_to_a_restarted_engine_and_stops_after_two_crashes() {
        let clap = test_clap();
        let dir = std::env::temp_dir().join(format!("ice-send-test-{}", std::process::id()));
        let file = dir.join("audio.json");
        let _ = std::fs::remove_file(&file);
        let mut engine = engine();
        engine.settings_file = Some(file.clone());
        let bridge = || {
            Some((
                clap.display().to_string(),
                "io.github.mrkkkkk.ice-test-gain".to_string(),
            ))
        };
        let settings = SendSettings {
            gain: -6.0,
            // The tests hear no input of this PC.
            inputs: Vec::new(),
            talk: Some(crate::send::TalkInput {
                channel: 1,
                gain: 0.0,
            }),
            ..SendSettings::default()
        };
        let mut bad = settings.clone();
        bad.gain = 40.0;
        assert!(engine.set_send(bad, bridge(), Some(true)).is_err());
        assert!(!file.exists(), "nothing saved");

        // Turned on before the engine runs: it gets it when it starts.
        let answer = engine
            .set_send(settings.clone(), bridge(), Some(true))
            .unwrap();
        assert_eq!(answer, json!({ "bridge": "loading" }));
        engine.start().unwrap();
        assert_eq!(engine.status().send, SendUse::On);
        let sends = |s: &EngineStatus| s.meters.as_ref().map(|m| m["send"].clone());
        let up = |s: &EngineStatus| sends(s).is_some_and(|v| v["bridge"] == "checking");
        wait_until(&engine, up);
        // Only the settings: it stays on.
        let answer = engine.set_send(settings.clone(), bridge(), None).unwrap();
        assert_eq!(answer["bridge"], "checking");
        engine.set_bridge_path("D:/b.vst3".into()).unwrap();
        // Refused by the engine: nothing changes, in the file either.
        let mut other = settings.clone();
        other.gain = -9.0;
        let nowhere = Some((String::new(), "x".to_string()));
        assert!(engine.set_send(other, nowhere, None).is_err());
        assert_eq!(engine.audio_settings().send, settings);
        assert_eq!(engine.status().send, SendUse::On);
        // The page opens the microphone; other audio choices keep it all.
        let talk = engine.call("send.talk", json!({ "on": true })).unwrap();
        assert_eq!(talk["talk"], true);
        assert!(engine.call("send.set", json!({ "plugin": null })).is_err());
        engine.set_audio(AudioSettings::default()).unwrap();
        assert_eq!(engine.audio_settings().send, settings);
        assert_eq!(
            engine.audio_settings().bridge_path.as_deref(),
            Some("D:/b.vst3")
        );
        wait_until(&engine, up);

        // It took the engine down (twice): back once, then stopped.
        let crash = |engine: &Engine| {
            let crumb = engine.lock().crumb(bridge_who());
            let crashes = engine.status().crashes;
            engine.call("debug.crash", Value::Null).unwrap();
            // As if in the bridge; the engine's own marks may wipe it.
            wait_until(engine, |s| {
                #[cfg(windows)]
                std::mem::forget(engine.crumbs.as_ref().unwrap().1.crumbs().mark(
                    ice_engine::guard::Thread::Main,
                    crumb,
                    ice_engine::guard::Doing::Idle,
                ));
                s.crashes > crashes
            });
        };
        crash(&engine);
        let status = wait_until(&engine, |s| s.state == EngineState::Running && up(s));
        assert_eq!(status.crashed_in.unwrap()["kind"], "send");
        assert_eq!(status.meters.unwrap()["send"]["talk"], false, "shut");
        crash(&engine);
        let status = wait_until(&engine, |s| {
            s.state == EngineState::Running && s.crashes == 2
        });
        assert_eq!(status.send, SendUse::Crashed);
        assert_eq!(status.stopped, [bridge_who()]);
        let again = engine
            .set_send(settings.clone(), bridge(), Some(true))
            .unwrap();
        assert_eq!(again, json!({ "bridge": "crashed" }));
        engine.restart().unwrap();
        wait_until(&engine, up);

        // Not found on this PC, then off: the engine lets it go.
        let gone = engine.set_send(settings.clone(), None, Some(true)).unwrap();
        assert_eq!(gone, json!({ "bridge": "missing" }));
        assert_eq!(engine.status().send, SendUse::Missing);
        wait_until(&engine, |s| sends(s).is_some_and(|v| v.is_null()));
        engine
            .set_send(settings.clone(), bridge(), Some(false))
            .unwrap();
        assert_eq!(engine.status().send, SendUse::Off);
        let still = engine.set_send(settings.clone(), bridge(), None).unwrap();
        assert_eq!(still, json!({ "bridge": null }));

        // Asked from several threads at once, what the engine does is what
        // the status says.
        for last in [false, true, false] {
            std::thread::scope(|scope| {
                for on in [!last, last, !last, last] {
                    let (engine, settings) = (&engine, settings.clone());
                    let bridge = bridge();
                    scope.spawn(move || engine.set_send(settings, bridge, Some(on)).unwrap());
                }
            });
            let on = engine.status().send == SendUse::On;
            // Meters sent before the last answer do not count.
            std::thread::sleep(Duration::from_millis(100));
            let meters = sends(&engine.status()).unwrap();
            assert_eq!(meters.is_object(), on, "{meters}");
        }
        engine.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_plugin_stuck_on_the_audio_thread_ends_the_engine() {
        let clap = test_clap();
        let engine = engine();
        engine.start().unwrap();
        engine.call("project.set", json!({ "id": "song" })).unwrap();
        let started = Instant::now();
        let _ = faulty_master(&engine, &clap, &fault_state(2));
        let status = wait_until(&engine, |s| s.crashes >= 1);
        // The meters went on; their callbacks did not.
        assert!(started.elapsed() >= SILENCE_LIMIT);
        assert_eq!(
            status.last_exit.as_deref(),
            Some("音の処理が止まったため止めました")
        );
        assert_eq!(
            status.crashed_in,
            Some(
                json!({ "project": "song", "kind": "master", "insert": "fx1", "doing": "process" })
            )
        );
        let status = wait_until(&engine, |s| {
            s.state == EngineState::Running && !s.stopped.is_empty()
        });
        assert_eq!(status.stopped, vec![fx1()]);
        // Reopening the output is no stuck audio thread.
        engine.set_audio(engine.audio_settings()).unwrap();
        std::thread::sleep(SILENCE_LIMIT + Duration::from_millis(300));
        assert_eq!(engine.status().crashes, status.crashes);
        engine.shutdown();
    }

    #[test]
    fn inserts_come_back_to_a_restarted_engine() {
        let clap = test_clap();
        let engine = engine();
        engine.start().unwrap();
        engine
            .call("project.set", json!({ "id": "song", "tone": true }))
            .unwrap();
        let path = clap.display().to_string();
        let page = json!({ "project": "song", "kind": "master", "inserts": [
            { "id": "fx1", "plugin": "clap:ice.test.gain" },
            { "id": "fx2", "plugin": "clap:not.here" },
        ] });
        let Value::Object(page) = page else {
            unreachable!()
        };
        // The test plugin's id, whatever it is: any clap id but not.here.
        let find = |p: &str| (p != "clap:not.here").then(|| (path.clone(), String::new()));
        let (params, order) = insert_params(page, find, |_| Ok(None)).unwrap();
        // No plugin id = the file's first.
        let mut params = Value::Object(params);
        params["inserts"][0]
            .as_object_mut()
            .unwrap()
            .remove("plugin");
        let answer = insert_answer(engine.call("insert.set", params).unwrap(), &order);
        assert_eq!(
            answer["inserts"],
            json!([{ "id": "fx1", "state": "running" }, { "id": "fx2", "state": "missing" }])
        );
        let open = engine
            .call(
                "insert.editor",
                json!({ "project": "song", "kind": "master", "insert": "fx1", "open": false }),
            )
            .unwrap();
        assert_eq!(open["open"], false);
        assert!(engine.status().editors.is_empty());
        // D7-3b: its state, stored by `put` (the file is removed after).
        let mut kept = None;
        let saved = engine
            .insert_state(
                Map::from_iter([
                    ("project".to_string(), json!("song")),
                    ("kind".to_string(), json!("master")),
                    ("insert".to_string(), json!("fx1")),
                ]),
                |file| {
                    kept = Some((file.to_path_buf(), std::fs::read(file).unwrap()));
                    Ok("s.state".into())
                },
            )
            .unwrap();
        let (file, bytes) = kept.unwrap();
        assert_eq!(saved["state"], "s.state");
        assert_eq!(saved["bytes"], bytes.len());
        assert!(!bytes.is_empty());
        assert!(!file.exists());
        let not_running = engine.insert_state(
            Map::from_iter([
                ("project".to_string(), json!("song")),
                ("kind".to_string(), json!("master")),
                ("insert".to_string(), json!("fx2")),
            ]),
            |_| unreachable!(),
        );
        assert!(not_running.is_err());

        engine.call("debug.crash", Value::Null).unwrap();
        wait_until(&engine, |s| {
            s.crashes == 1 && s.state == EngineState::Running
        });
        let key = ("song".to_string(), "master".to_string(), String::new());
        assert!(engine.lock().wanted.inserts.contains_key(&key));
        // The restarted engine runs it (its editor is found).
        let closed = engine.call(
            "insert.editor",
            json!({ "project": "song", "kind": "master", "insert": "fx1", "open": false }),
        );
        assert_eq!(closed.unwrap()["open"], false);
        // Taken out, it is forgotten.
        engine
            .call(
                "insert.set",
                json!({ "project": "song", "kind": "master", "inserts": [] }),
            )
            .unwrap();
        assert!(!engine.lock().wanted.inserts.contains_key(&key));
        // Restarting by hand forgets the old engine's windows.
        engine
            .lock()
            .editors
            .push(json!({ "project": "song", "kind": "master", "insert": "fx1" }));
        engine.restart().unwrap();
        assert!(engine.status().editors.is_empty());
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
        let _ = std::fs::remove_dir_all(clap.parent().unwrap());
    }

    #[test]
    fn only_a_waiting_project_keeps_a_tempo_of_its_own() {
        let mut wanted = Wanted::default();
        let mut set = |v: Value| {
            let params = v.as_object().unwrap().clone();
            wanted.set_project(v["id"].as_str().unwrap().to_string(), params);
        };
        set(json!({ "id": "a", "standby": false, "bpm": 100, "gain": 1 }));
        set(json!({ "id": "b", "standby": true, "bpm": 90, "beatsPerBar": 3 }));
        set(json!({ "id": "b", "standby": true, "bpm": 80 }));
        set(json!({ "id": "b", "gain": 0.5 }));
        let of = |id: &str| Value::Object(wanted.projects[id].clone());
        assert_eq!(of("a"), json!({ "id": "a", "gain": 1 }));
        assert_eq!(
            of("b"),
            json!({ "id": "b", "standby": true, "bpm": 80, "gain": 0.5 })
        );
        wanted.only_current();
        assert_eq!(wanted.projects.keys().collect::<Vec<_>>(), ["a"]);
    }

    #[test]
    fn a_restarted_engine_gets_back_only_the_song_that_plays() {
        let engine = engine();
        engine.start().unwrap();
        let call = |method: &str, params: Value| engine.call(method, params).unwrap();
        let songs = |engine: &Engine, want: Value| {
            wait_until(engine, |s| {
                s.state == EngineState::Running
                    && s.meters.as_ref().is_some_and(|m| m["songs"] == want)
            })
        };
        call("master.gain", json!({ "gain": 0 }));
        call("project.set", json!({ "id": "a" }));
        call(
            "project.set",
            json!({ "id": "b", "standby": true, "bpm": 90, "beatsPerBar": 3 }),
        );
        call(
            "part.set",
            json!({ "project": "b", "id": "d", "instrument": "drums", "notes": [] }),
        );
        // A beat at 120: half a second.
        call("transport.next", json!({ "project": "b", "endTick": 960 }));
        call("transport.play", json!({}));
        songs(&engine, json!({ "a": "ringing", "b": "current" }));
        // The song after it waits.
        call("project.remove", json!({ "id": "a" }));
        call(
            "project.set",
            json!({ "id": "a", "standby": true, "bpm": 200 }),
        );
        songs(&engine, json!({ "a": "waiting", "b": "current" }));

        call("debug.crash", Value::Null);
        wait_until(&engine, |s| s.crashes == 1);
        // The room is told by the new engine, once it has everything back.
        assert!(engine.clip_room().unwrap().left > 0);
        assert_eq!(engine.status().state, EngineState::Running);
        songs(&engine, json!({ "b": "current" }));
        let i = engine.lock();
        assert_eq!(
            i.wanted.tempo.clone().map(Value::Object),
            Some(json!({ "bpm": 90, "beatsPerBar": 3 }))
        );
        assert_eq!(
            Value::Object(i.wanted.projects["b"].clone()),
            json!({ "id": "b" })
        );
        assert_eq!((i.wanted.projects.len(), i.wanted.parts.len()), (1, 1));
        drop(i);
        engine.shutdown();
    }

    #[test]
    fn a_crash_leaves_the_app_and_the_engine_comes_back_with_its_settings() {
        let engine = engine();
        assert_eq!(engine.status().state, EngineState::Stopped);
        engine.start().unwrap();
        let status = engine.status();
        assert_eq!(status.state, EngineState::Running);
        assert_eq!(status.hello.unwrap()["name"], "ice-engine");

        engine
            .call("transport.tempo", json!({ "bpm": 90, "beatsPerBar": 3 }))
            .unwrap();
        engine
            .call("project.set", json!({ "id": "song-a", "tone": true }))
            .unwrap();
        engine
            .call("project.set", json!({ "id": "song-a", "gain": 0.5 }))
            .unwrap();
        engine
            .call("transport.click", json!({ "on": true }))
            .unwrap();
        engine
            .call(
                "part.set",
                json!({ "project": "song-a", "id": "ドラム", "instrument": "drums",
                        "notes": [[0, 480, 36, 100]] }),
            )
            .unwrap();
        engine
            .call(
                "part.mix",
                json!({ "project": "song-a", "parts": { "ドラム": { "mute": true } } }),
            )
            .unwrap();
        let midi = |params: Value| engine.call("midi.set", params).unwrap();
        midi(
            json!({ "project": "song-a", "track": "m1", "instrument": "bass",
            "notes": [[0, 480, 40, 100]] }),
        );
        midi(json!({ "project": "song-a", "track": "m1", "mute": true }));
        let has = |track: &str, mute: bool, key: u8| {
            let params = json!({ "project": "song-a", "track": track, "mute": mute,
                "instrument": "bass", "notes": [[0, 480, key, 100]] });
            engine.has_midi(params.as_object().unwrap())
        };
        assert!(has("m1", true, 40));
        assert!(!has("m1", false, 40) && !has("m1", true, 41) && !has("m3", true, 40));
        midi(json!({ "project": "song-a", "track": "m2", "instrument": "lead", "notes": [] }));
        engine
            .call("midi.remove", json!({ "project": "song-a", "track": "m2" }))
            .unwrap();
        let channel = |change: Value| {
            let mut p = json!({ "project": "song-a", "kind": "return", "id": "rev" });
            p.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            engine.call("channel.set", p).unwrap();
        };
        channel(json!({ "gain": -6 }));
        channel(json!({ "pan": 0.5 }));
        engine
            .call(
                "channel.set",
                json!({ "project": "song-a", "kind": "track", "id": "gt", "mute": true }),
            )
            .unwrap();
        engine
            .call(
                "channel.remove",
                json!({ "project": "song-a", "kind": "track", "id": "gt" }),
            )
            .unwrap();
        assert!(
            engine.call("engine.shutdown", Value::Null).is_err(),
            "not for the page"
        );
        wait_for(&engine, EngineState::Running);
        let until = Instant::now() + Duration::from_secs(5);
        while engine.status().meters.is_none() {
            assert!(Instant::now() < until, "no meters");
            std::thread::sleep(Duration::from_millis(20));
        }

        engine.call("debug.crash", Value::Null).unwrap();
        let status = wait_until(&engine, |s| {
            s.crashes == 1 && s.state == EngineState::Running
        });
        assert!(
            status.last_exit.unwrap().contains("0x"),
            "abort's exit code"
        );
        let restart_ms = status.restart_ms.expect("timed");
        eprintln!("restart after a crash: {restart_ms} ms");
        // The settings came back: song-a still has its slot and its gain,
        // and the click is on.
        let meters = wait_until(&engine, |s| s.meters.is_some()).meters.unwrap();
        assert_eq!(meters["click"], true);
        let wanted = engine.lock().wanted.projects["song-a"].clone();
        assert_eq!(wanted["gain"], 0.5);
        assert_eq!(wanted["tone"], true);
        let part =
            engine.lock().wanted.parts[&("song-a".to_string(), "ドラム".to_string())].clone();
        assert_eq!(part["mute"], true, "the scene's mute is kept");
        assert_eq!(part["instrument"], "drums");
        {
            let i = engine.lock();
            let key =
                |kind: &str, id: &str| ("song-a".to_string(), kind.to_string(), id.to_string());
            let rev = &i.wanted.channels[&key("return", "rev")];
            assert_eq!(
                (rev["gain"].clone(), rev["pan"].clone()),
                (json!(-6), json!(0.5))
            );
            let midi: Vec<_> = i.wanted.midi.iter().collect();
            assert_eq!(midi.len(), 1, "the other was removed");
            assert_eq!((midi[0].0).1, "m1");
            assert_eq!(midi[0].1["mute"], true, "and its notes are kept");
            assert_eq!(midi[0].1["notes"], json!([[0, 480, 40, 100]]));
            assert!(
                !i.wanted.channels.contains_key(&key("track", "gt")),
                "removed"
            );
        }
        let until = Instant::now() + Duration::from_secs(5);
        while !engine
            .status()
            .meters
            .is_some_and(|m| m["channels"]["song-a"]["return"].get("rev").is_some())
        {
            assert!(Instant::now() < until, "the return is back after the crash");
            std::thread::sleep(Duration::from_millis(20));
        }
        let until = Instant::now() + Duration::from_secs(5);
        while !engine
            .status()
            .meters
            .is_some_and(|m| m["parts"]["song-a"].get("ドラム").is_some())
        {
            assert!(Instant::now() < until, "the part is back after the crash");
            std::thread::sleep(Duration::from_millis(20));
        }
        let until = Instant::now() + Duration::from_secs(5);
        while !engine
            .status()
            .meters
            .is_some_and(|m| m["channels"]["song-a"]["track"].get("m1").is_some())
        {
            assert!(Instant::now() < until, "the MIDI track is back too");
            std::thread::sleep(Duration::from_millis(20));
        }
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let meters = engine.status().meters;
            if meters.is_some_and(|m| m["projects"].get("song-a").is_some()) {
                break;
            }
            assert!(Instant::now() < until, "song-a is not in the meters");
            std::thread::sleep(Duration::from_millis(20));
        }

        // Crashing again and again: it gives up and waits for 再起動.
        for n in 1..=RESTARTS_PER_MINUTE as u32 {
            engine.call("debug.crash", Value::Null).unwrap();
            if n < RESTARTS_PER_MINUTE as u32 {
                wait_until(&engine, |s| {
                    s.crashes == 1 + n && s.state == EngineState::Running
                });
            }
        }
        let status = wait_for(&engine, EngineState::Down);
        assert_eq!(status.crashes, 1 + RESTARTS_PER_MINUTE as u32);
        assert!(engine.call("engine.ping", Value::Null).is_err());

        engine.restart().unwrap();
        let after = engine.status();
        assert_eq!(after.state, EngineState::Running);
        assert_eq!(
            after.restart_ms, status.restart_ms,
            "a restart by hand is not timed as an automatic one"
        );
        engine.call("engine.ping", Value::Null).unwrap();
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
    }

    #[test]
    fn restarting_by_hand_during_the_wait_starts_one_engine() {
        let engine = engine();
        engine.start().unwrap();
        let before = engine.lock().generation;
        engine.call("debug.crash", Value::Null).unwrap();
        wait_for(&engine, EngineState::Restarting);
        engine.restart().unwrap();
        // Past the automatic restart's wait: it must not start another.
        std::thread::sleep(RESTART_DELAY * 3);
        let status = engine.status();
        assert_eq!(status.state, EngineState::Running);
        assert_eq!(engine.lock().generation, before + 1, "one new engine");
        engine.call("engine.ping", Value::Null).unwrap();
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
    }

    #[test]
    fn a_silent_engine_is_ended_and_started_again() {
        let engine = engine();
        engine.start().unwrap();
        engine
            .call("transport.tempo", json!({ "bpm": 100, "beatsPerBar": 4 }))
            .unwrap();
        let t = Instant::now();
        engine
            .request("debug.hang", Value::Object(Map::new()), CALL_TIMEOUT)
            .unwrap();
        let status = wait_until(&engine, |s| s.crashes == 1);
        let seen = t.elapsed();
        eprintln!("silence seen after {} ms", seen.as_millis());
        assert!(
            seen >= SILENCE_LIMIT && seen < SILENCE_LIMIT * 2,
            "{seen:?}"
        );
        assert_eq!(status.last_exit.as_deref(), Some("応答がなくなりました"));
        wait_for(&engine, EngineState::Running);
        engine.call("engine.ping", Value::Null).unwrap();
        // The hung process is killed and the text says so.
        let status = wait_until(&engine, |s| {
            s.last_exit.as_deref() == Some("応答がないため止めました")
        });
        assert_eq!(status.crashes, 1, "one crash, not one more for the kill");
        assert_eq!(status.state, EngineState::Running);
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
    }

    #[test]
    fn audio_settings_are_kept_and_reopen_the_output() {
        let dir = std::env::temp_dir().join(format!("ice-engine-test-{}", std::process::id()));
        let file = dir.join("audio.json");
        let _ = std::fs::remove_file(&file);
        let mut engine = engine();
        engine.settings_file = Some(file.clone());
        assert_eq!(engine.audio_settings(), AudioSettings::default());

        // Saved while stopped: the engine starts with them.
        let missing = AudioSettings {
            output: Some("wasapi:no-such-output".into()),
            buffer_frames: Some(256),
            ..AudioSettings::default()
        };
        engine.set_audio(missing.clone()).unwrap();
        assert!(file.exists());
        assert_eq!(engine.audio_settings(), missing);
        engine.start().unwrap();
        let hello = engine.status().hello.unwrap();
        assert_eq!(hello["fallback"], true, "the default output instead");
        assert_eq!(hello["requestedBufferFrames"], 256);

        let devices = engine.devices().unwrap();
        let outputs = devices["outputs"].as_array().unwrap();
        assert!(!outputs.is_empty());
        let default = outputs
            .iter()
            .find(|o| o["isDefault"] == true)
            .unwrap_or(&outputs[0]);

        // Changed while running: the output is reopened at once.
        let chosen = AudioSettings {
            output: default["id"].as_str().map(str::to_string),
            ..AudioSettings::default()
        };
        engine.set_audio(chosen.clone()).unwrap();
        let hello = engine.status().hello.unwrap();
        assert_eq!(hello["fallback"], false);
        assert_eq!(hello["outputId"], default["id"]);
        assert_eq!(engine.audio_settings(), chosen);
        engine.call("engine.ping", Value::Null).unwrap();
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_latency_offset_belongs_to_the_setup_it_was_measured_for() {
        let mut s = AudioSettings {
            input: Some("mic".into()),
            buffer_frames: Some(256),
            ..AudioSettings::default()
        };
        assert_eq!(s.latency_offset(), None);
        s.set_latency_offset(12.5);
        s.set_latency_offset(11.0);
        assert_eq!(s.latency_offsets.len(), 1, "measured again: replaced");
        assert_eq!(s.latency_offset(), Some(11.0));
        let other = AudioSettings {
            buffer_frames: Some(512),
            ..s.clone()
        };
        assert_eq!(other.latency_offset(), None);
        // Chosen another buffer during a measurement: kept for the setup
        // it began with.
        let mut now = other.clone();
        now.keep_latency_offset(&s, 9.0);
        assert_eq!(now.latency_offset(), None);
        assert_eq!(now.latency_offsets.len(), 1);
        assert_eq!(now.latency_offsets[0].buffer_frames, Some(256));
        assert_eq!(now.latency_offsets[0].ms, 9.0);
        // Kept in audio.json; an older file without them still reads.
        let read: AudioSettings =
            serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(read, s);
        let old: AudioSettings = serde_json::from_str(r#"{"output":null}"#).unwrap();
        assert!(old.latency_offsets.is_empty());
        assert_eq!(old.input_mode, InputMode::Shared);
    }

    #[test]
    fn a_latency_offset_is_the_input_modes_own() {
        // As an app before #257 wrote it: measured in shared mode.
        let mut s: AudioSettings = serde_json::from_str(
            r#"{"latencyOffsets":[{"output":null,"input":null,"bufferFrames":null,"ms":12.5}]}"#,
        )
        .unwrap();
        assert_eq!(s.latency_offset(), Some(12.5));
        s.input_mode = InputMode::Exclusive;
        assert_eq!(s.latency_offset(), None);
        s.set_latency_offset(4.0);
        assert_eq!(s.latency_offset(), Some(4.0));
        // What the engine reads (`audio.open`, `--audio`).
        assert_eq!(serde_json::to_value(&s).unwrap()["inputMode"], "exclusive");
        s.input_mode = InputMode::Shared;
        assert_eq!(s.latency_offset(), Some(12.5));
    }

    #[test]
    fn an_input_that_cannot_be_used_says_its_reason_first() {
        let fault = json!({ "code": -32007, "message": "another app is using the input",
            "data": { "reason": "inUse" } });
        assert_eq!(
            error_text(&fault),
            "input inUse: another app is using the input"
        );
        let other = json!({ "code": -32006, "message": "no", "data": { "reason": "tooFew" } });
        assert_eq!(error_text(&other), "no");
        assert_eq!(error_text(&json!({})), "error");
    }

    /// The real engine: an input that is not there, asked for alone.
    #[test]
    fn an_exclusive_input_that_is_gone_is_said_not_replaced() {
        let engine = engine();
        engine.start().unwrap();
        wait_for(&engine, EngineState::Running);
        engine
            .set_audio(AudioSettings {
                input: Some("wasapi:gone".into()),
                input_mode: InputMode::Exclusive,
                ..AudioSettings::default()
            })
            .unwrap();
        let said = engine.monitor_input(true).unwrap_err();
        assert!(said.starts_with("input absent: "), "{said}");
        engine.shutdown();
    }

    #[test]
    fn a_track_records_the_channel_kept_for_it_else_the_first() {
        let mut s = AudioSettings::default();
        assert_eq!(s.track_input("song-1", "a1"), 1);
        s.keep_track_input("song-1", "a1", Some(2), false);
        s.keep_track_input("song-2", "a1", Some(3), false);
        s.keep_track_input("song-1", "a1", Some(4), false);
        assert_eq!(s.track_input("song-1", "a1"), 4, "chosen again: replaced");
        assert_eq!(s.track_input("song-2", "a1"), 3, "per song");
        assert_eq!(s.track_input("song-1", "a2"), 1);
        s.keep_track_input("song-2", "a1", Some(1), false);
        assert_eq!(s.track_inputs.len(), 1, "channel 1 is the default");
        // 1 and 2 as a stereo take are not.
        s.keep_track_input("song-2", "a1", Some(1), true);
        assert!(s.track_inputs[1].stereo);
        let saved = serde_json::to_value(&s).unwrap();
        assert_eq!(saved["trackInputs"][0].get("stereo"), None);
        assert_eq!(saved["trackInputs"][1]["stereo"], true);
        s.keep_track_input("song-2", "a1", None, false);
        let read: AudioSettings =
            serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(read, s);
        assert!(
            serde_json::to_string(&s)
                .unwrap()
                .contains("\"trackInputs\""),
            "camelCase like the rest of audio.json"
        );
    }

    #[test]
    fn a_track_input_is_saved_and_outlives_other_audio_choices() {
        let dir = std::env::temp_dir().join(format!("ice-track-input-{}", std::process::id()));
        let file = dir.join("audio.json");
        let _ = std::fs::remove_file(&file);
        let mut engine = engine();
        engine.settings_file = Some(file.clone());
        for bad in [0, MAX_INPUT_CHANNEL + 1] {
            assert!(
                engine
                    .set_track_input("song-1", "a1", Some(bad), false)
                    .is_err()
            );
        }
        assert!(!file.exists(), "nothing saved");
        let saved = engine
            .set_track_input("song-1", "a1", Some(2), false)
            .unwrap();
        assert_eq!(saved.track_input("song-1", "a1"), 2);
        // Stopped: set_audio only saves, and keeps the track's channel.
        engine
            .set_audio(AudioSettings {
                buffer_frames: Some(256),
                ..AudioSettings::default()
            })
            .unwrap();
        let read = engine.audio_settings();
        assert_eq!(read.buffer_frames, Some(256));
        assert_eq!(read.track_input("song-1", "a1"), 2);
        engine.set_track_input("song-1", "a1", None, false).unwrap();
        assert!(engine.audio_settings().track_inputs.is_empty());
        // The MIDI instruments likewise, the one chosen last at the end.
        let keep = |song: &str, track: &str, device: Option<&str>, live: Option<bool>| {
            engine
                .set_track_midi(song, track, device.map(String::from), live)
                .unwrap();
        };
        let choose = |song: &str, track: &str, device| keep(song, track, device, None);
        keep("song-1", "m1", Some("aD5"), Some(true));
        choose("song-2", "m1", Some("UM-ONE"));
        choose("song-1", "m1", Some("TD-17"));
        engine.set_audio(AudioSettings::default()).unwrap();
        let saved = AudioSettings::load(&file);
        assert_eq!(
            serde_json::to_value(&saved.track_midi).unwrap(),
            json!([
                { "song": "song-2", "track": "m1", "device": "UM-ONE" },
                { "song": "song-1", "track": "m1", "device": "TD-17", "live": true },
            ])
        );
        keep("song-1", "m1", Some("TD-17"), Some(false));
        assert!(!engine.audio_settings().track_midi[1].live);
        choose("song-2", "m1", None);
        assert_eq!(engine.audio_settings().track_midi.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn measuring_the_latency_answers_and_keeps_what_counts() {
        let dir = std::env::temp_dir().join(format!("ice-latency-test-{}", std::process::id()));
        let file = dir.join("audio.json");
        let _ = std::fs::remove_file(&file);
        let mut engine = engine();
        engine.settings_file = Some(file.clone());
        engine.start().unwrap();
        // The level alone.
        match engine.monitor_input(true) {
            Err(e) if e.contains("no input device") => {
                eprintln!("no input device: skipped");
                engine.shutdown();
                return;
            }
            other => assert!(other.unwrap()["inputRate"].as_u64().unwrap() > 0),
        }
        wait_until(&engine, |s| {
            s.meters.as_ref().is_some_and(|m| m["input"].is_object())
        });
        engine.monitor_input(false).unwrap();
        wait_until(&engine, |s| {
            s.meters.as_ref().is_some_and(|m| m["input"].is_null())
        });
        // No cable here: a result, or why it did not count. Either way the
        // engine is free again.
        let answer = engine.measure_latency().unwrap();
        eprintln!("latency.measure: {answer}");
        match answer.get("offsetMs").and_then(Value::as_f64) {
            Some(ms) => assert_eq!(engine.audio_settings().latency_offset(), Some(ms)),
            None => {
                let reason = answer["failed"].as_str().unwrap();
                assert!(
                    ["tooFew", "unstable", "outOfRange"].contains(&reason),
                    "{answer}"
                );
                assert_eq!(engine.audio_settings().latency_offset(), None);
            }
        }
        engine.call("transport.play", Value::Null).unwrap();
        engine.call("transport.stop", Value::Null).unwrap();
        engine.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_engine_is_said_and_the_app_goes_on() {
        let engine = Engine::new(PathBuf::from("no-such-ice-engine.exe"), None, None);
        assert!(engine.start().is_err());
        let status = engine.status();
        assert_eq!(status.state, EngineState::Down);
        assert!(status.last_exit.unwrap().contains("no-such-ice-engine"));
        assert!(engine.call("engine.ping", Value::Null).is_err());
    }

    #[test]
    fn clip_set_takes_a_blob_and_waits_for_it() {
        let blob = format!("{}.wav", "a".repeat(64));
        let params = |v: Value| v.as_object().unwrap().clone();
        let here = PathBuf::from("C:/sync/blobs").join(&blob);
        let sent = clip_path(params(json!({ "id": "c1", "blob": blob })), |name| {
            assert_eq!(name, blob);
            Ok(Some(here.clone()))
        })
        .unwrap()
        .unwrap();
        assert_eq!(sent["path"], here.to_str().unwrap());
        assert!(!sent.contains_key("blob"));
        assert_eq!(
            clip_path(params(json!({ "blob": blob })), |_| Ok(None)).unwrap(),
            Err(json!({ "waiting": true })),
            "not here yet"
        );
        assert!(clip_path(params(json!({ "path": "C:/x.wav" })), |_| Ok(None)).is_err());
        assert!(clip_path(params(json!({})), |_| Ok(None)).is_err());
        assert!(clip_path(params(json!({ "blob": "x" })), |_| Err("bad name".into())).is_err());
    }

    /// A 16-bit mono WAV of `frames` frames at 48 kHz.
    fn wav_file(name: &str, frames: u32) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "band-sheets-engine-{name}-{}.wav",
            std::process::id()
        ));
        let data = frames * 2;
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&(36 + data).to_le_bytes());
        b.extend_from_slice(b"WAVEfmt ");
        b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&48_000u32.to_le_bytes());
        b.extend_from_slice(&96_000u32.to_le_bytes());
        b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data");
        b.extend_from_slice(&data.to_le_bytes());
        for _ in 0..frames {
            b.extend_from_slice(&8_000i16.to_le_bytes());
        }
        std::fs::write(&path, b).unwrap();
        path
    }

    #[test]
    fn the_engine_answers_a_blobs_peaks() {
        // 4800 frames at 48 kHz = 100 ms = 10 peaks of 480 frames, at
        // 8000 / 32768 → 62.
        let path = wav_file("peaks", 4_800);
        let engine = engine();
        engine.start().unwrap();
        let answer = engine.peaks(&path).unwrap();
        assert_eq!(answer["rate"], 48_000);
        assert_eq!(answer["frames"], 4_800);
        assert_eq!(answer["every"], 480);
        assert_eq!(answer["peaks"], "Pj4+Pj4+Pj4+Pg==");
        assert!(engine.peaks(&path.with_extension("none")).is_err());
        // 20 log10(8000 / 32768), of the clip's own range (D14).
        let level = engine.clip_level(&path, 100, 200).unwrap();
        assert_eq!(level, json!({ "peak": -12.25 }));
        let past = engine.clip_level(&path, 4_800, 10).unwrap();
        assert_eq!(past, json!({ "peak": null }));
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn clips_come_back_after_a_crash() {
        let path = wav_file("crash", 4_800);
        let engine = engine();
        engine.start().unwrap();
        engine.call("project.set", json!({ "id": "song" })).unwrap();
        let clip = json!({
            "project": "song", "id": "c1", "path": path.to_str().unwrap(),
            "in": 0, "len": 4_800, "tick": 0, "gain": -6, "reverse": true,
            "start": { "fade": 480, "curve": "fast" }, "end": "join",
        });
        let first = engine.call("clip.set", clip.clone()).unwrap();
        // 0.1 s at the output's rate (the default output's, whatever it is).
        let rate = engine.status().hello.unwrap()["sampleRate"]
            .as_f64()
            .unwrap();
        assert_eq!(first["slot"], 0);
        let frames = first["frames"].as_f64().unwrap();
        assert!((frames - rate / 10.0).abs() <= 1.0, "{first} at {rate} Hz");
        let missing = json!({
            "project": "song", "id": "c2", "path": path.with_extension("none").to_str().unwrap(),
            "in": 0, "len": 10, "tick": 0,
        });
        assert!(engine.call("clip.set", missing).is_err());
        let key = |id: &str| ("song".to_string(), id.to_string());
        assert!(engine.lock().wanted.clips.contains_key(&key("c1")));
        assert!(
            !engine.lock().wanted.clips.contains_key(&key("c2")),
            "failed"
        );

        engine.call("debug.crash", Value::Null).unwrap();
        wait_until(&engine, |s| {
            s.crashes == 1 && s.state == EngineState::Running
        });
        // The new engine has read it already: the same clip only moves.
        assert_eq!(engine.call("clip.set", clip).unwrap(), json!({ "slot": 0 }));
        engine
            .call("clip.remove", json!({ "project": "song", "id": "c1" }))
            .unwrap();
        assert!(engine.lock().wanted.clips.is_empty());
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
        std::fs::remove_file(path).unwrap();
    }

    /// Records from the default input (skipped on a PC without one). The
    /// takes go to the temp folder and are removed.
    /// Waits for the take just started to count in and start (meters
    /// from before it, of an earlier take, do not count).
    pub fn counted_in(engine: &Engine) {
        let until = Instant::now() + Duration::from_secs(10);
        let mut counting = false;
        loop {
            let recording = engine.status().meters.map(|m| m["recording"].clone());
            let started = recording.as_ref().map(|r| r["started"] == true);
            if started == Some(false) {
                counting = true;
            }
            if counting && started == Some(true) {
                return;
            }
            assert!(Instant::now() < until, "the count-in never ended");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn take_of(channels: &[u16]) -> WantedTake {
        WantedTake {
            channels: channels.to_vec(),
        }
    }

    #[test]
    fn takes_count_in_record_and_become_blobs() {
        let engine = engine();
        engine.start().unwrap();
        engine
            .call("transport.tempo", json!({ "bpm": 240, "beatsPerBar": 4 }))
            .unwrap();
        let one = [take_of(&[1])];
        // Stopped during the count-in: nothing is kept.
        match engine.record_start(&one, false, false) {
            Err(e) if e.contains("no input device") => {
                eprintln!("no input device: skipped");
                engine.shutdown();
                return;
            }
            other => {
                let started = other.unwrap();
                assert_eq!(started["tick"], 0);
                assert!(started["inputRate"].as_u64().unwrap() > 0);
                assert_eq!(started["takes"], json!([{ "channels": [1] }]));
            }
        }
        let paths = engine.recording();
        assert!(
            engine.call("transport.play", Value::Null).is_err(),
            "the transport waits while recording"
        );
        let cancelled = engine
            .record_stop(&[], |_| panic!("nothing to store"))
            .unwrap();
        assert_eq!(cancelled, json!({ "cancelled": true }));
        assert!(!paths[0].exists(), "the take is gone");

        // A channel no input has: one take falls back, two are refused.
        let started = engine
            .record_start(&[take_of(&[64])], false, false)
            .unwrap();
        assert_eq!(started["channelFallback"], true);
        assert_eq!(started["takes"], json!([{ "channels": [1] }]));
        engine
            .record_stop(&[], |_| panic!("nothing to store"))
            .unwrap();
        let refused = engine
            .record_start(&[take_of(&[1]), take_of(&[63, 64])], false, false)
            .unwrap_err();
        assert!(refused.starts_with("input noChannel: "), "{refused}");
        assert!(engine.recording().is_empty());

        // Two takes past the count-in (one bar at 240 bpm: 1 s), of an
        // input with two channels; else one.
        let both = [take_of(&[1]), take_of(&[2])];
        let asked: &[WantedTake] = if engine.record_start(&both, false, false).is_ok() {
            &both
        } else {
            engine.record_start(&one, false, false).unwrap();
            &one
        };
        let paths = engine.recording();
        assert_eq!(paths.len(), asked.len());
        counted_in(&engine);
        std::thread::sleep(Duration::from_millis(500));
        // The last one cannot be stored: the others are.
        let mut stored = Vec::new();
        let last = paths.last().unwrap().clone();
        let done = engine
            .record_stop(&[], |take| {
                assert!(take.extension().is_some_and(|e| e == "flac"));
                if take == last.with_extension("flac") {
                    return Err("disk full".into());
                }
                stored.push(ice_engine::audio::open(take).unwrap().info);
                Ok("blob.wav".into())
            })
            .unwrap();
        let rate = done["rate"].as_f64().unwrap();
        let start = done["in"].as_f64().unwrap();
        // The count-in (1 s) is in the file before `in`, give or take the
        // input's own delay.
        assert!((start / rate - 1.0).abs() < 0.3, "{done}");
        assert!(done["len"].as_f64().unwrap() / rate > 0.3, "{done}");
        assert_eq!(done["dropped"], 0);
        assert!(done.get("error").is_none());
        let takes = done["takes"].as_array().unwrap();
        assert_eq!(takes.len(), asked.len());
        for (take, path) in takes.iter().zip(&paths) {
            if *path == last {
                assert_eq!(take["error"], "disk full");
                assert_eq!(take["path"], path.to_str().unwrap());
                assert!(path.exists(), "it is kept");
                let info = ice_engine::audio::open(path).unwrap().info;
                assert!(
                    info.frames > 0 && stored.iter().all(|i| *i == info),
                    "{stored:?}"
                );
                assert!(!path.with_extension("flac").exists());
                std::fs::remove_file(path).unwrap();
            } else {
                assert_eq!(take, &json!({ "blob": "blob.wav", "channels": [1] }));
                assert!(!path.exists(), "the take went into the blob");
            }
        }

        // A crash while recording forgets it; the new engine does not record.
        engine.record_start(&one, false, false).unwrap();
        let paths = engine.recording();
        engine.call("debug.crash", Value::Null).unwrap();
        wait_until(&engine, |s| {
            s.crashes == 1 && s.state == EngineState::Running
        });
        assert!(engine.recording().is_empty());
        engine.call("transport.play", Value::Null).unwrap();
        engine.call("transport.stop", Value::Null).unwrap();
        let _ = std::fs::remove_file(&paths[0]);
        engine.shutdown();
        wait_for(&engine, EngineState::Stopped);
    }
}
