//! The plugins on this device (D7-2, docs/mix-design.md §3 「探す」):
//! `ice-engine --list <folders>` finds the files without loading them, then
//! each VST3 / CLAP file is loaded by `ice-engine --scan <file>` in a
//! process of its own, so a plugin that crashes or hangs while loading
//! never takes the app (or the running engine) down: no answer within
//! [`SCAN_TIMEOUT`] or a crash = 「読み込みで止まった」. VST2 files are
//! listed, never loaded.
//!
//! The results are this installation's, `plugins.json` in the app config
//! folder (written through a temp name): a file is tried again only when
//! its modified time or size changes, or when asked (「もう一度試す」).

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};

use crate::send::BRIDGE;

/// How long one file may take to load before it counts as stuck.
const SCAN_TIMEOUT: Duration = Duration::from_secs(10);
/// How long listing the folders may take (it reads no plugin).
const LIST_TIMEOUT: Duration = Duration::from_secs(60);
/// The most of a run's output that is read (a list of 5000 files fits).
const MAX_OUTPUT: u64 = 4 << 20;
/// How long the output may still come after the process ended.
const OUTPUT_GRACE: Duration = Duration::from_millis(500);

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Paths {
    #[serde(default)]
    pub vst3: Vec<String>,
    #[serde(default)]
    pub clap: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub format: String,
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub kind: String,
}

/// What loading a file gave.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Outcome {
    /// It loaded; its plugins (none = the file holds no plugin we can use).
    Ok { plugins: Vec<PluginInfo> },
    /// It crashed, hung or refused to load: `reason` = `timeout`, `crash`
    /// (with the exit code) or `error` (with the engine's message).
    Failed {
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// A VST2 plugin: not supported, never loaded.
    Vst2,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub format: String,
    /// Milliseconds since 1970 (0 = unknown).
    pub modified: u64,
    pub size: u64,
    #[serde(flatten)]
    pub outcome: Outcome,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    #[serde(default)]
    v: u32,
    /// The folders added by hand (the defaults are not stored).
    #[serde(default)]
    paths: Paths,
    #[serde(default)]
    files: BTreeMap<String, FileEntry>,
    /// When the last whole search ended (ms since 1970).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scanned_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub path: String,
    /// One of the standard folders: cannot be taken off.
    pub default: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Places {
    pub vst3: Vec<Place>,
    pub clap: Vec<Place>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct Progress {
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub path: String,
    #[serde(flatten)]
    pub entry: FileEntry,
}

/// What `plugins_status` answers.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginsStatus {
    pub paths: Places,
    pub files: Vec<FileView>,
    /// While a search runs; none otherwise.
    pub scanning: Option<Progress>,
    pub scanned_at: Option<u64>,
    /// Why the last search could not list the folders.
    pub error: Option<String>,
}

#[derive(Default)]
struct Inner {
    saved: Saved,
    scanning: Option<Progress>,
    /// A file 「もう一度試す」 is loading.
    retrying: bool,
    error: Option<String>,
}

impl Inner {
    /// A search or a retry runs: nothing else may change the results.
    fn busy(&self) -> Result<(), String> {
        if self.scanning.is_some() || self.retrying {
            Err("探している途中です".into())
        } else {
            Ok(())
        }
    }
}

pub struct Plugins {
    program: PathBuf,
    file: Option<PathBuf>,
    defaults: Paths,
    inner: Arc<Mutex<Inner>>,
    /// One write of `plugins.json` at a time, each of the latest results.
    saving: Mutex<()>,
}

/// The bridge as SYNCROOM Ver.2 names it.
const BRIDGE_FILE: &str = "syncroom_vst_bridge2.vst3";

/// The standard folders (VST3 and CLAP specs): the shared ones under
/// `%CommonProgramFiles%` and the per-user ones under `%LOCALAPPDATA%`.
pub fn default_paths() -> Paths {
    let common = std::env::var("CommonProgramFiles")
        .unwrap_or_else(|_| r"C:\Program Files\Common Files".into());
    let mut paths = Paths {
        vst3: vec![format!(r"{common}\VST3")],
        clap: vec![format!(r"{common}\CLAP")],
    };
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        paths.vst3.push(format!(r"{local}\Programs\Common\VST3"));
        paths.clap.push(format!(r"{local}\Programs\Common\CLAP"));
    }
    paths
}

