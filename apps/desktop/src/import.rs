//! Audio files for clips (D12, docs/import-design.md §2): each file is read
//! by an `ice-engine --import` process of its own into a work file in
//! `<local data>/imports`, two at once at low priority, and goes into
//! `blobs/` like a take once the page asks for it ([`Imports::store`]).
//!
//! The page never names a file: what the person picked (or dropped) is a
//! batch kept here, and the page knows its number and the files' names.
//! A `.mid` file (D11, docs/midi-design.md §4) goes the same way, but is read
//! here: it is told by its content, gives a clip for each of its tracks, and
//! has no work file.
//!
//! Work files go when their file is stored, given up or failed; what an app
//! that died left behind goes at the next start.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};

use band_sheets_core::midi_file::{self, MidiFile};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State as Managed};

use crate::engine::{ClipRoom, Engine};
use crate::sync::Sync;

/// Files read at the same time.
const AT_ONCE: usize = 2;

/// A file that was read (what `--import` answers; a MIDI file has only
/// `midi`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub rate: u32,
    pub channels: u64,
    pub frames: u64,
    /// dB for the clip: the file was over 0 dB.
    pub gain: f64,
    /// … over what a clip's gain gives back.
    pub quieter: bool,
    pub source_channels: u64,
    /// An MP3 that may begin about 25 ms late.
    pub delay_unknown: bool,
    /// Seconds: `shiftedAt`, `holeAt`, `cutAt`; null = the file is whole.
    pub damage: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub midi: Option<MidiInfo>,
}

/// What a MIDI file makes in the song.
#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
pub struct MidiInfo {
    pub tracks: Vec<MidiTrackInfo>,
    /// Where the last note of all tracks ends, in ticks.
    pub end: u32,
    /// `MidiFile::tempos`.
    pub tempos: Vec<(u32, u32)>,
}

#[derive(Clone, Debug, PartialEq, Serialize, serde::Deserialize)]
pub struct MidiTrackInfo {
    pub name: String,
    pub drums: bool,
    pub program: Option<u8>,
    /// Its clip's file, once stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob: Option<String>,
}

