//! Writing the song to an audio file (#328, docs/export-design.md): an
//! `ice-engine --render <rate>` of its own is given the song and writes it
//! while the app goes on playing.
//!
//! - The page says what the song is with the same calls it gives the playing
//!   engine ([`CALLS`]; blobs and plugins by name), made from the text and
//!   its M / S, so nothing of the session (the scene, the practice speed, the
//!   click, another song) gets in. A plugin that runs in the playing engine
//!   is written as it sounds there, also when its state is not saved yet.
//! - Where the file goes is chosen in Rust's dialog ([`export_pick`]) and
//!   kept here: the page never names a path. The engine writes next to it
//!   under another name, which becomes the file only once it is whole.
//! - One file at a time. The engine's process is ended when it fails, hangs
//!   or is given up, and what it left behind is removed here.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Manager, State as Managed};

use crate::engine::{Engine, InsertOrder, LeftOut, channel_who, clip_path, insert_params};

/// The calls a song is made of.
const CALLS: [&str; 7] = [
    "project.set",
    "transport.tempo",
    "part.set",
    "part.mix",
    "channel.set",
    "insert.set",
    "clip.set",
];
const LOOK_EVERY: Duration = Duration::from_millis(100);
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
/// A chain of large plugins, or a long clip from a slow disk.
const LOAD_TIMEOUT: Duration = Duration::from_secs(120);
/// No progress for so long while writing: a plugin hangs.
const STUCK: Duration = Duration::from_secs(60);
const END_TIMEOUT: Duration = Duration::from_secs(5);
/// The first pass's share of the engine's progress.
const FIRST_PASS: f64 = 0.9;
/// A file another program looks at (a virus scanner) is let go soon.
const RENAME_TRIES: usize = 5;
const RENAME_WAIT: Duration = Duration::from_millis(200);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// The plugins and clips are being loaded.
    Preparing,
    Writing,
    /// The file is made from what was written, and measured.
    Finishing,
    Done,
    Failed,
    Cancelled,
}

impl Phase {
    fn over(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }
}

/// Why no file was written.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    /// `plugin`, `engine`, `full`, `cannotWrite`, `empty`, `tooLong`,
    /// `noEncoder` or `other`.
    pub reason: String,
    pub message: String,
    /// The insert that took the engine down (`{project, kind, id?, insert}`).
    pub insert: Option<Value>,
    /// Bytes the disk lacks.
    pub short: Option<u64>,
}

/// What did not get into the file, or not as it should.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notes {
    /// Inserts passed by: this PC lacks the plugin, its state has not come,
    /// it is stopped, or it did not load.
    pub inserts: Vec<Value>,
    /// Clips that are silent: `{id, state: waiting | failed}`.
    pub clips: Vec<Value>,
}

/// `export_status`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub id: u32,
    pub song: String,
    /// The file, whole.
    pub path: String,
    pub phase: Phase,
    /// 0–1 of the phase.
    pub progress: f64,
    pub elapsed_ms: u64,
    pub plugins: usize,
    pub clips: usize,
    pub notes: Notes,
    /// The engine's answer, with the file's `bytes`' size as `size`.
    pub result: Option<Value>,
    pub failure: Option<Failure>,
}

/// One call to the engine that writes.
pub type Call = (String, Map<String, Value>);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    Wav,
    Flac,
    Mp3,
    Aac,
}

impl Kind {
    /// The file's extension, and what the dialog calls it.
    fn file(self) -> (&'static str, &'static str) {
        match self {
            Self::Wav => ("wav", "WAV"),
            Self::Flac => ("flac", "FLAC"),
            Self::Mp3 => ("mp3", "MP3"),
            Self::Aac => ("m4a", "AAC"),
        }
    }

    fn lossy(self) -> bool {
        matches!(self, Self::Mp3 | Self::Aac)
    }
}

/// The kind of file. Both numbers are kept, whichever the format uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Format {
    #[serde(rename = "format")]
    pub kind: Kind,
    pub bits: u16,
    pub kbps: u16,
}

impl Default for Format {
    fn default() -> Self {
        Self {
            kind: Kind::Wav,
            bits: 24,
            kbps: 320,
        }
    }
}

impl Format {
    fn check(self, rate: u32) -> bool {
        let rates: &[u32] = match self.kind {
            Kind::Wav | Kind::Flac => &[44_100, 48_000, 96_000],
            Kind::Mp3 | Kind::Aac => &[44_100, 48_000],
        };
        let bits = [16, 24].contains(&self.bits) || (self.bits == 32 && self.kind != Kind::Flac);
        bits && [128, 192, 256, 320].contains(&self.kbps) && rates.contains(&rate)
    }

    /// Bytes of so many frames at most (a FLAC is smaller).
    fn bytes(self, frames: u64, rate: u32) -> u64 {
        if self.kind.lossy() {
            // A second more: what the encoder adds, and the file's own.
            (frames / u64::from(rate) + 1) * u64::from(self.kbps) * 125
        } else {
            frames * 2 * u64::from(self.bits / 8)
        }
    }
}

/// How loud the file gets.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Level {
    /// To the target loudness; else as it is.
    pub align: bool,
    /// The target, kept while it is not used (LUFS).
    pub lufs: f64,
}

impl Default for Level {
    fn default() -> Self {
        Self {
            align: false,
            lufs: -14.0,
        }
    }
}

impl Level {
    fn check(self) -> bool {
        (-40.0..=-5.0).contains(&self.lufs)
    }
}

/// What the page asks for.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// What the song's folder is kept by.
    pub song: String,
    #[serde(flatten)]
    pub format: Format,
    #[serde(flatten)]
    pub level: Level,
    pub rate: u32,
    /// The chart's end in the engine's ticks.
    pub end_tick: u64,
    /// About how long the song is.
    pub seconds: f64,
    pub calls: Vec<PageCall>,
    /// Inserts to pass by (`{project, kind, id?, insert}`).
    #[serde(default)]
    pub skip: Vec<Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PageCall {
    pub method: String,
    pub params: Map<String, Value>,
}

/// The song's calls as the engine takes them.
#[derive(Debug, Default, PartialEq)]
pub struct Song {
    pub calls: Vec<Call>,
    pub notes: Notes,
    /// Whom the crumbs' numbers name.
    pub who: HashMap<u32, Value>,
}