/// The sidecar next to this exe (as for the engine), with the results in
/// `config_dir/plugins.json`.
pub fn state(config_dir: Option<PathBuf>) -> Plugins {
    let name = if cfg!(windows) {
        "ice-engine.exe"
    } else {
        "ice-engine"
    };
    let program = std::env::current_exe()
        .map(|p| p.with_file_name(name))
        .unwrap_or_else(|_| PathBuf::from(name));
    Plugins::new(
        program,
        config_dir.map(|d| d.join("plugins.json")),
        default_paths(),
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The modified time and size that tell a changed file: for a `.vst3`
/// bundle, the binary the engine loads (`X.vst3/Contents/x86_64-win/X.vst3`,
/// as `vst3.rs` `library_path`) when it is there, as a folder's own time
/// does not move when a file inside it is replaced.
fn stamp(path: &Path) -> (u64, u64) {
    let mut target = path.to_path_buf();
    if path.is_dir() {
        let inner = path
            .join("Contents")
            .join("x86_64-win")
            .join(path.file_name().unwrap_or_default());
        if inner.is_file() {
            target = inner;
        }
    }
    match std::fs::metadata(&target) {
        Ok(meta) => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            (modified, if meta.is_dir() { 0 } else { meta.len() })
        }
        Err(_) => (0, 0),
    }
}

/// How a run of the engine ended.
#[derive(Debug, PartialEq)]
enum Run {
    /// It exited: its exit code and what it printed.
    Exited { code: Option<i32>, out: String },
    /// No end within the time given: killed.
    TimedOut,
}

/// Runs the engine with `args`, killed after `limit`.
fn run(program: &Path, args: &[&str], limit: Duration) -> Result<Run, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("エンジン（{}）を起動できません: {e}", program.display()))?;
    // Lines go through a channel, so a pipe a plugin's own child keeps
    // open never holds this up (the reader thread is then left to end
    // whenever the pipe does); at most `MAX_OUTPUT` bytes are read.
    let stdout = child.stdout.take().expect("piped");
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout.take(MAX_OUTPUT));
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let until = Instant::now() + limit;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) => break None,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e.to_string());
            }
        }
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        return Ok(Run::TimedOut);
    };
    // What it printed: until the pipe closes, or `OUTPUT_GRACE` after the
    // last line.
    let mut out = String::new();
    while let Ok(line) = rx.recv_timeout(OUTPUT_GRACE) {
        out.push_str(&line);
        out.push('\n');
    }
    Ok(Run::Exited {
        code: status.code(),
        out,
    })
}

/// The last line of `out` that is a JSON object.
fn answer(out: &str) -> Option<Value> {
    out.lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .find(Value::is_object)
}

/// What a `--scan` run says about its file.
fn outcome_of(run: Run) -> Outcome {
    let (code, out) = match run {
        Run::TimedOut => {
            return Outcome::Failed {
                reason: "timeout".into(),
                detail: None,
            };
        }
        Run::Exited { code, out } => (code, out),
    };
    match answer(&out) {
        Some(value) if value.get("plugins").is_some() => {
            match serde_json::from_value::<Vec<PluginInfo>>(value["plugins"].clone()) {
                Ok(plugins) => Outcome::Ok { plugins },
                Err(e) => Outcome::Failed {
                    reason: "error".into(),
                    detail: Some(e.to_string()),
                },
            }
        }
        Some(value) if value.get("error").is_some() => Outcome::Failed {
            reason: "error".into(),
            detail: value["error"].as_str().map(str::to_string),
        },
        _ => Outcome::Failed {
            reason: "crash".into(),
            detail: code.map(|c| format!("0x{:08X}", c as u32)),
        },
    }
}