impl MidiInfo {
    fn of(file: &MidiFile) -> Self {
        let tracks = file.tracks.iter().map(|t| MidiTrackInfo {
            name: t.name.clone(),
            drums: t.drums,
            program: t.program,
            blob: None,
        });
        Self {
            tracks: tracks.collect(),
            end: file.end(),
            tempos: file.tempos.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Step {
    Waiting,
    Reading {
        progress: f64,
    },
    Read {
        info: Info,
    },
    /// On its way into `blobs/`.
    Storing {
        info: Info,
    },
    /// `reason`: the engine's (`cannotOpen`, `empty`, `unsupported`,
    /// `damaged`, `tooLong`, `noSpace`, `cannotWrite`), `folder`, `engine`
    /// or `noNotes` (a MIDI file).
    Failed {
        reason: String,
        message: String,
    },
    Cancelled,
    Stored {
        info: Info,
        /// Empty for a MIDI file: its tracks name theirs.
        blob: String,
    },
}

/// What the page sees of a file.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FileView {
    pub id: usize,
    pub name: String,
    #[serde(flatten)]
    pub step: Step,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Batch {
    pub batch: u32,
    pub files: Vec<FileView>,
}

/// What [`Imports::store`] answers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Stored {
    /// So many bytes too much for the clips' memory: nothing was stored.
    TooMuch {
        over: u64,
        /// What the files need, and what all clips may take.
        needs: u64,
        limit: u64,
    },
    Files {
        files: Vec<FileView>,
    },
}

struct Item {
    path: PathBuf,
    name: String,
    step: Step,
    work: Option<PathBuf>,
    child: Option<Child>,
    /// Only audio is wanted (an AI's request).
    audio: bool,
    midi: Option<Arc<MidiFile>>,
}

#[derive(Default)]
struct Inner {
    batches: BTreeMap<u32, (bool, Vec<Item>)>,
    last: u32,
    files: u64,
    /// Threads that read files.
    readers: usize,
}

pub struct Imports {
    program: PathBuf,
    dir: Option<PathBuf>,
    inner: Mutex<Inner>,
}

pub fn state(local_dir: Option<PathBuf>) -> Imports {
    let name = if cfg!(windows) {
        "ice-engine.exe"
    } else {
        "ice-engine"
    };
    let program = std::env::current_exe()
        .map(|p| p.with_file_name(name))
        .unwrap_or_else(|_| PathBuf::from(name));
    Imports::new(program, local_dir.map(|d| d.join("imports")))
}

/// Removes the work files an app that died left behind.
fn clean(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("import-") && (name.ends_with(".wav") || name.ends_with(".flac")) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Whether it says that it is a MIDI file.
fn is_midi(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0; 4];
    std::fs::File::open(path)
        .and_then(|mut f| f.read_exact(&mut head))
        .is_ok_and(|()| head == *b"MThd")
}

/// … or `Step::Failed`'s reason and message.
fn read_midi(path: &Path) -> Result<MidiFile, (&'static str, String)> {
    let cannot = |e: std::io::Error| ("cannotOpen", e.to_string());
    if std::fs::metadata(path).map_err(cannot)?.len() > crate::midi_track::MAX_FILE_BYTES {
        return Err(("tooLong", String::new()));
    }
    let bytes = std::fs::read(path).map_err(cannot)?;
    let file = MidiFile::read(&bytes).map_err(|e| ("damaged", e.to_string()))?;
    if file.tracks.is_empty() {
        return Err(("noNotes", String::new()));
    }
    Ok(file)
}

/// How many new tracks a file needs; an audio file, or one that cannot be
/// read, one.
pub fn tracks_of(path: &Path) -> usize {
    match is_midi(path) {
        true => read_midi(path).map_or(1, |f| f.tracks.len()),
        false => 1,
    }
}

fn remove(work: Option<PathBuf>) {
    if let Some(work) = work {
        let _ = std::fs::remove_file(work);
    }
}

impl Imports {
    pub fn new(program: PathBuf, dir: Option<PathBuf>) -> Self {
        if let Some(dir) = &dir {
            clean(dir);
        }
        Self {
            program,
            dir,
            inner: Mutex::new(Inner::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Keeps the files the person chose; nothing is read yet.
    pub fn offer(&self, paths: Vec<PathBuf>) -> Batch {
        self.keep(paths, false)
    }

    /// … of which only audio is read: a MIDI file is `unsupported`.
    pub fn offer_audio(&self, paths: Vec<PathBuf>) -> Batch {
        self.keep(paths, true)
    }

    fn keep(&self, paths: Vec<PathBuf>, audio: bool) -> Batch {
        let items = paths
            .into_iter()
            .map(|path| Item {
                name: path
                    .file_name()
                    .map_or_else(|| path.to_string_lossy(), |n| n.to_string_lossy())
                    .into_owned(),
                step: if path.is_dir() {
                    Step::Failed {
                        reason: "folder".into(),
                        message: String::new(),
                    }
                } else {
                    Step::Waiting
                },
                path,
                work: None,
                child: None,
                audio,
                midi: None,
            })
            .collect();
        let mut inner = self.lock();
        inner.last += 1;
        let batch = inner.last;
        inner.batches.insert(batch, (false, items));
        view(&inner, batch).expect("just put in")
    }

    /// Begins reading a batch.
    pub fn start(self: &Arc<Self>, batch: u32) -> Result<Batch, String> {
        let dir = self.dir.as_ref().ok_or("no folder for the files")?;
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut inner = self.lock();
        inner.batches.get_mut(&batch).ok_or("no such batch")?.0 = true;
        let more = waiting_files(&inner).min(AT_ONCE - inner.readers);
        for _ in 0..more {
            inner.readers += 1;
            let imports = self.clone();
            std::thread::spawn(move || imports.read_files());
        }
        view(&inner, batch)
    }

    /// A reader: one waiting file after the other, until none is left.
    fn read_files(&self) {
        loop {
            let (batch, id, path, work, audio) = {
                let mut inner = self.lock();
                let Some((batch, id)) = waiting(&inner) else {
                    inner.readers -= 1;
                    return;
                };
                inner.files += 1;
                let name = format!("import-{}-{}.wav", std::process::id(), inner.files);
                let work = self.dir.as_ref().expect("checked").join(name);
                let item = &mut inner.batches.get_mut(&batch).expect("waiting").1[id];
                item.step = Step::Reading { progress: 0.0 };
                item.work = Some(work.clone());
                (batch, id, item.path.clone(), work, item.audio)
            };
            let (step, midi) = if !audio && is_midi(&path) {
                match read_midi(&path) {
                    Ok(file) => {
                        let info = Info {
                            midi: Some(MidiInfo::of(&file)),
                            ..Info::default()
                        };
                        (Step::Read { info }, Some(Arc::new(file)))
                    }
                    Err((reason, message)) => {
                        let reason = reason.into();
                        (Step::Failed { reason, message }, None)
                    }
                }
            } else {
                (self.read_file(batch, id, &path, &work), None)
            };
            let mut inner = self.lock();
            let item = item(&mut inner, batch, id);
            let kept = match item {
                // Given up meanwhile, or the whole batch is gone.
                Some(item) if matches!(item.step, Step::Reading { .. }) => {
                    let kept = matches!(step, Step::Read { .. });
                    item.step = step;
                    let kept = kept && midi.is_none();
                    item.midi = midi;
                    if !kept {
                        item.work = None;
                    }
                    kept
                }
                _ => false,
            };
            drop(inner);
            if !kept {
                remove(Some(work));
            }
        }
    }

    /// Runs `--import` for one file, telling its progress.
    fn read_file(&self, batch: u32, id: usize, path: &Path, work: &Path) -> Step {
        let failed = |reason: &str, message: String| Step::Failed {
            reason: reason.into(),
            message,
        };
        let mut command = Command::new(&self.program);
        command
            .arg("--import")
            .arg(path)
            .arg(work)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            /// Never in the way of the sound.
            const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x4000;
            command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) => return failed("engine", e.to_string()),
        };
        let stdout = child.stdout.take().expect("piped");
        {
            let mut inner = self.lock();
            match item(&mut inner, batch, id) {
                Some(item) if matches!(item.step, Step::Reading { .. }) => item.child = Some(child),
                // Given up before it began.
                _ => {
                    drop(inner);
                    let _ = child.kill();
                    let _ = child.wait();
                    return Step::Cancelled;
                }
            }
        }
        let mut answer = None;
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(now) = value["progress"].as_f64() {
                let mut inner = self.lock();
                if let Some(Item {
                    step: Step::Reading { progress },
                    ..
                }) = item(&mut inner, batch, id)
                {
                    *progress = now;
                }
            } else {
                answer = Some(value);
            }
        }
        // `cancel` takes the child out itself.
        let child = item(&mut self.lock(), batch, id).and_then(|i| i.child.take());
        let Some(mut child) = child else {
            return Step::Cancelled;
        };
        let code = child.wait().ok().and_then(|s| s.code());
        match answer {
            Some(value) if value["done"].is_object() => {
                match serde_json::from_value(value["done"].clone()) {
                    Ok(info) => Step::Read { info },
                    Err(e) => failed("engine", e.to_string()),
                }
            }
            Some(value) if value["error"].is_object() => failed(
                value["error"]["reason"].as_str().unwrap_or("engine"),
                value["error"]["message"].as_str().unwrap_or("").into(),
            ),
            // A file that takes the reader down.
            _ => failed(
                "damaged",
                code.map_or_else(String::new, |c| format!("0x{:08X}", c as u32)),
            ),
        }
    }

    pub fn status(&self, batch: u32) -> Result<Batch, String> {
        view(&self.lock(), batch)
    }

    /// 「やめる」: one file, or all of them. What is stored, or being stored,
    /// stays as it is.
    pub fn cancel(&self, batch: u32, id: Option<usize>) -> Result<Batch, String> {
        let mut inner = self.lock();
        let (_, items) = inner.batches.get_mut(&batch).ok_or("no such batch")?;
        let mut over = Vec::new();
        for (i, item) in items.iter_mut().enumerate() {
            if id.is_none_or(|id| id == i) {
                over.extend(give_up(item));
            }
        }
        let seen = view(&inner, batch);
        drop(inner);
        over.into_iter().for_each(end);
        seen
    }

    /// The page is done with a batch: gives up what is left and forgets it.
    pub fn discard(&self, batch: u32) {
        let mut inner = self.lock();
        let Some((_, mut items)) = inner.batches.remove(&batch) else {
            return;
        };
        drop(inner);
        let over: Vec<_> = items.iter_mut().filter_map(give_up).collect();
        over.into_iter().for_each(end);
    }

    /// Puts files that were read (damaged ones, too, when the person wants
    /// them all the same) into `blobs/` with `put`: all of them or, when the
    /// clips' memory has no room for all (none =
    /// not known), none. `put_midi` stores a MIDI track's clip.
    pub fn store(
        &self,
        batch: u32,
        ids: &[usize],
        room: Option<ClipRoom>,
        put: impl Fn(&Path) -> Result<String, String>,
        put_midi: impl Fn(&[u8]) -> Result<String, String>,
    ) -> Result<Stored, String> {
        let mut works = Vec::new();
        let mut midis = Vec::new();
        {
            let mut inner = self.lock();
            let (_, items) = inner.batches.get_mut(&batch).ok_or("no such batch")?;
            let mut needs = 0u64;
            for (n, &id) in ids.iter().enumerate() {
                if ids[..n].contains(&id) {
                    return Err(format!("file {id} twice"));
                }
                let (info, work) = match items.get(id) {
                    Some(Item {
                        step: Step::Read { .. },
                        midi: Some(midi),
                        ..
                    }) => {
                        midis.push((id, midi.clone()));
                        continue;
                    }
                    Some(Item {
                        step: Step::Read { info },
                        work: Some(work),
                        ..
                    }) => (info, work),
                    _ => return Err(format!("file {id} is not read")),
                };
                works.push((id, work.clone()));
                let rate = room.and_then(|r| r.rate).unwrap_or(info.rate);
                needs = needs.saturating_add(ice_engine::clip::needs(
                    info.frames,
                    info.rate,
                    rate,
                    info.channels,
                ));
            }
            if let Some(ClipRoom { left, limit, .. }) = room
                && needs > left
            {
                return Ok(Stored::TooMuch {
                    over: needs - left,
                    needs,
                    limit,
                });
            }
            for &id in ids {
                let item = &mut items[id];
                if let Step::Read { info } = &item.step {
                    item.step = Step::Storing { info: info.clone() };
                }
            }
        }
        // Compressed and copied without the lock: the page goes on asking.
        let gone = || !self.lock().batches.contains_key(&batch);
        let paths: Vec<_> = works.iter().map(|(_, work)| work.clone()).collect();
        let smaller = crate::flac::smaller(&paths, gone);
        let mut stored: Vec<(usize, Result<String, String>)> = Vec::new();
        for ((id, _), work) in works.iter().zip(&smaller) {
            // Discarded meanwhile: no more copies.
            if gone() {
                break;
            }
            let blob = put(work.path());
            let failed = blob.is_err();
            stored.push((*id, blob));
            if failed {
                break;
            }
        }
        drop(smaller);
        let mut failed = stored.iter().find_map(|(_, b)| b.as_ref().err().cloned());
        let mut clips: BTreeMap<usize, Vec<String>> = BTreeMap::new();
        for (id, file) in &midis {
            if failed.is_some() || gone() {
                break;
            }
            let blobs = file.tracks.iter().map(|t| match gone() {
                true => Err("no such batch".into()),
                false => put_midi(&t.clip.to_smf()),
            });
            match blobs.collect() {
                Ok(blobs) => {
                    clips.insert(*id, blobs);
                }
                Err(why) => failed = Some(why),
            }
        }
        let mut inner = self.lock();
        let Some((_, items)) = inner.batches.get_mut(&batch) else {
            // Discarded meanwhile.
            drop(inner);
            works.into_iter().for_each(|(_, work)| remove(Some(work)));
            return Err("no such batch".into());
        };
        for (id, _) in &works {
            let item = &mut items[*id];
            let Step::Storing { info } = item.step.clone() else {
                continue;
            };
            let blob = stored.iter().find(|(i, _)| i == id).map(|(_, b)| b.clone());
            item.step = match blob {
                // One that failed: none is stored, all can be tried again
                // (a blob already there is the same one).
                Some(Ok(blob)) if failed.is_none() => Step::Stored { info, blob },
                _ => Step::Read { info },
            };
        }
        for (id, _) in &midis {
            let item = &mut items[*id];
            let Step::Storing { mut info } = item.step.clone() else {
                continue;
            };
            item.step = match clips.remove(id) {
                Some(blobs) if failed.is_none() => {
                    let tracks = info.midi.iter_mut().flat_map(|m| &mut m.tracks);
                    for (track, blob) in tracks.zip(blobs) {
                        track.blob = Some(blob);
                    }
                    let blob = String::new();
                    Step::Stored { info, blob }
                }
                _ => Step::Read { info },
            };
        }
        if let Some(why) = failed {
            return Err(why);
        }
        let files = ids.iter().map(|&id| file_view(id, &items[id])).collect();
        let over: Vec<_> = ids.iter().map(|&id| items[id].work.take()).collect();
        drop(inner);
        over.into_iter().for_each(remove);
        Ok(Stored::Files { files })
    }
}

/// The next file to read.
fn waiting(inner: &Inner) -> Option<(u32, usize)> {
    inner
        .batches
        .iter()
        .filter(|(_, (started, _))| *started)
        .find_map(|(batch, (_, items))| {
            let id = items.iter().position(|i| i.step == Step::Waiting)?;
            Some((*batch, id))
        })
}

fn waiting_files(inner: &Inner) -> usize {
    let started = inner.batches.values().filter(|(started, _)| *started);
    started
        .flat_map(|(_, items)| items)
        .filter(|i| i.step == Step::Waiting)
        .count()
}

fn item(inner: &mut Inner, batch: u32, id: usize) -> Option<&mut Item> {
    inner.batches.get_mut(&batch)?.1.get_mut(id)
}

/// Marks a file as given up; what is left to end: its process and its work
/// file.
fn give_up(item: &mut Item) -> Option<(Option<Child>, Option<PathBuf>)> {
    match item.step {
        Step::Waiting | Step::Reading { .. } | Step::Read { .. } => {
            item.step = Step::Cancelled;
            item.midi = None;
            Some((item.child.take(), item.work.take()))
        }
        _ => None,
    }
}

fn end((child, work): (Option<Child>, Option<PathBuf>)) {
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
    remove(work);
}

fn file_view(id: usize, item: &Item) -> FileView {
    FileView {
        id,
        name: item.name.clone(),
        step: item.step.clone(),
    }
}

fn view(inner: &Inner, batch: u32) -> Result<Batch, String> {
    let (_, items) = inner.batches.get(&batch).ok_or("no such batch")?;
    Ok(Batch {
        batch,
        files: items
            .iter()
            .enumerate()
            .map(|(id, item)| file_view(id, item))
            .collect(),
    })
}

/// 「音声ファイルを読み込む」: the file picker, opened from Rust; null when
/// the person closes it.
#[tauri::command(async)]
pub fn import_pick(app: AppHandle, imports: Managed<'_, Arc<Imports>>) -> Option<Batch> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .set_title("音声か MIDI のファイルを選ぶ")
        .add_filter(
            "音声と MIDI のファイル",
            &[
                "wav", "aif", "aiff", "aifc", "flac", "mp3", "ogg", "m4a", "mid", "midi",
            ],
        )
        .add_filter("すべてのファイル", &["*"])
        .blocking_pick_files()?;
    let paths = picked.into_iter().filter_map(|p| p.into_path().ok());
    Some(imports.offer(paths.collect()))
}

#[tauri::command(async)]
pub fn import_start(
    imports: Managed<'_, Arc<Imports>>,
    sync: Managed<'_, Sync>,
    batch: u32,
) -> Result<Batch, String> {
    if !sync.has_root()? {
        return Err("no sync folder".into());
    }
    imports.start(batch)
}

#[tauri::command(async)]
pub fn import_status(imports: Managed<'_, Arc<Imports>>, batch: u32) -> Result<Batch, String> {
    imports.status(batch)
}

#[tauri::command(async)]
pub fn import_cancel(
    imports: Managed<'_, Arc<Imports>>,
    batch: u32,
    file: Option<usize>,
) -> Result<Batch, String> {
    imports.cancel(batch, file)
}

#[tauri::command(async)]
pub fn import_store(
    imports: Managed<'_, Arc<Imports>>,
    engine: Managed<'_, Engine>,
    sync: Managed<'_, Sync>,
    batch: u32,
    files: Vec<usize>,
) -> Result<Stored, String> {
    // Without an engine nothing plays: its limit is checked when it does.
    let room = engine
        .clip_room()
        .inspect_err(|e| log::warn!("import: {e}"))
        .ok();
    imports.store(
        batch,
        &files,
        room,
        |work| sync.put_blob_file(work),
        |clip| sync.put_midi(clip),
    )
}

/// A MIDI file's clips again, as fast in a song of `bpm` as the file's
/// `tempos` are: `[{blob, end}]` in the order of `blobs`.
#[tauri::command(async)]
pub fn import_midi_seconds(
    sync: Managed<'_, Sync>,
    blobs: Vec<String>,
    tempos: Vec<(u32, u32)>,
    bpm: f64,
) -> Result<Vec<Value>, String> {
    if !(1.0..=1000.0).contains(&bpm) {
        return Err(format!("no tempo: {bpm}"));
    }
    if !tempos.is_sorted_by(|a, b| a.0 < b.0) || tempos.iter().any(|(_, us)| *us == 0) {
        return Err("the tempos are out of order".into());
    }
    let clip = |name: &String| {
        let read = crate::midi_track::read(name, &|name| sync.blob_path(name))?;
        let clip = read.ok_or_else(|| format!("{name} has not come"))?;
        let clip = midi_file::in_seconds(&clip, &tempos, bpm);
        let blob = sync.put_midi(&clip.to_smf())?;
        Ok(serde_json::json!({ "blob": blob, "end": clip.end() }))
    };
    blobs.iter().map(clip).collect()
}

#[tauri::command(async)]
pub fn import_discard(imports: Managed<'_, Arc<Imports>>, batch: u32) {
    imports.discard(batch);
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    pub fn engine() -> PathBuf {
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

    pub fn media(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../engine/tests/media")
            .join(name)
    }

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("band-sheets-import-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Waits until no file of the batch waits or is read.
    fn settled(imports: &Imports, batch: u32) -> Vec<FileView> {
        let until = Instant::now() + Duration::from_secs(20);
        loop {
            let files = imports.status(batch).unwrap().files;
            let busy = files
                .iter()
                .any(|f| matches!(f.step, Step::Waiting | Step::Reading { .. }));
            if !busy {
                return files;
            }
            assert!(Instant::now() < until, "{files:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// The work files there are; a killed process's goes a moment later.
    fn works(dir: &Path) -> usize {
        std::fs::read_dir(dir).map_or(0, |d| d.count())
    }

    fn silent_wav(path: &Path, seconds: u32) {
        let frames = u64::from(seconds) * 48_000;
        let mut bytes = ice_engine::wav::header_pcm16(48_000, 2, frames).to_vec();
        bytes.resize(bytes.len() + frames as usize * 4, 0);
        std::fs::write(path, bytes).unwrap();
    }

    fn no_midi(_: &[u8]) -> Result<String, String> {
        unreachable!()
    }

    #[test]
    fn files_are_read_and_stored_together() {
        let dir = temp("store");
        let work = dir.join("imports");
        std::fs::create_dir_all(&work).unwrap();
        std::fs::write(work.join("import-1-1.wav"), "left behind").unwrap();
        std::fs::write(work.join("import-1-1.flac"), "left behind").unwrap();
        std::fs::write(work.join("other.txt"), "not ours").unwrap();
        let imports = Arc::new(Imports::new(engine(), Some(work.clone())));
        assert_eq!(works(&work), 1);

        let text = dir.join("ノート.mp3");
        std::fs::write(&text, "no sound").unwrap();
        // A name with spaces and other letters.
        let named = dir.join("ギター ソロ 🎸.flac");
        std::fs::copy(media("burst.flac"), &named).unwrap();
        let offered = imports.offer(vec![
            media("burst.ogg"),
            named,
            text,
            dir.clone(),
            media("plain.mp3"),
        ]);
        assert_eq!(offered.files[1].name, "ギター ソロ 🎸.flac");
        assert_eq!(offered.files[0].step, Step::Waiting);
        let batch = offered.batch;
        assert!(
            imports
                .store(batch, &[0], None, |_| unreachable!(), no_midi)
                .is_err()
        );
        imports.start(batch).unwrap();
        let files = settled(&imports, batch);
        let info = |i: usize| match &files[i].step {
            Step::Read { info } => info.clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!((info(0).rate, info(0).frames), (44_100, 44_100));
        assert_eq!((info(1).channels, info(1).damage), (2, None));
        assert!(info(4).delay_unknown);
        for (i, why) in [(2, "unsupported"), (3, "folder")] {
            assert!(
                matches!(&files[i].step, Step::Failed { reason, .. } if reason == why),
                "{:?}",
                files[i]
            );
        }
        assert_eq!(works(&work), 1 + 3);

        // No room for both: nothing is stored.
        let needs = 48_000 * 8 + ice_engine::clip::needs(info(1).frames, info(1).rate, 48_000, 2);
        let room = |left| {
            Some(ClipRoom {
                left,
                limit: 9_000_000,
                rate: Some(48_000),
            })
        };
        assert_eq!(
            imports.store(batch, &[0, 1], room(needs - 5), |_| unreachable!(), no_midi),
            Ok(Stored::TooMuch {
                over: 5,
                needs,
                limit: 9_000_000
            })
        );
        // The disk is full at the second one: both can be tried again.
        let puts = std::cell::Cell::new(0);
        let full = imports.store(
            batch,
            &[0, 1],
            None,
            |_| {
                puts.set(puts.get() + 1);
                if puts.get() == 2 {
                    Err("full".into())
                } else {
                    Ok("a.wav".into())
                }
            },
            no_midi,
        );
        assert_eq!(full, Err("full".into()));
        assert!(matches!(
            imports.status(batch).unwrap().files[0].step,
            Step::Read { .. }
        ));
        // Discarded while the first one is copied: the second one is not.
        let gone = imports
            .offer(vec![media("burst.ogg"), media("plain.mp3")])
            .batch;
        imports.start(gone).unwrap();
        settled(&imports, gone);
        puts.set(0);
        let over = imports.store(
            gone,
            &[0, 1],
            None,
            |_| {
                puts.set(puts.get() + 1);
                imports.discard(gone);
                Ok("a.wav".into())
            },
            no_midi,
        );
        assert!(over.is_err());
        assert_eq!(puts.get(), 1);
        assert_eq!(works(&work), 1 + 3);
        let done = imports
            .store(
                batch,
                &[0, 1],
                room(needs),
                |work| {
                    assert!(work.is_file());
                    let frames = ice_engine::audio::open(work).unwrap().info.frames;
                    Ok(format!("{frames}.{}", work.extension().unwrap().display()))
                },
                no_midi,
            )
            .unwrap();
        let Stored::Files { files } = done else {
            panic!("{done:?}")
        };
        assert!(
            matches!(&files[0].step, Step::Stored { blob, .. } if blob == "44100.flac"),
            "{files:?}"
        );
        assert_eq!(works(&work), 1 + 1);
        // What is stored is not given up any more.
        let after = imports.cancel(batch, None).unwrap().files;
        assert!(matches!(after[0].step, Step::Stored { .. }));
        assert_eq!(after[4].step, Step::Cancelled);
        imports.discard(batch);
        assert!(imports.status(batch).is_err());
        assert_eq!(works(&work), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_midi_file_gives_a_clip_for_each_track() {
        use band_sheets_core::midi_clip::{MidiClip, Note};
        let dir = temp("midi");
        let work = dir.join("imports");
        let imports = Arc::new(Imports::new(engine(), Some(work.clone())));
        let note = |channel, key| Note {
            at: 0,
            len: 480,
            channel,
            key,
            velocity: 90,
            release: 64,
        };
        let write = |name: &str, notes| {
            let path = dir.join(name);
            std::fs::write(&path, MidiClip::new(notes, vec![]).to_smf()).unwrap();
            path
        };
        // Told by its content; the second one holds no notes.
        let song = write("song", vec![note(0, 60), note(9, 36)]);
        let empty = write("empty.mid", vec![]);
        let cut = dir.join("cut.mid");
        std::fs::write(&cut, &std::fs::read(&song).unwrap()[..40]).unwrap();
        assert_eq!((tracks_of(&song), tracks_of(&cut)), (2, 1));

        let files = vec![song.clone(), empty, cut, media("burst.ogg")];
        let batch = imports.offer(files).batch;
        imports.start(batch).unwrap();
        let files = settled(&imports, batch);
        for (i, why) in [(1, "noNotes"), (2, "damaged")] {
            assert!(
                matches!(&files[i].step, Step::Failed { reason, .. } if reason == why),
                "{:?}",
                files[i]
            );
        }
        // Only the audio file has a work file.
        assert_eq!(works(&work), 1);
        // The disk is full at the second track: nothing is stored.
        let puts = std::cell::Cell::new(0);
        let put = |bytes: &[u8]| {
            puts.set(puts.get() + 1);
            if puts.get() == 2 {
                return Err("full".to_owned());
            }
            let key = MidiClip::from_smf(bytes).unwrap().notes()[0].key;
            Ok(format!("{key}.mid"))
        };
        let audio = |_: &Path| Ok("a.flac".to_owned());
        let store = || imports.store(batch, &[0, 3], None, audio, put);
        assert_eq!(store(), Err("full".into()));
        assert_eq!(works(&work), 1);
        let Ok(Stored::Files { files }) = store() else {
            panic!("not stored")
        };
        let Step::Stored { info, .. } = &files[0].step else {
            panic!("{files:?}")
        };
        let midi = info.midi.as_ref().unwrap();
        let seen: Vec<_> = (midi.tracks.iter())
            .map(|t| (t.drums, t.blob.as_deref()))
            .collect();
        assert_eq!(seen, [(false, Some("60.mid")), (true, Some("36.mid"))]);
        assert_eq!((midi.end, works(&work)), (480, 0));

        // An AI asks for audio only.
        let batch = imports.offer_audio(vec![song]).batch;
        imports.start(batch).unwrap();
        assert!(matches!(
            &settled(&imports, batch)[0].step,
            Step::Failed { reason, .. } if reason == "unsupported"
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_file_given_up_leaves_nothing() {
        let dir = temp("cancel");
        let work = dir.join("imports");
        let imports = Arc::new(Imports::new(engine(), Some(work.clone())));
        let long = dir.join("long.wav");
        silent_wav(&long, 600);
        let batch = imports.offer(vec![long.clone(); 4]).batch;
        imports.start(batch).unwrap();
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let files = imports.status(batch).unwrap().files;
            let reading = files
                .iter()
                .filter(|f| matches!(f.step, Step::Reading { .. }))
                .count();
            assert!(reading <= AT_ONCE);
            if reading == AT_ONCE && works(&work) >= 1 {
                break;
            }
            assert!(Instant::now() < until);
            std::thread::sleep(Duration::from_millis(1));
        }
        // One of them; then the page goes.
        let files = imports.cancel(batch, Some(0)).unwrap().files;
        assert_eq!(files[0].step, Step::Cancelled);
        assert_ne!(files[1].step, Step::Cancelled);
        imports.discard(batch);
        let until = Instant::now() + Duration::from_secs(10);
        while works(&work) > 0 || imports.lock().readers > 0 {
            assert!(Instant::now() < until, "{} left", works(&work));
            std::thread::sleep(Duration::from_millis(10));
        }
        // And another batch is read as ever.
        let batch = imports.offer(vec![media("burst.ogg")]).batch;
        imports.start(batch).unwrap();
        assert!(matches!(
            settled(&imports, batch)[0].step,
            Step::Read { .. }
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_reader_that_cannot_run_or_dies_is_a_failure() {
        let dir = temp("dies");
        let gone = Arc::new(Imports::new(dir.join("none.exe"), Some(dir.join("w"))));
        let batch = gone.offer(vec![media("burst.ogg")]).batch;
        gone.start(batch).unwrap();
        assert!(matches!(
            &settled(&gone, batch)[0].step,
            Step::Failed { reason, .. } if reason == "engine"
        ));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