/// `who` and the insert as the engine takes it → its state's file.
type Live<'a> = &'a dyn Fn(&Value, &Map<String, Value>) -> Option<PathBuf>;

/// How the names in the page's calls become files.
pub struct Names<'a> {
    pub plugin: &'a dyn Fn(&str) -> Option<(String, String)>,
    pub blob: &'a dyn Fn(&str) -> Result<Option<PathBuf>, String>,
    /// The state file of an insert that runs in the playing engine.
    pub live: Live<'a>,
}

/// Turns the page's calls into the engine's.
pub fn song_calls(calls: Vec<PageCall>, skip: &[Value], names: &Names) -> Result<Song, String> {
    let mut song = Song::default();
    for PageCall { method, params } in calls {
        if !CALLS.contains(&method.as_str()) {
            return Err(format!("not allowed: {method}"));
        }
        let params = match method.as_str() {
            "clip.set" => {
                let id = params.get("id").cloned();
                match clip_path(params, names.blob)? {
                    Ok(params) => params,
                    Err(_) => {
                        song.notes
                            .clips
                            .push(json!({ "id": id, "state": "waiting" }));
                        continue;
                    }
                }
            }
            "insert.set" => song.chain(params, skip, names)?,
            _ => params,
        };
        song.calls.push((method, params));
    }
    Ok(song)
}

/// Every insert of the song.
fn all_inserts(calls: &[PageCall]) -> Vec<Value> {
    let chains = calls.iter().filter(|c| c.method == "insert.set");
    chains
        .flat_map(|c| {
            let channel = channel_who(&c.params);
            let inserts = c.params.get("inserts").and_then(Value::as_array);
            let ids = inserts.into_iter().flatten().map(|i| i["id"].clone());
            ids.map(move |id| with(channel.clone(), "insert", id))
        })
        .collect()
}

fn with(mut who: Value, key: &str, value: impl Into<Value>) -> Value {
    who[key] = value.into();
    who
}

impl Song {
    fn chain(
        &mut self,
        params: Map<String, Value>,
        skip: &[Value],
        names: &Names,
    ) -> Result<Map<String, Value>, String> {
        let channel = channel_who(&params);
        let who = |id: &str| with(channel.clone(), "insert", id);
        let (mut params, order): (_, InsertOrder) =
            insert_params(params, names.plugin, names.blob)?;
        for (id, why) in &order {
            let state = match why {
                LeftOut::No => continue,
                LeftOut::Plugin => "missing",
                LeftOut::State => "waiting",
            };
            self.notes.inserts.push(with(who(id), "state", state));
        }
        if let Some(Value::Array(inserts)) = params.get_mut("inserts") {
            inserts.retain_mut(|insert| {
                let who = who(insert["id"].as_str().unwrap_or_default());
                if skip.contains(&who) {
                    self.notes.inserts.push(with(who, "state", "stopped"));
                    return false;
                }
                if let Some(insert) = insert.as_object_mut()
                    && let Some(state) = (names.live)(&who, insert)
                    && let Some(state) = state.to_str()
                {
                    insert.insert("state".into(), state.into());
                }
                let crumb = self.who.len() as u32 + 1;
                insert["crumb"] = crumb.into();
                self.who.insert(crumb, who);
                true
            });
        }
        Ok(params)
    }

    fn count(&self, method: &str) -> usize {
        let calls = self.calls.iter().filter(|(m, _)| m == method);
        calls
            .map(|(_, p)| match p.get("inserts") {
                Some(Value::Array(inserts)) => inserts.len(),
                _ => 1,
            })
            .sum()
    }
}

/// The file to write, and how.
#[derive(Clone, Debug)]
pub struct Spec {
    pub target: PathBuf,
    pub format: Format,
    pub level: Level,
    pub rate: u32,
    pub end_tick: u64,
    pub seconds: f64,
}

impl Spec {
    /// Bytes the engine's first pass and the file take.
    fn needs(&self) -> (u64, u64) {
        let frames = (self.seconds.clamp(0.0, 1e6) * f64::from(self.rate)) as u64;
        (frames * 8, self.format.bytes(frames, self.rate))
    }
}

/// What the disks lack, given what is free on each (the same one when
/// `same`; none = not known).
fn short(needs: (u64, u64), free: (Option<u64>, Option<u64>), same: bool) -> Option<u64> {
    let lacks = |need: u64, free: Option<u64>| free.map_or(0, |free| need.saturating_sub(free));
    let lack = if same {
        lacks(needs.0 + needs.1, free.1.or(free.0))
    } else {
        lacks(needs.0, free.0).max(lacks(needs.1, free.1))
    };
    (lack > 0).then_some(lack)
}

#[cfg(windows)]
fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0u64;
    // SAFETY: a zero-ended path and a place for the answer.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(not(windows))]
fn free_bytes(_dir: &Path) -> Option<u64> {
    None
}

fn failure(reason: &str, message: impl Into<String>) -> End {
    End::Failed(Failure {
        reason: reason.into(),
        message: message.into(),
        ..Failure::default()
    })
}

/// How a run ends without a file.
#[derive(Debug, PartialEq)]
enum End {
    Cancelled,
    /// The engine died or hangs: the crumbs say in whom.
    Gone(String),
    Failed(Failure),
}

/// Files made on the way, gone with it.
#[derive(Default)]
struct Leftovers(Vec<PathBuf>);