/// Lists the plugin files under `roots`: (path, format) pairs.
fn list(program: &Path, roots: &[String]) -> Result<Vec<(String, String)>, String> {
    let json = serde_json::to_string(roots).map_err(|e| e.to_string())?;
    let out = match run(program, &["--list", &json], LIST_TIMEOUT)? {
        Run::TimedOut => return Err("フォルダを調べ終わりませんでした".into()),
        Run::Exited { out, .. } => out,
    };
    let value = answer(&out).ok_or("エンジンが答えませんでした")?;
    let files = value["files"]
        .as_array()
        .ok_or("エンジンの答えが読めません")?;
    Ok(files
        .iter()
        .filter_map(|f| Some((f["path"].as_str()?.into(), f["format"].as_str()?.into())))
        .collect())
}

/// Loads (or not) one file: VST2 never.
fn try_file(program: &Path, path: &str, format: &str) -> FileEntry {
    let (modified, size) = stamp(Path::new(path));
    let outcome = if format == "vst2" {
        Outcome::Vst2
    } else {
        match run(program, &["--scan", path], SCAN_TIMEOUT) {
            Ok(run) => outcome_of(run),
            Err(e) => Outcome::Failed {
                reason: "error".into(),
                detail: Some(e),
            },
        }
    };
    FileEntry {
        format: format.into(),
        modified,
        size,
        outcome,
    }
}

/// Whether a file listed now needs loading again: new, changed, or a
/// different format than what it was read as.
fn needs_scan(known: Option<&FileEntry>, format: &str, modified: u64, size: u64) -> bool {
    match known {
        None => true,
        Some(entry) => entry.format != format || entry.modified != modified || entry.size != size,
    }
}

/// [`BRIDGE`]'s class id alone.
fn bridge_id() -> &'static str {
    BRIDGE.trim_start_matches("vst3:")
}

fn is_bridge(outcome: &Outcome) -> bool {
    matches!(outcome, Outcome::Ok { plugins }
        if plugins.iter().any(|p| p.id.eq_ignore_ascii_case(bridge_id())))
}

impl Plugins {
    pub fn new(program: PathBuf, file: Option<PathBuf>, defaults: Paths) -> Self {
        let saved = file
            .as_ref()
            .and_then(|f| std::fs::read_to_string(f).ok())
            .and_then(|t| serde_json::from_str::<Saved>(&t).ok())
            .unwrap_or_default();
        Self {
            program,
            file,
            defaults,
            inner: Arc::new(Mutex::new(Inner {
                saved,
                ..Inner::default()
            })),
            saving: Mutex::new(()),
        }
    }

    fn roots(&self, saved: &Saved) -> Vec<String> {
        let mut roots: Vec<String> = Vec::new();
        for path in self
            .defaults
            .vst3
            .iter()
            .chain(&self.defaults.clap)
            .chain(&saved.paths.vst3)
            .chain(&saved.paths.clap)
        {
            if !roots.iter().any(|r| r.eq_ignore_ascii_case(path)) {
                roots.push(path.clone());
            }
        }
        roots
    }

    /// The file and the plugin id of `plugin` as an insert line names it
    /// (`vst3:<class id>`, any case, or `clap:<plugin id>`), among the files
    /// that loaded; none when this device does not have it.
    pub fn find(&self, plugin: &str) -> Option<(String, String)> {
        let (format, id) = plugin.split_once(':')?;
        if !matches!(format, "vst3" | "clap") || id.is_empty() {
            return None;
        }
        let inner = self.inner.lock().unwrap();
        inner.saved.files.iter().find_map(|(path, entry)| {
            let Outcome::Ok { plugins } = &entry.outcome else {
                return None;
            };
            plugins
                .iter()
                .find(|p| {
                    p.format == format
                        && if format == "vst3" {
                            p.id.eq_ignore_ascii_case(id)
                        } else {
                            p.id == id
                        }
                })
                .map(|p| (path.clone(), p.id.clone()))
        })
    }

    /// The SYNCROOM bridge's file and plugin id (D8-4): the file chosen by
    /// hand while it is there, else the one a search found, else the one
    /// SYNCROOM's own name gives in a standard folder (looked into once, so
    /// no search is needed first).
    pub fn bridge(&self, picked: Option<&str>) -> Option<(String, String)> {
        if let Some(path) = picked.filter(|p| Path::new(p).exists()) {
            return Some((path.into(), bridge_id().into()));
        }
        let found = self
            .find(BRIDGE)
            .filter(|(path, _)| Path::new(path).exists());
        if found.is_some() {
            return found;
        }
        self.defaults.vst3.iter().find_map(|folder| {
            let path = Path::new(folder).join(BRIDGE_FILE);
            if !path.exists() {
                return None;
            }
            let (modified, size) = stamp(&path);
            let path = path.display().to_string();
            let known = self.inner.lock().unwrap().saved.files.get(&path).cloned();
            let entry = match known {
                Some(entry) if !needs_scan(Some(&entry), "vst3", modified, size) => entry,
                _ => {
                    let entry = try_file(&self.program, &path, "vst3");
                    // A search that runs writes its own results.
                    let kept = {
                        let mut inner = self.inner.lock().unwrap();
                        let free = inner.busy().is_ok();
                        if free {
                            inner.saved.files.insert(path.clone(), entry.clone());
                        }
                        free
                    };
                    if kept && let Err(e) = self.save() {
                        log::warn!("plugins.json: {e}");
                    }
                    entry
                }
            };
            is_bridge(&entry.outcome).then(|| (path, bridge_id().into()))
        })
    }