impl Drop for Leftovers {
    fn drop(&mut self) {
        for file in &self.0 {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// The engine that writes. Dropped, its process has ended.
struct Writer {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: mpsc::Receiver<Value>,
    last: u64,
}

impl Drop for Writer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Writer {
    fn start(program: &Path, rate: u32, crumbs: Option<&str>) -> Result<Self, String> {
        let mut command = Command::new(program);
        command.arg("--render").arg(rate.to_string());
        if let Some(name) = crumbs {
            command.arg("--crumbs").arg(name);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            /// Never in the way of what plays.
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x4000;
            command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = command.spawn().map_err(|e| e.to_string())?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("piped");
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            // As bytes: a plugin may print there too, in any encoding.
            for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
                if let Ok(value) = serde_json::from_slice(&line)
                    && tx.send(value).is_err()
                {
                    return;
                }
            }
        });
        Ok(Self {
            child,
            stdin,
            lines,
            last: 0,
        })
    }

    /// Asks and waits up to `timeout` since the last sign of progress
    /// (`moved` is given each meters and says whether there was one).
    /// `Ok(Err)` = the engine's own error.
    fn ask(
        &mut self,
        method: &str,
        params: &Map<String, Value>,
        timeout: Duration,
        cancelled: &dyn Fn() -> bool,
        moved: &mut dyn FnMut(&Value) -> bool,
    ) -> Result<Result<Value, Value>, End> {
        self.last += 1;
        let line = json!({ "jsonrpc": "2.0", "id": self.last, "method": method, "params": params });
        let gone = || End::Gone("the engine stopped".into());
        let stdin = self.stdin.as_mut().ok_or_else(gone)?;
        writeln!(stdin, "{line}")
            .and_then(|()| stdin.flush())
            .map_err(|_| gone())?;
        let mut since = Instant::now();
        loop {
            if cancelled() {
                return Err(End::Cancelled);
            }
            match self.lines.recv_timeout(LOOK_EVERY) {
                Ok(mut line) if line["id"] == self.last => {
                    return Ok(match line.get_mut("error") {
                        Some(error) => Err(error.take()),
                        None => Ok(line["result"].take()),
                    });
                }
                Ok(line) if line["method"] == "engine.meters" => {
                    if moved(&line["params"]) {
                        since = Instant::now();
                    }
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(gone()),
            }
            if since.elapsed() > timeout {
                return Err(End::Gone(format!("the engine did not answer {method}")));
            }
        }
    }

    /// The file is written: lets the engine end by itself.
    fn finish(mut self) {
        self.stdin = None;
        let until = Instant::now() + END_TIMEOUT;
        while Instant::now() < until && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// The crumbs of one run.
#[cfg(windows)]
struct Crumbs(Option<(String, ice_engine::shared::SharedCrumbs)>);

#[cfg(windows)]
impl Crumbs {
    fn new(n: u64) -> Self {
        let name = format!("Local\\ice-export-crumbs-{}-{n}", std::process::id());
        let shared = ice_engine::shared::SharedCrumbs::create(&name);
        Self(shared.ok().map(|shared| (name, shared)))
    }

    fn name(&self) -> Option<&str> {
        self.0.as_ref().map(|(name, _)| name.as_str())
    }

    /// The insert the engine was in.
    fn insert(&self, who: &HashMap<u32, Value>) -> Option<Value> {
        let left = self.0.as_ref()?.1.crumbs().read_all();
        left.into_iter()
            .flatten()
            .find_map(|c| who.get(&c.insert).cloned())
    }
}

#[cfg(not(windows))]
struct Crumbs;

#[cfg(not(windows))]
impl Crumbs {
    fn new(_n: u64) -> Self {
        Self
    }

    fn name(&self) -> Option<&str> {
        None
    }

    fn insert(&self, _who: &HashMap<u32, Value>) -> Option<Value> {
        None
    }
}

/// How often a run's numbers are used for names.
fn next_run() -> u64 {
    static RUNS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// The engine's fault as the page's reason.
fn fault(error: &Value) -> End {
    let message = error["message"].as_str().unwrap_or("error");
    match error.pointer("/data/reason").and_then(Value::as_str) {
        Some("cancelled") => End::Cancelled,
        Some(reason @ ("empty" | "tooLong" | "full" | "noEncoder")) => failure(reason, message),
        _ => failure("other", message),
    }
}

struct Chosen {
    song: String,
    path: PathBuf,
}

#[derive(Default)]
struct Inner {
    last: u32,
    view: Option<(View, Instant)>,
    cancel: bool,
    chosen: Option<Chosen>,
}

/// `export.json`: this PC's.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    #[serde(flatten)]
    pub format: Format,
    #[serde(flatten)]
    pub level: Level,
    pub rate: u32,
    /// Each song's last folder.
    pub folders: BTreeMap<String, PathBuf>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            format: Format::default(),
            level: Level::default(),
            rate: 48_000,
            folders: BTreeMap::new(),
        }
    }
}

pub struct Exports {
    program: PathBuf,
    /// The first pass's files and the plugins' states (`<local data>/exports`).
    dir: Option<PathBuf>,
    settings: Option<PathBuf>,
    /// One change of the settings at a time.
    writing: Mutex<()>,
    inner: Mutex<Inner>,
}

pub fn state(config_dir: Option<PathBuf>, local_dir: Option<PathBuf>) -> Exports {
    let name = if cfg!(windows) {
        "ice-engine.exe"
    } else {
        "ice-engine"
    };
    let program = std::env::current_exe()
        .map(|p| p.with_file_name(name))
        .unwrap_or_else(|_| PathBuf::from(name));
    Exports::new(
        program,
        config_dir.map(|d| d.join("export.json")),
        local_dir.map(|d| d.join("exports")),
    )
}

/// A song's title as a file's name.
fn file_name(title: &str, kind: Kind) -> String {
    let clean: String = title
        .chars()
        .map(|c| {
            if c.is_control() || r#"\/:*?"<>|"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .take(100)
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']);
    let name = if clean.is_empty() { "song" } else { clean };
    format!("{name}.{}", kind.file().0)
}

impl Exports {
    pub fn new(program: PathBuf, settings: Option<PathBuf>, dir: Option<PathBuf>) -> Self {
        // What an app that died left behind.
        if let Some(entries) = dir.as_ref().and_then(|d| std::fs::read_dir(d).ok()) {
            for entry in entries.filter_map(Result::ok) {
                if entry.file_name().to_string_lossy().starts_with("export-") {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Self {
            program,
            dir,
            settings,
            writing: Mutex::default(),
            inner: Mutex::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn settings(&self) -> Settings {
        let read = |file: &PathBuf| std::fs::read_to_string(file).ok();
        self.settings
            .as_ref()
            .and_then(read)
            .and_then(|text| serde_json::from_str::<Settings>(&text).ok())
            .filter(|s| s.format.check(s.rate) && s.level.check())
            .unwrap_or_default()
    }

    /// Not kept = chosen again next time; no reason to stop.
    fn change_settings(&self, change: impl FnOnce(&mut Settings)) {
        let Some(file) = &self.settings else { return };
        let _one = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        let mut settings = self.settings();
        change(&mut settings);
        let write = || -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let temp = file.with_extension("json.tmp");
            std::fs::write(&temp, serde_json::to_string_pretty(&settings)?)?;
            std::fs::rename(&temp, file)
        };
        if let Err(e) = write() {
            log::warn!("export: {e}");
        }
    }

    /// Where `song` goes: the place chosen, else its last folder (at first
    /// the person's music) and its title.
    fn place(&self, song: &str, title: &str, kind: Kind) -> PathBuf {
        if let Some(chosen) = &self.lock().chosen
            && chosen.song == song
            && is_a(&chosen.path, kind)
        {
            return chosen.path.clone();
        }
        let kept = self.settings().folders.remove(song).filter(|d| d.is_dir());
        kept.or_else(dirs::audio_dir)
            .or_else(dirs::home_dir)
            .unwrap_or_default()
            .join(file_name(title, kind))
    }

    fn choose(&self, song: &str, path: PathBuf) {
        if let Some(folder) = path.parent() {
            self.change_settings(|s| {
                s.folders.insert(song.into(), folder.into());
            });
        }
        let song = song.into();
        self.lock().chosen = Some(Chosen { song, path });
    }

    pub fn status(&self) -> Option<View> {
        let inner = self.lock();
        let (mut view, since) = inner.view.clone()?;
        if !view.phase.over() {
            view.elapsed_ms = since.elapsed().as_millis() as u64;
        }
        Some(view)
    }

    fn cancel(&self) {
        let mut inner = self.lock();
        inner.cancel |= inner.view.as_ref().is_some_and(|(v, _)| !v.phase.over());
    }

    fn cancelled(&self) -> bool {
        self.lock().cancel
    }

    /// The result was seen.
    fn dismiss(&self) {
        let mut inner = self.lock();
        if inner.view.as_ref().is_some_and(|(v, _)| v.phase.over()) {
            inner.view = None;
        }
    }

    fn change(&self, change: impl FnOnce(&mut View)) {
        if let Some((view, since)) = &mut self.lock().view {
            change(view);
            view.elapsed_ms = since.elapsed().as_millis() as u64;
        }
    }

    /// Takes the one place there is for a run; its file.
    fn begin(&self, song: &str, kind: Kind) -> Result<PathBuf, String> {
        let mut inner = self.lock();
        if (inner.view.as_ref()).is_some_and(|(v, _)| !v.phase.over()) {
            return Err("another file is being written".into());
        }
        let path = match &inner.chosen {
            Some(chosen) if chosen.song == song && is_a(&chosen.path, kind) => chosen.path.clone(),
            _ => return Err("no place was chosen".into()),
        };
        inner.last += 1;
        inner.cancel = false;
        let view = View {
            id: inner.last,
            song: song.into(),
            path: path.display().to_string(),
            phase: Phase::Preparing,
            progress: 0.0,
            elapsed_ms: 0,
            plugins: 0,
            clips: 0,
            notes: Notes::default(),
            result: None,
            failure: None,
        };
        inner.view = Some((view, Instant::now()));
        Ok(path)
    }

    /// Does the whole run on this thread; `song` makes the calls (it may
    /// put files into the folder it is given, named `export-…`).
    fn run(&self, spec: &Spec, song: impl FnOnce(&Path) -> Result<Song, String>) {
        // A run that never ended would hold the only place there is.
        let write = std::panic::AssertUnwindSafe(|| self.write(spec, song));
        let end = std::panic::catch_unwind(write)
            .unwrap_or_else(|_| Err(failure("other", "the app failed (see its log)")));
        self.change(|view| match end {
            Ok(result) => {
                view.phase = Phase::Done;
                view.progress = 1.0;
                view.result = Some(result);
            }
            Err(End::Cancelled) => view.phase = Phase::Cancelled,
            Err(End::Failed(why)) => {
                view.phase = Phase::Failed;
                view.failure = Some(why);
            }
            Err(End::Gone(message)) => {
                view.phase = Phase::Failed;
                view.failure = Some(Failure {
                    reason: "engine".into(),
                    message,
                    ..Failure::default()
                });
            }
        });
    }

    fn write(
        &self,
        spec: &Spec,
        song: impl FnOnce(&Path) -> Result<Song, String>,
    ) -> Result<Value, End> {
        let dir = (self.dir.as_ref()).ok_or_else(|| failure("other", "no folder for the work"))?;
        std::fs::create_dir_all(dir).map_err(|e| failure("other", e.to_string()))?;
        let target_dir = spec.target.parent().unwrap_or(Path::new(""));
        let run = next_run();
        let pid = std::process::id();
        let name = spec.target.file_name().unwrap_or_default();
        let part = target_dir.join(format!("{}.{pid}-{run}.part", name.to_string_lossy()));
        // Tried at once, not after the whole song was played.
        std::fs::File::create_new(&part)
            .and_then(|file| {
                drop(file);
                std::fs::remove_file(&part)
            })
            .map_err(|e| failure("cannotWrite", e.to_string()))?;
        let lacks = || {
            let same = dir.components().next() == target_dir.components().next();
            let free = (free_bytes(dir), free_bytes(target_dir));
            short(spec.needs(), free, same)
        };
        let full = |message: String, short: Option<u64>| {
            End::Failed(Failure {
                reason: "full".into(),
                message,
                short,
                insert: None,
            })
        };
        if let Some(bytes) = lacks() {
            return Err(full("not enough room".into(), Some(bytes)));
        }

        let temp = dir.join(format!("export-{pid}-{run}.tmp"));
        let states = dir.join(format!("export-{pid}-{run}"));
        let song = song(&states);
        // Before the engine, so removed after it ended.
        let mut leftovers = Leftovers(vec![temp.clone(), part.clone()]);
        if let Ok(entries) = std::fs::read_dir(dir) {
            let prefix = format!("export-{pid}-{run}");
            let ours = entries.filter_map(Result::ok).map(|e| e.path());
            leftovers.0.extend(ours.filter(|p| {
                p.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with(&prefix))
            }));
        }
        let song = song.map_err(|e| failure("other", e))?;
        self.change(|view| {
            view.plugins = song.count("insert.set");
            view.clips = song.count("clip.set");
            view.notes = song.notes.clone();
        });
        let crumbs = Crumbs::new(run);
        let done = self.play(spec, &song, &crumbs, &temp, &part);
        let answer = match done {
            Err(End::Gone(message)) => {
                let insert = crumbs.insert(&song.who);
                return Err(End::Failed(Failure {
                    reason: if insert.is_some() { "plugin" } else { "engine" }.into(),
                    message,
                    insert,
                    short: None,
                }));
            }
            Err(End::Failed(why)) if why.reason == "full" => {
                drop(leftovers);
                return Err(full(why.message, lacks()));
            }
            other => other?,
        };
        let mut tries = 1;
        while let Err(e) = std::fs::rename(&part, &spec.target) {
            if tries == RENAME_TRIES {
                return Err(failure("cannotWrite", e.to_string()));
            }
            tries += 1;
            std::thread::sleep(RENAME_WAIT);
        }
        let size = std::fs::metadata(&spec.target).map(|m| m.len()).ok();
        Ok(with(answer, "size", size))
    }

    /// Gives the engine the song and has it written.
    fn play(
        &self,
        spec: &Spec,
        song: &Song,
        crumbs: &Crumbs,
        temp: &Path,
        part: &Path,
    ) -> Result<Value, End> {
        let cancelled = || self.cancelled();
        let mut still = |_: &Value| false;
        if cancelled() {
            return Err(End::Cancelled);
        }
        let mut writer = Writer::start(&self.program, spec.rate, crumbs.name())
            .map_err(|e| failure("engine", e))?;
        writer
            .ask(
                "engine.hello",
                &Map::new(),
                CALL_TIMEOUT,
                &cancelled,
                &mut still,
            )?
            .map_err(|e| fault(&e))?;
        for (method, params) in &song.calls {
            let timeout = match method.as_str() {
                "insert.set" | "clip.set" => LOAD_TIMEOUT,
                _ => CALL_TIMEOUT,
            };
            let answer = writer.ask(method, params, timeout, &cancelled, &mut still)?;
            match (method.as_str(), answer) {
                // Its file cannot be read: silent, and said.
                ("clip.set", Err(error)) => {
                    let clip = json!({ "id": params.get("id"), "state": "failed",
                        "error": error["message"] });
                    self.change(|view| view.notes.clips.push(clip));
                }
                (_, Err(error)) => return Err(fault(&error)),
                ("insert.set", Ok(answer)) => {
                    let channel = channel_who(params);
                    let failed = answer["inserts"].as_array().into_iter().flatten();
                    for insert in failed.filter(|i| i["state"] == "failed") {
                        let who = with(channel.clone(), "insert", insert["id"].clone());
                        let who = with(who, "state", "failed");
                        self.change(|view| view.notes.inserts.push(who));
                    }
                }
                _ => {}
            }
        }
        let path = |p: &Path| {
            p.to_str()
                .map(Value::from)
                .ok_or_else(|| failure("cannotWrite", "the path is not UTF-8"))
        };
        let params = Map::from_iter([
            ("path".into(), path(part)?),
            ("temp".into(), path(temp)?),
            ("endTick".into(), spec.end_tick.into()),
            ("format".into(), json!(spec.format.kind)),
            ("bits".into(), spec.format.bits.into()),
            ("kbps".into(), spec.format.kbps.into()),
            (
                "lufs".into(),
                json!(spec.level.align.then_some(spec.level.lufs)),
            ),
        ]);
        self.change(|view| view.phase = Phase::Writing);
        let mut last = -1.0;
        let mut moved = |meters: &Value| {
            let Some(at) = meters["render"].as_f64().filter(|at| *at != last) else {
                return false;
            };
            last = at;
            self.change(|view| {
                (view.phase, view.progress) = if at < FIRST_PASS {
                    (Phase::Writing, at / FIRST_PASS)
                } else {
                    (Phase::Finishing, (at - FIRST_PASS) / (1.0 - FIRST_PASS))
                };
            });
            true
        };
        let answer = writer
            .ask("render.start", &params, STUCK, &cancelled, &mut moved)?
            .map_err(|e| fault(&e))?;
        writer.finish();
        Ok(answer)
    }
}

/// `path` is named as a file of this kind.
fn is_a(path: &Path, kind: Kind) -> bool {
    (path.extension()).is_some_and(|e| e.eq_ignore_ascii_case(kind.file().0))
}

/// `path` lies in `root`.
fn within(path: &Path, root: &Path) -> bool {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.into());
    path.parent()
        .is_some_and(|dir| real(dir).starts_with(real(root)))
}

/// What the page begins with: `{format, bits, kbps, align, lufs,
/// rate, path}`.
#[tauri::command(async)]
pub fn export_target(exports: Managed<'_, Arc<Exports>>, song: String, title: String) -> Value {
    let Settings {
        format,
        level,
        rate,
        ..
    } = exports.settings();
    let path = exports.place(&song, &title, format.kind);
    json!({ "format": format.kind, "bits": format.bits, "kbps": format.kbps,
        "align": level.align, "lufs": level.lufs, "rate": rate,
        "path": path.display().to_string() })
}

/// 「名前を付けて保存」: `{path}` chosen, `{refused: "syncFolder" | "exists"}`,
/// or null when the person closed it.
#[tauri::command(async)]
pub fn export_pick(
    app: AppHandle,
    exports: Managed<'_, Arc<Exports>>,
    sync: Managed<'_, crate::sync::Sync>,
    song: String,
    title: String,
    format: Kind,
) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let place = exports.place(&song, &title, format);
    let (extension, name) = format.file();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("名前を付けて保存")
        .add_filter(name, &[extension])
        .set_file_name(file_name(&title, format));
    if let Some(folder) = place.parent() {
        dialog = dialog.set_directory(folder);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let Some(mut path) = dialog.blocking_save_file().and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    if !is_a(&path, format) {
        path.as_mut_os_string().push(format!(".{extension}"));
        // The dialog asked about another name.
        if path.exists() {
            return Ok(Some(json!({ "refused": "exists" })));
        }
    }
    // What can be made again takes no room in everybody's cloud.
    if sync.root()?.is_some_and(|root| within(&path, &root)) {
        return Ok(Some(json!({ "refused": "syncFolder" })));
    }
    exports.choose(&song, path.clone());
    Ok(Some(json!({ "path": path.display().to_string() })))
}

/// The taskbar's button shows how far it is.
fn taskbar(app: &AppHandle, view: Option<&View>) {
    use tauri::window::{ProgressBarState, ProgressBarStatus};
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let (status, progress) = match view {
        Some(v) if v.phase == Phase::Preparing => (ProgressBarStatus::Indeterminate, None),
        Some(v) if !v.phase.over() => {
            let whole = if v.phase == Phase::Writing {
                v.progress * FIRST_PASS
            } else {
                FIRST_PASS + v.progress * (1.0 - FIRST_PASS)
            };
            (ProgressBarStatus::Normal, Some((whole * 100.0) as u64))
        }
        _ => (ProgressBarStatus::None, None),
    };
    let _ = window.set_progress_bar(ProgressBarState {
        status: Some(status),
        progress,
    });
}

/// Begins writing the song to the place chosen last ([`export_pick`]).
#[tauri::command(async)]
pub fn export_start(
    app: AppHandle,
    exports: Managed<'_, Arc<Exports>>,
    request: Request,
) -> Result<View, String> {
    let Request {
        song,
        format,
        level,
        rate,
        end_tick,
        seconds,
        calls,
        mut skip,
    } = request;
    if !format.check(rate) || !level.check() || !seconds.is_finite() {
        return Err("not a format to write".into());
    }
    let target = exports.begin(&song, format.kind)?;
    exports.change_settings(|s| (s.format, s.level, s.rate) = (format, level, rate));
    let exports = exports.inner().clone();
    let view = exports.status().ok_or("nothing is written")?;
    let id = view.id;
    let spec = Spec {
        target,
        format,
        level,
        rate,
        end_tick,
        seconds,
    };
    {
        let (app, exports) = (app.clone(), exports.clone());
        std::thread::spawn(move || {
            loop {
                // Another run has a thread of its own.
                let view = exports.status().filter(|v| v.id == id);
                if view.is_none() && exports.status().is_some() {
                    return;
                }
                taskbar(&app, view.as_ref());
                if view.is_none_or(|v| v.phase.over()) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        });
    }
    std::thread::spawn(move || {
        exports.run(&spec, |states| {
            let engine = app.state::<Engine>();
            let sync = app.state::<crate::sync::Sync>();
            let plugins = app.state::<Arc<crate::plugins::Plugins>>();
            let playing = engine.status();
            skip.extend(playing.stopped);
            if playing.without_plugins {
                skip.extend(all_inserts(&calls));
            }
            let count = std::cell::Cell::new(0);
            let live = |who: &Value, insert: &Map<String, Value>| {
                count.set(count.get() + 1);
                let file = states.with_extension(format!("{}.state", count.get()));
                engine.live_state(who, insert, &file).then_some(file)
            };
            let names = Names {
                plugin: &|plugin| plugins.find(plugin),
                blob: &|name| sync.blob_path(name),
                live: &live,
            };
            song_calls(calls, &skip, &names)
        });
    });
    Ok(view)
}

/// How the last file goes; null = none, or it was seen.
#[tauri::command(async)]
pub fn export_status(exports: Managed<'_, Arc<Exports>>) -> Option<View> {
    exports.status()
}

/// 「やめる」.
#[tauri::command(async)]
pub fn export_cancel(exports: Managed<'_, Arc<Exports>>) {
    exports.cancel();
}

/// The result was seen.
#[tauri::command(async)]
pub fn export_dismiss(exports: Managed<'_, Arc<Exports>>) {
    exports.dismiss();
}

/// 「フォルダーを開く」: Explorer with the written file chosen.
#[tauri::command(async)]
pub fn export_reveal(exports: Managed<'_, Arc<Exports>>) -> Result<(), String> {
    let view = exports.status().filter(|v| v.phase == Phase::Done);
    let path = view.ok_or("nothing was written")?.path;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer reads its own quotes. A path holds none.
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{path}\""))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::tests::{fault_state, test_clap};
    use crate::import::tests::engine as program;

    fn page(method: &str, params: Value) -> PageCall {
        PageCall {
            method: method.into(),
            params: params.as_object().unwrap().clone(),
        }
    }

    /// Two bars at 120 bpm with a bass.
    fn bars() -> Vec<PageCall> {
        vec![
            page("project.set", json!({ "id": "song" })),
            page("transport.tempo", json!({ "bpm": 120, "beatsPerBar": 4 })),
            page(
                "part.set",
                json!({ "project": "song", "id": "chart:bass", "instrument": "bass",
                        "notes": [[0, 960, 40, 100], [3840, 960, 43, 100]] }),
            ),
        ]
    }

    fn names(calls: Vec<PageCall>, skip: &[Value]) -> Result<Song, String> {
        let names = Names {
            plugin: &|p| (p != "clap:none").then(|| (p[5..].to_string(), "id".to_string())),
            blob: &|name| Ok((name != "late").then(|| PathBuf::from(name))),
            live: &|who, _| (who["insert"] == "runs").then(|| PathBuf::from("C:/now.state")),
        };
        song_calls(calls, skip, &names)
    }

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir()
                .join(format!("band-sheets-export-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("out")).unwrap();
            Self(dir)
        }

        fn files(&self, sub: &str) -> Vec<String> {
            let entries = std::fs::read_dir(self.0.join(sub));
            let mut names: Vec<String> = entries
                .into_iter()
                .flatten()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }

        fn exports(&self) -> Arc<Exports> {
            let settings = Some(self.0.join("export.json"));
            let work = Some(self.0.join("work"));
            Arc::new(Exports::new(program(), settings, work))
        }

        fn spec(&self, bits: u16) -> Spec {
            Spec {
                target: self.0.join("out").join("夜の坂道.wav"),
                format: Format {
                    bits,
                    ..Format::default()
                },
                level: Level::default(),
                rate: 48_000,
                end_tick: 7_680,
                seconds: 4.0,
            }
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run(exports: &Exports, spec: &Spec, calls: Vec<Call>, who: HashMap<u32, Value>) -> View {
        exports.choose("s1", spec.target.clone());
        exports.begin("s1", spec.format.kind).unwrap();
        exports.run(spec, |states| {
            std::fs::write(states.with_extension("1.state"), "x").unwrap();
            Ok(Song {
                calls,
                who,
                notes: Notes::default(),
            })
        });
        exports.status().unwrap()
    }

    #[test]
    fn the_pages_calls_become_the_engines() {
        let mut calls = bars();
        calls.push(page(
            "clip.set",
            json!({ "project": "song", "id": "c1", "blob": "a.wav" }),
        ));
        calls.push(page(
            "clip.set",
            json!({ "project": "song", "id": "c2", "blob": "late" }),
        ));
        let insert = |id: &str, plugin: &str, state: Value| json!({ "id": id, "plugin": plugin, "state": state });
        calls.push(page(
            "insert.set",
            json!({ "project": "song", "kind": "track", "id": "a1", "inserts": [
                insert("runs", "clap:x", json!("old")),
                insert("saved", "clap:x", json!("old")),
                insert("gone", "clap:none", Value::Null),
                insert("off", "clap:x", Value::Null),
                insert("late", "clap:x", json!("late")),
            ] }),
        ));
        let who = |insert: &str| json!({ "project": "song", "kind": "track", "id": "a1", "insert": insert });
        let song = names(calls, &[who("off")]).unwrap();
        assert_eq!(song.calls.len(), 5);
        assert_eq!(song.calls[3].1["path"], "a.wav");
        assert_eq!(
            song.notes.clips,
            [json!({ "id": "c2", "state": "waiting" })]
        );
        let given = song.calls[4].1["inserts"].as_array().unwrap();
        let states: Vec<_> = given.iter().map(|i| (&i["id"], &i["state"])).collect();
        assert_eq!(
            states,
            [
                (&json!("runs"), &json!("C:/now.state")),
                (&json!("saved"), &json!("old"))
            ]
        );
        assert_eq!(song.who[&2], who("saved"));
        assert_eq!(given[1]["crumb"], 2);
        let left: Vec<_> = (song.notes.inserts.iter())
            .map(|i| (i["insert"].as_str().unwrap(), i["state"].as_str().unwrap()))
            .collect();
        assert_eq!(
            left,
            [("gone", "missing"), ("late", "waiting"), ("off", "stopped")]
        );
        assert_eq!((song.count("insert.set"), song.count("clip.set")), (2, 1));

        let chain = json!({ "project": "song", "kind": "master", "inserts": [{ "id": "fx" }] });
        assert_eq!(
            all_inserts(&[page("insert.set", chain)]),
            [json!({ "project": "song", "kind": "master", "insert": "fx" })]
        );
        for bad in ["transport.play", "render.start", "send.set"] {
            assert!(names(vec![page(bad, json!({}))], &[]).is_err(), "{bad}");
        }
        let path = page("clip.set", json!({ "id": "c", "path": "C:/secret.wav" }));
        assert!(names(vec![path], &[]).is_err());
    }

    #[test]
    fn a_song_becomes_a_file_in_place_of_the_old_one() {
        let folder = Folder::new("done");
        let exports = folder.exports();
        let spec = folder.spec(24);
        std::fs::write(&spec.target, "old").unwrap();
        let calls = names(bars(), &[]).unwrap().calls;
        let view = run(&exports, &spec, calls, HashMap::new());
        assert_eq!(view.phase, Phase::Done, "{view:?}");
        let result = view.result.unwrap();
        // Two bars, and what rings.
        assert!(result["frames"].as_u64().unwrap() >= 192_000, "{result}");
        assert_eq!(result["overs"], 0);
        assert!(result["loudness"].as_f64().unwrap() < 0.0);
        let written = std::fs::read(&spec.target).unwrap();
        assert_eq!(&written[..4], b"RIFF");
        assert_eq!(result["size"], written.len());
        assert_eq!(folder.files("out"), ["夜の坂道.wav"]);
        assert_eq!(folder.files("work"), [""; 0]);
        exports.dismiss();
        assert_eq!(exports.status(), None);
    }

    #[test]
    fn every_format_is_written() {
        let folder = Folder::new("formats");
        let exports = folder.exports();
        for (kind, begins, at) in [
            (Kind::Flac, &b"fLaC"[..], 0),
            (Kind::Mp3, b"ID3", 0),
            (Kind::Aac, b"ftyp", 4),
        ] {
            let mut spec = folder.spec(24);
            spec.format.kind = kind;
            spec.target.set_extension(kind.file().0);
            let calls = names(bars(), &[]).unwrap().calls;
            let view = run(&exports, &spec, calls, HashMap::new());
            assert_eq!(view.phase, Phase::Done, "{view:?}");
            let result = view.result.unwrap();
            assert_eq!(result["format"], json!(kind));
            let written = std::fs::read(&spec.target).unwrap();
            assert!(written[at..].starts_with(begins), "{kind:?}");
            assert_eq!(result["size"], written.len());
            exports.dismiss();
        }
        assert_eq!(
            folder.files("out"),
            ["夜の坂道.flac", "夜の坂道.m4a", "夜の坂道.mp3"]
        );
        let format = |kind, bits| Format {
            kind,
            bits,
            ..Format::default()
        };
        assert!(format(Kind::Wav, 32).check(96_000));
        assert!(!format(Kind::Flac, 32).check(48_000));
        assert!(!format(Kind::Mp3, 16).check(96_000));
    }

    #[test]
    fn a_target_loudness_reaches_the_engine() {
        let folder = Folder::new("loudness");
        let exports = folder.exports();
        let mut spec = folder.spec(24);
        spec.level = Level {
            align: true,
            lufs: -30.0,
        };
        let calls = names(bars(), &[]).unwrap().calls;
        let view = run(&exports, &spec, calls, HashMap::new());
        let result = view.result.unwrap();
        assert_eq!(
            (&result["lufs"], &result["loudness"], &result["capped"]),
            (&json!(-30.0), &json!(-30.0), &json!(false))
        );
        let level = |lufs| Level { align: true, lufs };
        assert!(level(-14.0).check());
        assert!(!level(-3.0).check() && !level(f64::NAN).check());
    }

    #[test]
    fn a_plugin_that_crashes_is_named_and_the_old_file_stays() {
        let folder = Folder::new("crash");
        let exports = folder.exports();
        let spec = folder.spec(16);
        std::fs::write(&spec.target, "old").unwrap();
        let clap = test_clap().display().to_string();
        let state = fault_state(1);
        let mut calls = bars();
        calls.push(page(
            "insert.set",
            json!({ "project": "song", "kind": "master", "inserts": [
                { "id": "fx1", "plugin": "clap:x", "state": "s" }
            ] }),
        ));
        let names = Names {
            plugin: &|_| Some((clap.clone(), "io.github.mrkkkkk.ice-test-gain".into())),
            blob: &|_| Ok(Some(state.clone())),
            live: &|_, _| None,
        };
        let song = song_calls(calls, &[], &names).unwrap();
        let mut calls = song.calls;
        // The file's only plugin.
        let inserts = calls[3].1.get_mut("inserts").unwrap();
        inserts[0].as_object_mut().unwrap().remove("plugin");
        let view = run(&exports, &spec, calls, song.who);
        assert_eq!(view.phase, Phase::Failed, "{view:?}");
        let why = view.failure.unwrap();
        assert_eq!(why.reason, "plugin", "{why:?}");
        assert_eq!(
            why.insert,
            Some(json!({ "project": "song", "kind": "master", "insert": "fx1" }))
        );
        assert_eq!(std::fs::read(&spec.target).unwrap(), b"old");
        assert_eq!(folder.files("out"), ["夜の坂道.wav"]);
        assert_eq!(folder.files("work"), [""; 0]);
    }

    #[test]
    fn one_given_up_leaves_nothing_and_another_can_begin() {
        let folder = Folder::new("cancel");
        let exports = folder.exports();
        let mut spec = folder.spec(24);
        // Half an hour: not over before it is given up.
        spec.end_tick = 7_680 * 450;
        let calls = names(bars(), &[]).unwrap().calls;
        let giving_up = {
            let exports = exports.clone();
            std::thread::spawn(move || {
                let until = Instant::now() + Duration::from_secs(20);
                while !(exports.status()).is_some_and(|v| v.progress > 0.0) {
                    assert!(Instant::now() < until);
                    std::thread::sleep(Duration::from_millis(5));
                }
                assert!(exports.begin("s1", Kind::Wav).is_err(), "one at a time");
                exports.cancel();
            })
        };
        let view = run(&exports, &spec, calls.clone(), HashMap::new());
        giving_up.join().unwrap();
        assert_eq!(view.phase, Phase::Cancelled, "{view:?}");
        assert_eq!(folder.files("out"), [""; 0]);
        assert_eq!(folder.files("work"), [""; 0]);
        let again = run(&exports, &folder.spec(32), calls, HashMap::new());
        assert_eq!(again.phase, Phase::Done, "{again:?}");
    }

    #[test]
    fn a_run_that_panics_ends_as_failed() {
        let folder = Folder::new("panic");
        let exports = folder.exports();
        let spec = folder.spec(24);
        exports.choose("s1", spec.target.clone());
        exports.begin("s1", Kind::Wav).unwrap();
        exports.run(&spec, |_| panic!("on purpose"));
        assert_eq!(exports.status().unwrap().phase, Phase::Failed);
        assert_eq!(folder.files("out"), [""; 0]);
        assert!(exports.begin("s1", Kind::Wav).is_ok());
    }

    #[test]
    fn a_place_that_cannot_be_written_is_said_at_once() {
        let folder = Folder::new("place");
        let exports = folder.exports();
        assert!(exports.begin("s1", Kind::Wav).is_err(), "no place chosen");
        let mut spec = folder.spec(24);
        spec.target = folder.0.join("none").join("a.wav");
        let view = run(&exports, &spec, Vec::new(), HashMap::new());
        assert_eq!(view.failure.unwrap().reason, "cannotWrite");
        assert_eq!(folder.files("work"), [""; 0]);
    }

    #[test]
    fn what_a_disk_lacks() {
        let spec = Folder::new("room").spec(24);
        let (work, file) = spec.needs();
        assert_eq!((work, file), (192_000 * 8, 192_000 * 6));
        let mut lossy = spec.clone();
        lossy.format.kind = Kind::Mp3;
        assert_eq!(lossy.needs(), (work, 5 * 40_000));
        let mut long = spec.clone();
        long.seconds = 1e20;
        assert!(long.needs().1 > file);
        assert_eq!(short((80, 60), (Some(100), Some(100)), false), None);
        assert_eq!(short((80, 60), (Some(100), Some(100)), true), Some(40));
        assert_eq!(short((80, 60), (Some(100), Some(50)), false), Some(10));
        assert_eq!(short((80, 60), (None, None), true), None);
        if cfg!(windows) {
            assert!(free_bytes(&std::env::temp_dir()).unwrap() > 0);
        }
    }

    #[test]
    fn the_choices_are_kept() {
        let folder = Folder::new("kept");
        let exports = folder.exports();
        assert_eq!(exports.settings(), Settings::default());
        let named = exports.place("s1", "A/B: \"夏\"...", Kind::Wav);
        assert_eq!(named.file_name().unwrap(), "A_B_ _夏_.wav");
        assert_eq!(file_name(" .. ", Kind::Aac), "song.m4a");
        exports.choose("s1", folder.0.join("out").join("x.wav"));
        assert!(exports.begin("s1", Kind::Mp3).is_err(), "chosen as a WAV");
        assert_eq!(
            exports.place("s1", "夏", Kind::Mp3),
            folder.0.join("out").join("夏.mp3")
        );
        // As an app of before other formats wrote it.
        let file = folder.0.join("export.json");
        let old = std::fs::read_to_string(&file).unwrap();
        let mut old: Map<String, Value> = serde_json::from_str(&old).unwrap();
        old.retain(|k, _| !["format", "kbps", "align", "lufs"].contains(&k.as_str()));
        old.insert("bits".into(), 16.into());
        std::fs::write(&file, Value::Object(old).to_string()).unwrap();
        assert_eq!(
            exports.settings().format,
            Format {
                bits: 16,
                ..Format::default()
            }
        );
        assert_eq!(exports.settings().level, Level::default());
        exports.change_settings(|s| {
            s.rate = 96_000;
            s.level.align = true;
        });
        // The next start of the app.
        let exports = folder.exports();
        assert_eq!(exports.settings().rate, 96_000);
        assert!(exports.settings().level.align);
        assert_eq!(
            exports.place("s1", "夏", Kind::Wav),
            folder.0.join("out").join("夏.wav")
        );
        assert_ne!(
            exports.place("s2", "夏", Kind::Wav).parent(),
            Some(&*folder.0.join("out"))
        );
        std::fs::write(folder.0.join("export.json"), r#"{"bits":8}"#).unwrap();
        assert_eq!(exports.settings(), Settings::default());

        assert!(within(&folder.0.join("out/a.wav"), &folder.0));
        assert!(!within(&folder.0.join("a.wav"), &folder.0.join("out")));
    }
}