    /// The bridge at `path`: the `.vst3` itself (a file or a bundle's
    /// folder), or a folder that holds it. Only files named after SYNCROOM
    /// are loaded to look.
    pub fn check_bridge(&self, path: &str) -> Result<String, String> {
        let is_vst3 = |p: &str| {
            Path::new(p)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("vst3"))
        };
        let files = if is_vst3(path) {
            vec![path.to_string()]
        } else {
            let named = |p: &str| {
                Path::new(p)
                    .file_name()
                    .is_some_and(|n| n.to_string_lossy().to_lowercase().contains("syncroom"))
            };
            list(&self.program, &[path.to_string()])?
                .into_iter()
                .filter(|(p, format)| format == "vst3" && named(p))
                .map(|(p, _)| p)
                .collect()
        };
        let mut why = "SYNCROOM のブリッジ（syncroom_vst_bridge2.vst3）ではありません".to_string();
        for file in files {
            match try_file(&self.program, &file, "vst3").outcome {
                outcome if is_bridge(&outcome) => return Ok(file),
                Outcome::Failed { reason, detail } => {
                    why = format!("読み込めませんでした: {}", detail.unwrap_or(reason));
                }
                _ => {}
            }
        }
        Err(why)
    }

    pub fn status(&self) -> PluginsStatus {
        let inner = self.inner.lock().unwrap();
        let places = |defaults: &[String], extra: &[String]| -> Vec<Place> {
            defaults
                .iter()
                .map(|p| Place {
                    path: p.clone(),
                    default: true,
                })
                .chain(extra.iter().map(|p| Place {
                    path: p.clone(),
                    default: false,
                }))
                .collect()
        };
        PluginsStatus {
            paths: Places {
                vst3: places(&self.defaults.vst3, &inner.saved.paths.vst3),
                clap: places(&self.defaults.clap, &inner.saved.paths.clap),
            },
            files: inner
                .saved
                .files
                .iter()
                .map(|(path, entry)| FileView {
                    path: path.clone(),
                    entry: entry.clone(),
                })
                .collect(),
            scanning: inner.scanning,
            scanned_at: inner.saved.scanned_at,
            error: inner.error.clone(),
        }
    }

    /// Writes the latest results (read under the write's own lock, so a
    /// slower earlier write never lands after a later one).
    fn save(&self) -> Result<(), String> {
        let Some(file) = &self.file else {
            return Ok(());
        };
        let _one = self.saving.lock().unwrap();
        let saved = self.inner.lock().unwrap().saved.clone();
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = file.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, file).map_err(|e| e.to_string())
    }

    /// Starts a search on a thread of its own (nothing when one runs).
    /// `force`: every file is loaded again, changed or not.
    pub fn scan(self: &Arc<Self>, force: bool) -> PluginsStatus {
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.busy().is_ok() {
                inner.scanning = Some(Progress::default());
                inner.error = None;
                let this = self.clone();
                std::thread::spawn(move || this.run_scan(force));
            }
        }
        self.status()
    }

    fn run_scan(&self, force: bool) {
        let roots = self.roots(&self.inner.lock().unwrap().saved);
        let files = match list(&self.program, &roots) {
            Ok(files) => files,
            Err(e) => {
                let mut inner = self.inner.lock().unwrap();
                inner.scanning = None;
                inner.error = Some(e);
                return;
            }
        };
        {
            let mut inner = self.inner.lock().unwrap();
            // Files no longer found are forgotten.
            inner
                .saved
                .files
                .retain(|path, _| files.iter().any(|(p, _)| p == path));
            inner.scanning = Some(Progress {
                done: 0,
                total: files.len(),
            });
        }
        for (n, (path, format)) in files.iter().enumerate() {
            let (modified, size) = stamp(Path::new(path));
            let known = self.inner.lock().unwrap().saved.files.get(path).cloned();
            if force || needs_scan(known.as_ref(), format, modified, size) {
                let entry = try_file(&self.program, path, format);
                self.inner
                    .lock()
                    .unwrap()
                    .saved
                    .files
                    .insert(path.clone(), entry);
            }
            self.inner.lock().unwrap().scanning = Some(Progress {
                done: n + 1,
                total: files.len(),
            });
        }
        {
            let mut inner = self.inner.lock().unwrap();
            inner.saved.v = 1;
            inner.saved.scanned_at = Some(now_ms());
        }
        let saved_ok = self.save();
        let mut inner = self.inner.lock().unwrap();
        inner.scanning = None;
        if let Err(e) = saved_ok {
            log::warn!("plugins.json: {e}");
            inner.error = Some(format!("結果を保存できません: {e}"));
        }
    }

    /// Loads one known file again (「もう一度試す」) and waits for it.
    pub fn retry(&self, path: &str) -> Result<PluginsStatus, String> {
        let format = {
            let mut inner = self.inner.lock().unwrap();
            inner.busy()?;
            let format = inner
                .saved
                .files
                .get(path)
                .map(|e| e.format.clone())
                .ok_or_else(|| format!("見つかっていないファイルです: {path}"))?;
            inner.retrying = true;
            format
        };
        let entry = try_file(&self.program, path, &format);
        {
            let mut inner = self.inner.lock().unwrap();
            inner.saved.files.insert(path.into(), entry);
            inner.retrying = false;
        }
        self.save()?;
        Ok(self.status())
    }

    /// Adds a folder to search for `format` (`vst3` / `clap`); one already
    /// there changes nothing.
    pub fn add_path(&self, format: &str, path: &str) -> Result<PluginsStatus, String> {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.busy()?;
            let known = self.roots(&inner.saved);
            let list = match format {
                "vst3" => &mut inner.saved.paths.vst3,
                "clap" => &mut inner.saved.paths.clap,
                _ => return Err(format!("unknown format: {format}")),
            };
            if !known.iter().any(|r| r.eq_ignore_ascii_case(path)) {
                list.push(path.into());
            }
        }
        self.save()?;
        Ok(self.status())
    }

    /// Takes a folder added by hand off (the standard ones stay).
    pub fn remove_path(&self, format: &str, path: &str) -> Result<PluginsStatus, String> {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.busy()?;
            let list = match format {
                "vst3" => &mut inner.saved.paths.vst3,
                "clap" => &mut inner.saved.paths.clap,
                _ => return Err(format!("unknown format: {format}")),
            };
            list.retain(|p| p != path);
        }
        self.save()?;
        Ok(self.status())
    }
}

#[tauri::command]
pub fn plugins_status(plugins: State<'_, Arc<Plugins>>) -> PluginsStatus {
    plugins.status()
}

#[tauri::command]
pub fn plugins_scan(plugins: State<'_, Arc<Plugins>>, force: Option<bool>) -> PluginsStatus {
    plugins.scan(force.unwrap_or(false))
}

#[tauri::command(async)]
pub fn plugins_retry(
    plugins: State<'_, Arc<Plugins>>,
    path: String,
) -> Result<PluginsStatus, String> {
    plugins.retry(&path)
}

/// Opens the OS folder picker and adds what was chosen (cancelled = no
/// change).
#[tauri::command(async)]
pub fn plugins_add_path(
    app: AppHandle,
    plugins: State<'_, Arc<Plugins>>,
    format: String,
) -> Result<PluginsStatus, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("プラグインを探す場所を選ぶ")
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.display().to_string());
    match picked {
        Some(path) => plugins.add_path(&format, &path),
        None => Ok(plugins.status()),
    }
}

#[tauri::command(async)]
pub fn plugins_remove_path(
    plugins: State<'_, Arc<Plugins>>,
    format: String,
    path: String,
) -> Result<PluginsStatus, String> {
    plugins.remove_path(&format, &path)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The engine `npm run build:engine -w apps/desktop` put in `binaries/`.
    fn engine() -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries");
        std::fs::read_dir(&dir)
            .expect("run `npm run build:engine -w apps/desktop` first")
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("ice-engine-"))
            })
            .expect("binaries/ice-engine-<triple>")
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "band-sheets-plugins-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_run_tells_plugins_errors_crashes_and_hangs_apart() {
        let plugins =
            r#"{"plugins":[{"format":"clap","id":"a","name":"A","vendor":"V","kind":"effect"}]}"#;
        assert_eq!(
            outcome_of(Run::Exited {
                code: Some(0),
                out: format!("noise\n{plugins}\n"),
            }),
            Outcome::Ok {
                plugins: vec![PluginInfo {
                    format: "clap".into(),
                    id: "a".into(),
                    name: "A".into(),
                    vendor: "V".into(),
                    kind: "effect".into(),
                }],
            }
        );
        assert_eq!(
            outcome_of(Run::Exited {
                code: Some(0),
                out: r#"{"error":"no entry"}"#.into(),
            }),
            Outcome::Failed {
                reason: "error".into(),
                detail: Some("no entry".into()),
            }
        );
        assert_eq!(
            outcome_of(Run::Exited {
                code: Some(-1073741819),
                out: String::new(),
            }),
            Outcome::Failed {
                reason: "crash".into(),
                detail: Some("0xC0000005".into()),
            }
        );
        assert_eq!(
            outcome_of(Run::TimedOut),
            Outcome::Failed {
                reason: "timeout".into(),
                detail: None,
            }
        );
    }

    #[test]
    fn a_file_is_loaded_again_only_when_it_changed() {
        let entry = FileEntry {
            format: "clap".into(),
            modified: 10,
            size: 20,
            outcome: Outcome::Vst2,
        };
        assert!(needs_scan(None, "clap", 10, 20));
        assert!(!needs_scan(Some(&entry), "clap", 10, 20));
        assert!(needs_scan(Some(&entry), "clap", 11, 20));
        assert!(needs_scan(Some(&entry), "clap", 10, 21));
        assert!(needs_scan(Some(&entry), "vst3", 10, 20));
    }

    #[test]
    fn the_saved_file_reads_back() {
        let entry = FileEntry {
            format: "vst3".into(),
            modified: 1,
            size: 2,
            outcome: Outcome::Failed {
                reason: "timeout".into(),
                detail: None,
            },
        };
        let json = serde_json::to_value(&entry).unwrap();
        assert_eq!(json["state"], "failed");
        assert_eq!(json["reason"], "timeout");
        assert_eq!(serde_json::from_value::<FileEntry>(json).unwrap(), entry);
    }

    #[test]
    fn a_search_finds_files_keeps_results_and_forgets_gone_files() {
        let dir = temp("search");
        let folder = dir.join("plugins");
        std::fs::create_dir_all(&folder).unwrap();
        // Not a plugin at all: the engine refuses it, apart.
        std::fs::write(folder.join("broken.clap"), b"not a plugin").unwrap();
        let config = dir.join("plugins.json");
        let plugins = Arc::new(Plugins::new(
            engine(),
            Some(config.clone()),
            Paths::default(),
        ));
        plugins
            .add_path("clap", &folder.display().to_string())
            .unwrap();
        // Adding it again (any case) changes nothing.
        let status = plugins
            .add_path("vst3", &folder.display().to_string().to_uppercase())
            .unwrap();
        assert_eq!(status.paths.clap.len(), 1);
        assert!(status.paths.vst3.is_empty());

        let wait = |plugins: &Arc<Plugins>| {
            let until = Instant::now() + Duration::from_secs(30);
            loop {
                let status = plugins.status();
                if status.scanning.is_none() {
                    return status;
                }
                assert!(Instant::now() < until, "the search did not end");
                std::thread::sleep(Duration::from_millis(50));
            }
        };
        plugins.scan(false);
        let status = wait(&plugins);
        assert_eq!(status.error, None);
        assert!(status.scanned_at.is_some());
        assert_eq!(status.files.len(), 1);
        let file = &status.files[0];
        assert!(file.path.ends_with("broken.clap"));
        assert!(matches!(&file.entry.outcome, Outcome::Failed { reason, .. } if reason == "error"));

        // Read back by a new instance (the app started again).
        let again = Arc::new(Plugins::new(
            engine(),
            Some(config.clone()),
            Paths::default(),
        ));
        assert_eq!(again.status().files.len(), 1);
        assert_eq!(again.status().paths.clap.len(), 1);
        let status = again.retry(&file.path).unwrap();
        assert_eq!(status.files.len(), 1);
        assert!(again.retry("C:\\nowhere.clap").is_err());

        // A file gone is forgotten by the next search.
        std::fs::remove_file(folder.join("broken.clap")).unwrap();
        again.scan(false);
        assert!(wait(&again).files.is_empty());

        // The folder taken off.
        let status = again
            .remove_path("clap", &folder.display().to_string())
            .unwrap();
        assert!(status.paths.clap.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The engine's test plugins (`engine/test-plugins`), built here with
    /// cargo; a copy named `crash-on-scan` / `hang-on-scan` crashes / hangs
    /// while it is scanned.
    fn test_plugins() -> PathBuf {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
        let status = Command::new(cargo)
            .args(["build", "-p", "ice-test-vst3", "-p", "ice-test-clap"])
            .status()
            .expect("cargo runs");
        assert!(status.success(), "the test plugins build");
        std::env::var_os("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"))
            .join("debug")
    }

    #[test]
    fn a_file_that_is_not_the_bridge_is_refused() {
        let built = test_plugins();
        let dir = temp("bridge");
        let folder = dir.join("VSTPlugins");
        std::fs::create_dir_all(&folder).unwrap();
        // Named as the bridge, but another plugin.
        let file = folder.join(BRIDGE_FILE);
        std::fs::copy(built.join("ice_test_vst3.dll"), &file).unwrap();
        let file = file.display().to_string();
        let plugins = Plugins::new(
            engine(),
            None,
            Paths {
                vst3: vec![folder.display().to_string()],
                clap: Vec::new(),
            },
        );
        assert!(plugins.check_bridge(&file).is_err());
        assert!(plugins.check_bridge(&folder.display().to_string()).is_err());
        assert!(
            plugins
                .check_bridge(&dir.join("none").display().to_string())
                .is_err()
        );
        let broken = dir.join("broken.vst3");
        std::fs::write(&broken, "no plugin").unwrap();
        let why = plugins.check_bridge(&broken.display().to_string());
        assert!(why.unwrap_err().starts_with("読み込めませんでした"));
        // The standard folder is looked into without a search, and once.
        // (While a search runs, its results are left alone.)
        plugins.inner.lock().unwrap().scanning = Some(Progress::default());
        assert_eq!(plugins.bridge(None), None);
        assert!(plugins.status().files.is_empty());
        plugins.inner.lock().unwrap().scanning = None;
        assert_eq!(plugins.bridge(None), None);
        let read = plugins.status().files;
        assert_eq!(read.len(), 1);
        assert!(matches!(read[0].entry.outcome, Outcome::Ok { .. }));
        // A file chosen (it was checked then) is used while it is there.
        let gone = dir.join("gone.vst3").display().to_string();
        assert_eq!(plugins.bridge(Some(&gone)), None);
        assert_eq!(
            plugins.bridge(Some(&file)),
            Some((file.clone(), bridge_id().to_string()))
        );
        // One a search found.
        plugins.inner.lock().unwrap().saved.files.insert(
            file.clone(),
            FileEntry {
                format: "vst3".into(),
                modified: 1,
                size: 1,
                outcome: Outcome::Ok {
                    plugins: vec![PluginInfo {
                        format: "vst3".into(),
                        id: bridge_id().into(),
                        name: "SYNCROOM".into(),
                        vendor: "Yamaha".into(),
                        kind: "effect".into(),
                    }],
                },
            },
        );
        assert_eq!(plugins.bridge(None).unwrap().0, file);
        assert_eq!(plugins.bridge(Some(&gone)).unwrap().0, file);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_plugin_that_crashes_or_hangs_while_scanned_is_only_marked() {
        let built = test_plugins();
        let dir = temp("faults");
        let folder = dir.join("plugins");
        let inside = folder
            .join("ICE Test Gain.vst3")
            .join("Contents")
            .join("x86_64-win");
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::copy(
            built.join("ice_test_vst3.dll"),
            inside.join("ICE Test Gain.vst3"),
        )
        .unwrap();
        let clap = built.join("ice_test_clap.dll");
        for name in ["good", "crash-on-scan", "hang-on-scan"] {
            std::fs::copy(&clap, folder.join(format!("{name}.clap"))).unwrap();
        }
        let plugins = Arc::new(Plugins::new(
            engine(),
            Some(dir.join("plugins.json")),
            Paths {
                vst3: vec![folder.display().to_string()],
                clap: Vec::new(),
            },
        ));
        plugins.scan(false);
        // While it runs, nothing else changes the results.
        assert!(plugins.add_path("clap", r"D:\elsewhere").is_err());
        assert!(plugins.remove_path("vst3", r"D:\elsewhere").is_err());
        assert!(plugins.retry(r"D:\elsewhere\x.clap").is_err());
        let until = Instant::now() + Duration::from_secs(60);
        let status = loop {
            let status = plugins.status();
            if status.scanning.is_none() {
                break status;
            }
            assert!(Instant::now() < until, "the search did not end");
            std::thread::sleep(Duration::from_millis(100));
        };
        let outcome = |end: &str| {
            status
                .files
                .iter()
                .find(|f| f.path.ends_with(end))
                .unwrap_or_else(|| panic!("{end} not found"))
                .entry
                .outcome
                .clone()
        };
        for end in ["good.clap", "ICE Test Gain.vst3"] {
            let Outcome::Ok { plugins } = outcome(end) else {
                panic!("{end}: {:?}", outcome(end));
            };
            assert_eq!(plugins.len(), 1);
            assert_eq!(plugins[0].name, "ICE Test Gain");
            assert_eq!(plugins[0].vendor, "ICE tests");
            assert_eq!(plugins[0].kind, "effect");
        }
        // An insert line's plugin is found by format and id (a VST3 class id
        // in any case), only in a file that loaded.
        let Outcome::Ok { plugins: vst3 } = outcome("ICE Test Gain.vst3") else {
            unreachable!()
        };
        let Outcome::Ok { plugins: clap } = outcome("good.clap") else {
            unreachable!()
        };
        let lower = format!("vst3:{}", vst3[0].id.to_lowercase());
        let (path, id) = plugins.find(&lower).expect("the VST3 is found");
        assert!(path.ends_with("ICE Test Gain.vst3"), "{path}");
        assert_eq!(id, vst3[0].id);
        let (path, _) = plugins
            .find(&format!("clap:{}", clap[0].id))
            .expect("the CLAP is found");
        assert!(path.ends_with("good.clap"), "{path}");
        assert_eq!(plugins.find(&format!("vst3:{}", "0".repeat(32))), None);
        assert_eq!(
            plugins.find(&format!("clap:{}", clap[0].id.to_uppercase())),
            None
        );
        assert_eq!(plugins.find("vst2:x"), None);
        assert!(
            matches!(outcome("crash-on-scan.clap"), Outcome::Failed { reason, .. } if reason == "crash"),
            "{:?}",
            outcome("crash-on-scan.clap")
        );
        assert!(
            matches!(outcome("hang-on-scan.clap"), Outcome::Failed { reason, .. } if reason == "timeout"),
            "{:?}",
            outcome("hang-on-scan.clap")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
