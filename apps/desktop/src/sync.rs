//! Desktop sync (issue #156): the song projects in the sync root (a folder
//! Google Drive for desktop, Dropbox or OneDrive syncs) through the core's
//! `Library` / `DirStore`, never the Drive API (docs/ice-decisions.md §6).
//!
//! The page calls these commands through Tauri IPC
//! (apps/web/src/lib/sync/desktopSync.ts). They mirror the web Worker's
//! `SyncProject` (crates/core-wasm) and send the same JSON
//! (`band_sheets_core::report`), so the editor's sync logic is shared. When
//! to save and pull is the page's (docs/ice-decisions.md §7-3).
//!
//! The settings (`sync.json` in the app's config folder) hold the sync root
//! and this installation's random device id and person id. A device id must
//! never be used by two processes at once: one app instance per
//! installation.
//!
//! Devices (#156 C, decided 2026-12-06): each device announces itself in
//! the root (`.ice/devices/<device>.json`: its name, its owner's, its person
//! id, the devices it knows as its owner's). A mainline device registers
//! another of its owner's devices on every song it may write the mainline
//! of, after the people compared the device's code by eye; the new device,
//! once it finds its writer in a registry, takes that person id as its own.
//! Songs founded here get the owner's known devices as mainline writers.
//!
//! The web app's folder (#162, decided 2026-12-06): a root with a `sync/`
//! folder (`band-sheets` as Drive for desktop syncs it) is read in the web
//! app's layout (`Library::detect`). There the desktop never creates a file
//! in `sync/`: what has no place yet waits in `pending/<root>/` in the config
//! folder, and the desktop asks for places in the link file the web app
//! made with its code (`Library::answer_link`, on every `sync_list`). Every
//! device file in `sync/` is the same Drive account's, so a mainline desktop
//! registers them all (as the web app registers its own account's files).

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use band_sheets_core::mcp::{self, DraftRequest, SongInfo, SongRead};
use band_sheets_core::report::{
    self, InboxView, MyProposalView, ResultView, SongSummary, Status, ViewConflict,
};
use band_sheets_core::{
    Decision, DeviceCard, DraftInfo, DraftWritten, Library, LinkDevice, MainlineWriter, Project,
    ProjectStore, Pulled, SongStore, device_code, main_writer,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

/// `sync.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// The sync root; `None` until the user picks one.
    pub root: Option<PathBuf>,
    /// This installation's device id: `d` + 12 of a–z0–9.
    pub device: String,
    /// This installation's person in the mainline registry, until people
    /// are linked across devices (the sync folder does not tell who owns a
    /// file): `p` + 12 of a–z0–9. Taken from a registry once another of
    /// the owner's devices registers this one.
    pub person: String,
    /// This device's name for people (「自宅のデスクトップ」).
    #[serde(default = "default_name")]
    pub name: String,
    /// The owner's name, shown with the mainline writers.
    #[serde(default)]
    pub owner: String,
    /// The owner's other devices, as registered (device ids).
    #[serde(default)]
    pub own: Vec<String>,
    /// 「新しく作る曲にも、自分の端末をすべて本線の書き手として入れる」
    #[serde(default = "yes")]
    pub include_own_in_new: bool,
}

fn default_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "このパソコン".into())
}

fn yes() -> bool {
    true
}

fn random_id(prefix: char) -> Result<String, String> {
    let mut bytes = [0u8; 12];
    getrandom::fill(&mut bytes).map_err(|e| format!("random: {e}"))?;
    let mut id = String::from(prefix);
    for b in bytes {
        id.push(char::from_digit(u32::from(b) % 36, 36).expect("base 36"));
    }
    Ok(id)
}

impl Settings {
    /// Reads `path`, or makes new ids and writes them when it is missing.
    pub fn load_or_create(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let settings = Self {
                    root: None,
                    device: random_id('d')?,
                    person: random_id('p')?,
                    name: default_name(),
                    owner: String::new(),
                    own: Vec::new(),
                    include_own_in_new: true,
                };
                settings.write(path)?;
                Ok(settings)
            }
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn write(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(self).expect("settings serialize");
        let dir = path.parent().ok_or("no config folder")?;
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let temp = path.with_extension("json.tmp");
        fs::write(&temp, bytes).map_err(|e| e.to_string())?;
        fs::rename(&temp, path).map_err(|e| e.to_string())
    }
}

/// The open songs of this app instance, one `Project` per song.
pub struct Sync {
    path: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    settings: Settings,
    songs: HashMap<String, Project<SongStore>>,
}

/// `sync_open`'s answer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// Founded here: the caller imports the song's text.
    pub founded: bool,
    /// This device has a file for the song (it holds what was imported).
    pub own_file: bool,
}

/// `sync_save`'s answer.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub wrote: bool,
    /// The size of this device's file after writing.
    pub size: Option<usize>,
}

/// One song of `sync_list`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    pub song: String,
    /// My view of the song; `None` when its files cannot be read now (still
    /// arriving, or broken).
    pub text: Option<String>,
    /// This device's standing and what needs a look (with `text`).
    pub summary: Option<SongSummary>,
}

/// A device as the settings screen shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device: String,
    pub code: String,
    /// From its card (`None`: no card read).
    pub name: Option<String>,
    pub owner: Option<String>,
}

/// `sync_devices`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Devices {
    pub me: DeviceInfo,
    /// The owner's other devices, registered.
    pub own: Vec<DeviceInfo>,
    /// Devices with a card that are neither: someone's new device, or a
    /// member's.
    pub unregistered: Vec<DeviceInfo>,
}

/// `sync_register_own` / `sync_unregister_own`: songs changed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Registered {
    pub songs: usize,
}

/// Songs, then parent projects (#178: setlists live in `.ice/parents/`).
fn projects(lib: &Library) -> Result<Vec<(String, bool)>, band_sheets_core::Error> {
    let songs = lib.songs()?.into_iter().map(|s| (s, false));
    let parents = lib.parents()?.into_iter().map(|p| (p, true));
    Ok(songs.chain(parents).collect())
}

/// The store of a song or (`parent`) a parent project.
fn store_of(
    lib: &Library,
    id: &str,
    device: &str,
    parent: bool,
) -> Result<SongStore, band_sheets_core::Error> {
    if parent {
        lib.parent_store(id, device)
    } else {
        lib.store(id, device)
    }
}

fn card_of(s: &Settings) -> DeviceCard {
    DeviceCard::new(&s.device, &s.name, &s.owner, &s.person, s.own.clone())
}

fn info(device: &str, cards: &[DeviceCard]) -> DeviceInfo {
    let card = cards.iter().find(|c| c.device == device);
    DeviceInfo {
        device: device.into(),
        code: device_code(device),
        name: card.map(|c| c.name.clone()),
        owner: card.map(|c| c.owner.clone()),
    }
}

/// The device of a mainline writer (`<device>.main`).
fn device_of(writer: &str) -> Option<&str> {
    writer.strip_suffix(".main")
}

fn own_file(project: &Project<SongStore>) -> Result<Option<Vec<u8>>, String> {
    project.store().read(project.device()).map_err(err)
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A short stable name for a root path (FNV-1a), naming its pending folder.
fn root_key(root: &Path) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in root.to_string_lossy().bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// In the web app's folder, registers on the mainline every device with a
/// file of the song (all the same Drive account's). Returns whether any was.
fn register_folder_devices(
    lib: &Library,
    project: &mut Project<SongStore>,
    person: &str,
) -> Result<bool, band_sheets_core::Error> {
    if !lib.is_web() || !project.is_mainline() {
        return Ok(false);
    }
    let known: Vec<String> = project
        .mainline_writers()
        .into_iter()
        .map(|w| w.writer)
        .collect();
    let mut any = false;
    for device in project.store().devices()? {
        let writer = main_writer(&device);
        if device != project.device() && !known.contains(&writer) {
            project.register(&writer, person)?;
            any = true;
        }
    }
    Ok(any)
}

impl Sync {
    pub fn new(path: PathBuf) -> Result<Self, String> {
        let settings = Settings::load_or_create(&path)?;
        Ok(Self {
            path,
            inner: Mutex::new(Inner {
                settings,
                songs: HashMap::new(),
            }),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, String> {
        self.inner
            .lock()
            .map_err(|_| "sync state poisoned".to_string())
    }

    pub fn settings(&self) -> Result<Settings, String> {
        Ok(self.lock()?.settings.clone())
    }

    /// Changes the sync root (`None`: no sync). Saves and closes the open
    /// songs first; if one cannot be saved, nothing changes.
    pub fn set_root(&self, root: Option<PathBuf>) -> Result<Settings, String> {
        if let Some(dir) = &root
            && !dir.is_dir()
        {
            return Err(format!("{} is not a folder", dir.display()));
        }
        let mut inner = self.lock()?;
        for (song, project) in inner.songs.iter_mut() {
            project
                .save()
                .map_err(|e| format!("song {song:?} could not be saved: {e}"))?;
        }
        let mut next = inner.settings.clone();
        next.root = root;
        next.write(&self.path)?;
        inner.settings = next;
        inner.songs.clear();
        self.announce(&inner)?;
        Ok(inner.settings.clone())
    }

    /// Writes this device's card into the root (when there is one).
    fn announce(&self, inner: &Inner) -> Result<(), String> {
        if inner.settings.root.is_none() {
            return Ok(());
        }
        self.library(inner)?
            .write_card(&card_of(&inner.settings))
            .map_err(err)
    }

    /// Writes this device's card at start (the root may be offline: ignored).
    pub fn announce_now(&self) {
        if let Ok(inner) = self.lock() {
            let _ = self.announce(&inner);
        }
    }

    fn change(&self, inner: &mut Inner, f: impl FnOnce(&mut Settings)) -> Result<(), String> {
        let mut next = inner.settings.clone();
        f(&mut next);
        if next == inner.settings {
            return Ok(());
        }
        next.write(&self.path)?;
        inner.settings = next;
        self.announce(inner)
    }

    /// This device's name and its owner's.
    pub fn set_profile(&self, name: &str, owner: &str) -> Result<Settings, String> {
        let name = name.trim();
        let owner = owner.trim();
        if name.is_empty() || name.chars().count() > 100 || owner.chars().count() > 100 {
            return Err("names are 1–100 characters (the owner's may be empty)".into());
        }
        let mut inner = self.lock()?;
        self.change(&mut inner, |s| {
            s.name = name.into();
            s.owner = owner.into();
        })?;
        Ok(inner.settings.clone())
    }

    pub fn set_include_own(&self, on: bool) -> Result<Settings, String> {
        let mut inner = self.lock()?;
        self.change(&mut inner, |s| s.include_own_in_new = on)?;
        Ok(inner.settings.clone())
    }

    /// Takes my person id from a registry that has my mainline writer (another
    /// of my owner's devices registered me), and learns the owner's devices
    /// from it.
    fn adopt(&self, inner: &mut Inner, writers: &[MainlineWriter]) -> Result<(), String> {
        let mine = main_writer(&inner.settings.device);
        // Only a registration by another device names my person: a song I
        // founded before being registered keeps the person I had then, and
        // taking it would flip the person back and forth between songs.
        let person = match writers.iter().find(|w| w.writer == mine && !w.founder) {
            Some(w) => w.person.clone(),
            None => inner.settings.person.clone(),
        };
        let me = inner.settings.device.clone();
        let mut own = inner.settings.own.clone();
        for w in writers {
            if w.person == person
                && let Some(d) = device_of(&w.writer)
                && d != me
                && !own.iter().any(|o| o == d)
            {
                own.push(d.to_string());
            }
        }
        self.change(inner, |s| {
            s.person = person;
            s.own = own;
        })
    }

    pub fn devices(&self) -> Result<Devices, String> {
        let inner = self.lock()?;
        let s = &inner.settings;
        let cards = match &s.root {
            Some(_) => self.library(&inner)?.cards().map_err(err)?,
            None => Vec::new(),
        };
        let own: Vec<DeviceInfo> = s.own.iter().map(|d| info(d, &cards)).collect();
        let unregistered = cards
            .iter()
            .filter(|c| c.device != s.device && !s.own.contains(&c.device))
            .map(|c| info(&c.device, &cards))
            .collect();
        Ok(Devices {
            me: DeviceInfo {
                device: s.device.clone(),
                code: device_code(&s.device),
                name: Some(s.name.clone()),
                owner: Some(s.owner.clone()),
            },
            own,
            unregistered,
        })
    }

    /// Runs `f` on every song (the open instance when it is open, else a
    /// fresh one) and saves those it changed. Returns how many changed.
    fn each_song(
        &self,
        inner: &mut Inner,
        mut f: impl FnMut(&mut Project<SongStore>) -> Result<bool, band_sheets_core::Error>,
    ) -> Result<usize, String> {
        let lib = self.library(inner)?;
        let device = inner.settings.device.clone();
        let mut changed = 0;
        for (song, parent) in projects(&lib).map_err(err)? {
            let mut fresh;
            let project = match inner.songs.get_mut(&song) {
                Some(p) => p,
                None => {
                    match store_of(&lib, &song, &device, parent)
                        .and_then(|st| Project::open(st, &device))
                    {
                        Ok(p) => fresh = p,
                        Err(_) => continue, // unreadable now: not this time
                    }
                    &mut fresh
                }
            };
            if f(project).map_err(err)? {
                project.save().map_err(err)?;
                changed += 1;
            }
        }
        Ok(changed)
    }

    /// Registers `device` as my owner's on every song I may write the
    /// mainline of (after the people compared its code).
    pub fn register_own(&self, device: &str) -> Result<Registered, String> {
        band_sheets_core::validate_device(device).map_err(err)?;
        let mut inner = self.lock()?;
        if device == inner.settings.device {
            return Err("this device".into());
        }
        let writer = main_writer(device);
        let person = inner.settings.person.clone();
        let songs = self.each_song(&mut inner, |p| {
            let known = p.mainline_writers().iter().any(|w| w.writer == writer);
            if !p.is_mainline() || known {
                return Ok(false);
            }
            p.register(&writer, &person)?;
            Ok(true)
        })?;
        let d = device.to_string();
        self.change(&mut inner, |s| {
            if !s.own.contains(&d) {
                s.own.push(d);
            }
        })?;
        Ok(Registered { songs })
    }

    /// 「本線から外す」: takes `device` off every mainline I may write.
    pub fn unregister_own(&self, device: &str) -> Result<Registered, String> {
        band_sheets_core::validate_device(device).map_err(err)?;
        let mut inner = self.lock()?;
        if device == inner.settings.device {
            return Err("this device".into());
        }
        let writer = main_writer(device);
        let songs = self.each_song(&mut inner, |p| {
            let known = p
                .mainline_writers()
                .iter()
                .any(|w| w.writer == writer && !w.founder);
            if !p.is_mainline() || !known {
                return Ok(false);
            }
            p.unregister(&writer)?;
            Ok(true)
        })?;
        self.change(&mut inner, |s| s.own.retain(|o| o != device))?;
        Ok(Registered { songs })
    }

    fn library(&self, inner: &Inner) -> Result<Library, String> {
        let root = inner.settings.root.as_ref().ok_or("no sync folder")?;
        let config = self.path.parent().ok_or("no config folder")?;
        Ok(Library::detect(
            root,
            config.join("pending").join(root_key(root)),
        ))
    }

    /// Where blob `name` (`<sha256>.flac`, checked) is in the sync root
    /// (D6-2): `None` while the sync app has not brought it yet.
    pub fn blob_path(&self, name: &str) -> Result<Option<PathBuf>, String> {
        let lib = {
            let inner = self.lock()?;
            self.library(&inner)?
        };
        let path = lib.blob_path(name).map_err(err)?;
        Ok(path.is_file().then_some(path))
    }

    /// The sync root chosen.
    pub fn root(&self) -> Result<Option<PathBuf>, String> {
        Ok(self.lock()?.settings.root.clone())
    }

    /// Whether a sync root is chosen (a take needs `blobs/` to go to).
    pub fn has_root(&self) -> Result<bool, String> {
        Ok(self.lock()?.settings.root.is_some())
    }

    /// Stores a recording (a WAV or a `.flac`, D10) as a blob in the sync
    /// root (D6-2) and gives its name; the file stays (the caller removes
    /// it).
    pub fn put_blob_file(&self, take: &Path) -> Result<String, String> {
        let lib = {
            let inner = self.lock()?;
            self.library(&inner)?
        };
        let kind = match take.extension() {
            Some(e) if e == "flac" => band_sheets_core::BlobKind::Flac,
            _ => band_sheets_core::BlobKind::Audio,
        };
        lib.put_blob_file_as(take, kind).map_err(err)
    }

    /// Stores a MIDI clip's file (D11) as a `.mid` blob.
    pub fn put_midi(&self, clip: &[u8]) -> Result<String, String> {
        let lib = {
            let inner = self.lock()?;
            self.library(&inner)?
        };
        lib.put_blob_as(clip, band_sheets_core::BlobKind::Midi)
            .map_err(err)
    }

    /// Stores a plugin's state the engine wrote (D7-3b) as a `.state` blob.
    pub fn put_state_file(&self, state: &Path) -> Result<String, String> {
        let lib = {
            let inner = self.lock()?;
            self.library(&inner)?
        };
        lib.put_blob_file_as(state, band_sheets_core::BlobKind::State)
            .map_err(err)
    }

    /// Songs and parent projects in the root.
    pub fn songs(&self) -> Result<Vec<String>, String> {
        let inner = self.lock()?;
        let lib = self.library(&inner)?;
        Ok(projects(&lib)
            .map_err(err)?
            .into_iter()
            .map(|(id, _)| id)
            .collect())
    }

    /// Opens (or founds) `song`, a parent project (setlist) when `parent`.
    /// A song already open stays open (with any edits not saved yet) and
    /// reads the other devices' files again.
    pub fn open(&self, song: &str, parent: bool) -> Result<Opened, String> {
        let mut inner = self.lock()?;
        if let Some(project) = inner.songs.get_mut(song) {
            project.pull().map_err(err)?;
            let own_file = own_file(project)?.is_some();
            return Ok(Opened {
                founded: false,
                own_file,
            });
        }
        let lib = self.library(&inner)?;
        let (device, person) = (&inner.settings.device, &inner.settings.person);
        let (mut project, founded) = if parent {
            lib.open_or_found_parent(song, device, person)
        } else {
            lib.open_or_found(song, device, person)
        }
        .map_err(err)?;
        if founded && inner.settings.include_own_in_new {
            for d in &inner.settings.own {
                project
                    .register(&main_writer(d), &inner.settings.person)
                    .map_err(err)?;
            }
        }
        register_folder_devices(&lib, &mut project, &inner.settings.person).map_err(err)?;
        let writers = project.mainline_writers();
        let own_file = own_file(&project)?.is_some();
        inner.songs.insert(song.to_string(), project);
        self.adopt(&mut inner, &writers)?;
        Ok(Opened { founded, own_file })
    }

    /// Reads the other devices' files of the open song.
    pub fn pull(&self, song: &str) -> Result<Pulled, String> {
        let mut inner = self.lock()?;
        let project = inner
            .songs
            .get_mut(song)
            .ok_or_else(|| format!("song {song:?} is not open"))?;
        let pulled = project.pull().map_err(err)?;
        let writers = project.mainline_writers();
        self.adopt(&mut inner, &writers)?;
        let lib = self.library(&inner)?;
        let person = inner.settings.person.clone();
        let project = inner.songs.get_mut(song).expect("open above");
        register_folder_devices(&lib, project, &person).map_err(err)?;
        Ok(pulled)
    }

    /// Every song in the root with my view of it (an open song's as it is
    /// now; the others are read without writing anything).
    ///
    /// The lock is held only to read the open songs: reading the others'
    /// files does not block the editor's commands.
    pub fn list(&self) -> Result<Vec<Listed>, String> {
        let (lib, device, person, mut open) = {
            let mut inner = self.lock()?;
            let lib = self.library(&inner)?;
            self.answer_link(&mut inner, &lib)?;
            let person = inner.settings.person.clone();
            let open: HashMap<String, (String, SongSummary)> = inner
                .songs
                .iter_mut()
                .map(|(song, p)| (song.clone(), (p.view().text(), SongSummary::of(p))))
                .collect();
            let device = inner.settings.device.clone();
            (lib, device, person, open)
        };
        let mut out = Vec::new();
        for (song, parent) in projects(&lib).map_err(err)? {
            let read = match open.remove(&song) {
                Some(read) => Some(read),
                None => store_of(&lib, &song, &device, parent)
                    .and_then(|store| Project::open(store, &device))
                    .and_then(|mut p| {
                        // In the web app's folder: register its devices, and
                        // move a file waiting for the place the web app made.
                        // Never writes a song only read: saves only when a
                        // device was registered or a file waits to move.
                        if register_folder_devices(&lib, &mut p, &person)?
                            || p.store().waits_for_place(&device)
                        {
                            p.save()?;
                        }
                        Ok((p.view().text(), SongSummary::of(&mut p)))
                    })
                    .ok(),
            };
            let (text, summary) = read.unzip();
            out.push(Listed {
                song,
                text,
                summary,
            });
        }
        // Registered by another of my owner's devices: take its person id.
        let mut inner = self.lock()?;
        for s in out.iter().filter_map(|l| l.summary.as_ref()) {
            self.adopt(&mut inner, &s.mainline_writers)?;
        }
        Ok(out)
    }

    /// Answers this device's link file in the web app's folder (#162), and
    /// takes the web app's person id (the user linked them on purpose).
    fn answer_link(&self, inner: &mut Inner, lib: &Library) -> Result<(), String> {
        let s = &inner.settings;
        let me = LinkDevice {
            device: &s.device,
            name: &s.name,
            owner: &s.owner,
            person: &s.person,
        };
        let Some(answer) = lib.answer_link(&me).map_err(err)? else {
            return Ok(());
        };
        if let Some(person) = answer.web_person
            && person != inner.settings.person
            && band_sheets_core::validate_person(&person).is_ok()
        {
            self.change(inner, |s| s.person = person)?;
            // Tell the web app the person it now has.
            let s = &inner.settings;
            let me = LinkDevice {
                device: &s.device,
                name: &s.name,
                owner: &s.owner,
                person: &s.person,
            };
            lib.answer_link(&me).map_err(err)?;
        }
        Ok(())
    }

    /// Writes this device's file of the open song if it lacks anything.
    pub fn save(&self, song: &str) -> Result<Saved, String> {
        let mut inner = self.lock()?;
        let project = inner
            .songs
            .get_mut(song)
            .ok_or_else(|| format!("song {song:?} is not open"))?;
        let wrote = project.save().map_err(err)?;
        let size = own_file(project)?.map(|b| b.len());
        Ok(Saved { wrote, size })
    }

    pub fn close(&self, song: &str) -> Result<(), String> {
        self.lock()?.songs.remove(song);
        Ok(())
    }

    /// The songs an AI may read (#218, MCP): each one's mainline title.
    /// Parent projects (setlists) are not offered. Like [`Self::list`], the
    /// lock is held only to read the open songs.
    pub fn mcp_songs(&self) -> Result<Vec<SongInfo>, String> {
        let (lib, device, mut open) = {
            let mut inner = self.lock()?;
            let lib = self.library(&inner)?;
            let open: HashMap<String, (String, bool)> = inner
                .songs
                .iter_mut()
                .map(|(song, p)| (song.clone(), (p.mainline().text(), p.is_sketch())))
                .collect();
            (lib, inner.settings.device.clone(), open)
        };
        let mut out = Vec::new();
        for song in lib.songs().map_err(err)? {
            let read = match open.remove(&song) {
                Some(read) => Some(read),
                None => lib
                    .store(&song, &device)
                    .and_then(|store| Project::open(store, &device))
                    .map(|p| (p.mainline().text(), p.is_sketch()))
                    .ok(),
            };
            if let Some((text, sketch)) = read {
                out.push(SongInfo {
                    id: song,
                    title: mcp::title_of(&text),
                    sketch,
                });
            }
        }
        Ok(out)
    }

    /// Runs `f` on `song` for the AI: the open instance when it is open,
    /// else one opened for the call (never founded). With `write`, saves
    /// what `f` wrote; a read never writes a file.
    fn with_song<T>(
        &self,
        song: &str,
        write: bool,
        f: impl FnOnce(&mut Project<SongStore>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut inner = self.lock()?;
        let lib = self.library(&inner)?;
        if !lib.songs().map_err(err)?.iter().any(|s| s == song) {
            return Err(format!("no song {song:?} (see list_songs)"));
        }
        let device = inner.settings.device.clone();
        let mut fresh;
        let project = match inner.songs.get_mut(song) {
            Some(p) => p,
            None => {
                fresh = lib
                    .store(song, &device)
                    .and_then(|st| Project::open(st, &device))
                    .map_err(err)?;
                &mut fresh
            }
        };
        let out = f(project)?;
        if write {
            project.save().map_err(err)?;
        }
        Ok(out)
    }

    /// The song's mainline text for the AI.
    pub fn mcp_read(&self, song: &str) -> Result<SongRead, String> {
        self.with_song(song, false, |p| {
            let text = p.mainline().text();
            Ok(SongRead {
                id: song.to_string(),
                title: mcp::title_of(&text),
                revision: p.mainline_revision(),
                text,
            })
        })
    }

    /// Writes an AI draft of `client`'s as a new layer of this device's.
    pub fn mcp_draft(
        &self,
        client: &str,
        draft: &DraftRequest,
        at: u64,
    ) -> Result<(DraftWritten, String), String> {
        let info = DraftInfo {
            title: draft.title.clone(),
            client: client.to_string(),
            at,
        };
        self.with_song(&draft.song, true, |p| {
            let written =
                p.write_draft(&draft.revision, &draft.text, &info)
                    .map_err(|e| match e {
                        band_sheets_core::Error::StaleRevision => {
                            format!("{e}: call read_song again and redo the draft on the new text")
                        }
                        band_sheets_core::Error::InvalidMessage(_) => {
                            "the title must be one line of 1-100 characters".to_string()
                        }
                        e => err(e),
                    })?;
            Ok((written, mcp::title_of(&p.mainline().text())))
        })
    }

    /// Runs `f` on the open song.
    pub fn with<T>(
        &self,
        song: &str,
        f: impl FnOnce(&mut Project<SongStore>) -> Result<T, band_sheets_core::Error>,
    ) -> Result<T, String> {
        let mut inner = self.lock()?;
        let project = inner
            .songs
            .get_mut(song)
            .ok_or_else(|| format!("song {song:?} is not open"))?;
        f(project).map_err(err)
    }
}

/// Builds the state from the app's config folder.
pub fn state(app: &AppHandle) -> Result<Sync, String> {
    let dir = app.path().app_config_dir().map_err(err)?;
    let sync = Sync::new(dir.join("sync.json"))?;
    sync.announce_now();
    Ok(sync)
}

// The commands. `async` so file I/O never blocks the window's thread.

#[tauri::command(async)]
pub fn sync_settings(sync: State<'_, Sync>) -> Result<Settings, String> {
    sync.settings()
}

#[tauri::command(async)]
pub fn sync_set_root(sync: State<'_, Sync>, root: Option<PathBuf>) -> Result<Settings, String> {
    sync.set_root(root)
}

#[tauri::command(async)]
pub fn sync_songs(sync: State<'_, Sync>) -> Result<Vec<String>, String> {
    sync.songs()
}

#[tauri::command(async)]
pub fn sync_list(sync: State<'_, Sync>) -> Result<Vec<Listed>, String> {
    sync.list()
}

#[tauri::command(async)]
pub fn sync_open(
    sync: State<'_, Sync>,
    song: String,
    kind: Option<String>,
) -> Result<Opened, String> {
    let parent = match kind.as_deref() {
        None | Some("song") => false,
        Some("parent") => true,
        Some(other) => return Err(format!("unknown kind {other:?}")),
    };
    sync.open(&song, parent)
}

#[tauri::command(async)]
pub fn sync_close(sync: State<'_, Sync>, song: String) -> Result<(), String> {
    sync.close(&song)
}

#[tauri::command(async)]
pub fn sync_pull(sync: State<'_, Sync>, song: String) -> Result<Pulled, String> {
    sync.pull(&song)
}

/// The OS folder picker (`None`: cancelled). Does not change the root.
#[tauri::command(async)]
pub fn sync_pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .set_title("同期フォルダを選ぶ")
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.display().to_string())
}

#[tauri::command(async)]
pub fn sync_set_profile(
    sync: State<'_, Sync>,
    name: String,
    owner: String,
) -> Result<Settings, String> {
    sync.set_profile(&name, &owner)
}

#[tauri::command(async)]
pub fn sync_set_include_own(sync: State<'_, Sync>, on: bool) -> Result<Settings, String> {
    sync.set_include_own(on)
}

#[tauri::command(async)]
pub fn sync_devices(sync: State<'_, Sync>) -> Result<Devices, String> {
    sync.devices()
}

#[tauri::command(async)]
pub fn sync_register_own(sync: State<'_, Sync>, device: String) -> Result<Registered, String> {
    sync.register_own(&device)
}

#[tauri::command(async)]
pub fn sync_unregister_own(sync: State<'_, Sync>, device: String) -> Result<Registered, String> {
    sync.unregister_own(&device)
}

#[tauri::command(async)]
pub fn sync_import_text(sync: State<'_, Sync>, song: String, text: String) -> Result<(), String> {
    sync.with(&song, |p| p.edit(|s| s.import_text(&text)))
}

#[tauri::command(async)]
pub fn sync_import_edit(
    sync: State<'_, Sync>,
    song: String,
    base: String,
    text: String,
) -> Result<(), String> {
    sync.with(&song, |p| p.edit(|s| s.import_edit(&base, &text)))
}

#[tauri::command(async)]
pub fn sync_adopt_own(sync: State<'_, Sync>, song: String) -> Result<usize, String> {
    sync.with(&song, |p| p.adopt_own())
}

/// Makes the song a rough sketch (#175).
#[tauri::command(async)]
pub fn sync_mark_sketch(sync: State<'_, Sync>, song: String, at: u64) -> Result<(), String> {
    sync.with(&song, |p| p.mark_sketch(at))
}

/// 「曲にする」 (#175): takes the sketch note off.
#[tauri::command(async)]
pub fn sync_promote_sketch(sync: State<'_, Sync>, song: String) -> Result<bool, String> {
    sync.with(&song, |p| p.promote_sketch())
}

/// 「本線に提案」 (#171): marks blocks of my layer as sent.
#[tauri::command(async)]
pub fn sync_send(
    sync: State<'_, Sync>,
    song: String,
    ids: Vec<String>,
    at: u64,
) -> Result<usize, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    sync.with(&song, |p| p.send(&ids, at))
}

#[tauri::command(async)]
pub fn sync_unsend(sync: State<'_, Sync>, song: String, ids: Vec<String>) -> Result<(), String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    sync.with(&song, |p| p.unsend(&ids))
}

#[tauri::command(async)]
pub fn sync_inbox(sync: State<'_, Sync>, song: String) -> Result<Vec<InboxView>, String> {
    sync.with(&song, report::inbox)
}

#[tauri::command(async)]
pub fn sync_revert(sync: State<'_, Sync>, song: String, ids: Vec<String>) -> Result<usize, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    sync.with(&song, |p| p.revert(&ids))
}

#[tauri::command(async)]
pub fn sync_decide(
    sync: State<'_, Sync>,
    song: String,
    writer: String,
    ids: Vec<String>,
    adopt: bool,
    message: String,
    at: u64,
) -> Result<usize, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    let decision = if adopt {
        Decision::Adopted
    } else {
        Decision::Declined
    };
    sync.with(&song, |p| p.decide(&writer, &ids, decision, &message, at))
}

#[tauri::command(async)]
pub fn sync_my_proposals(
    sync: State<'_, Sync>,
    song: String,
) -> Result<Vec<MyProposalView>, String> {
    sync.with(&song, report::my_proposals)
}

#[tauri::command(async)]
pub fn sync_my_results(sync: State<'_, Sync>, song: String) -> Result<Vec<ResultView>, String> {
    sync.with(&song, |p| Ok(report::my_results(p)))
}

#[tauri::command(async)]
pub fn sync_choose(
    sync: State<'_, Sync>,
    song: String,
    id: String,
    text: String,
) -> Result<(), String> {
    sync.with(&song, |p| p.choose(&id, &text))
}

#[tauri::command(async)]
pub fn sync_register(
    sync: State<'_, Sync>,
    song: String,
    writer: String,
    person: String,
) -> Result<(), String> {
    sync.with(&song, |p| p.register(&writer, &person))
}

#[tauri::command(async)]
pub fn sync_save(sync: State<'_, Sync>, song: String) -> Result<Saved, String> {
    sync.save(&song)
}

#[tauri::command(async)]
pub fn sync_view_text(sync: State<'_, Sync>, song: String) -> Result<String, String> {
    sync.with(&song, |p| Ok(p.view().text()))
}

#[tauri::command(async)]
pub fn sync_mainline_text(sync: State<'_, Sync>, song: String) -> Result<String, String> {
    sync.with(&song, |p| Ok(p.mainline().text()))
}

#[tauri::command(async)]
pub fn sync_conflicts(sync: State<'_, Sync>, song: String) -> Result<Vec<ViewConflict>, String> {
    sync.with(&song, |p| Ok(ViewConflict::all(p.view())))
}

#[tauri::command(async)]
pub fn sync_status(sync: State<'_, Sync>, song: String) -> Result<Status, String> {
    sync.with(&song, |p| Ok(Status::of(p)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "band-sheets-desktop-{name}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn settings_keep_their_ids() {
        let dir = scratch("settings");
        let path = dir.join("sync.json");
        let first = Settings::load_or_create(&path).unwrap();
        assert!(first.device.starts_with('d') && first.device.len() == 13);
        assert!(first.person.starts_with('p') && first.person.len() == 13);
        band_sheets_core::validate_device(&first.device).unwrap();
        assert_eq!(first.root, None);
        assert_eq!(Settings::load_or_create(&path).unwrap(), first);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn an_ai_reads_songs_and_its_drafts_reach_the_inbox() {
        let dir = scratch("mcp");
        let root = dir.join("root");
        fs::create_dir_all(&root).unwrap();
        let sync = Sync::new(dir.join("config").join("sync.json")).unwrap();
        sync.set_root(Some(root.clone())).unwrap();
        let text = "{title: 曲A}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n";
        sync.open("song-1", false).unwrap();
        sync.with("song-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with("song-1", |p| p.adopt_own()).unwrap();
        sync.save("song-1").unwrap();
        sync.open("set-1", true).unwrap();
        sync.save("set-1").unwrap();
        sync.close("song-1").unwrap();

        // Listed and read while it is not open (setlists are not offered).
        let songs = sync.mcp_songs().unwrap();
        assert_eq!(songs.len(), 1);
        assert_eq!(
            (songs[0].id.as_str(), songs[0].title.as_str()),
            ("song-1", "曲A")
        );
        let read = sync.mcp_read("song-1").unwrap();
        assert_eq!(read.text, text);
        assert!(sync.mcp_read("nope").unwrap_err().contains("list_songs"));

        let draft = DraftRequest {
            song: "song-1".into(),
            revision: read.revision.clone(),
            text: text.replace("[C]a", "[C]a [G]by AI"),
            title: "A の案".into(),
        };
        let (written, title) = sync.mcp_draft("claude-code", &draft, 5).unwrap();
        assert_eq!(title, "曲A");
        assert!(written.writer.ends_with(".ai-1"));

        // Saved: the editor opening the song finds it in the inbox, and the
        // song itself is unchanged.
        sync.open("song-1", false).unwrap();
        let inbox = sync.with("song-1", report::inbox).unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].writer, written.writer);
        assert_eq!(inbox[0].draft.as_ref().unwrap().client, "claude-code");
        assert_eq!(sync.with("song-1", |p| Ok(p.view().text())).unwrap(), text);

        // While the song is open the draft goes to the open instance.
        let again = sync.mcp_draft("gemini-cli", &draft, 6).unwrap().0;
        assert!(again.writer.ends_with(".ai-2"));
        assert_eq!(sync.with("song-1", report::inbox).unwrap().len(), 2);
        assert!(
            !sync.with("song-1", |p| Ok(p.needs_save())).unwrap(),
            "saved"
        );

        // A draft made from an older mainline is refused with a reason.
        sync.with("song-1", |p| {
            p.edit(|s| s.import_text(&text.replace("[C]a", "[C]moved")))
        })
        .unwrap();
        sync.with("song-1", |p| p.adopt_own()).unwrap();
        let stale = sync.mcp_draft("claude-code", &draft, 7).unwrap_err();
        assert!(stale.contains("read_song again"), "{stale}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_song_is_opened_edited_and_saved_in_the_root() {
        let dir = scratch("sync");
        let root = dir.join("root");
        fs::create_dir_all(&root).unwrap();
        let sync = Sync::new(dir.join("config").join("sync.json")).unwrap();
        assert!(sync.songs().is_err(), "no root yet");
        assert!(sync.set_root(Some(dir.join("missing"))).is_err());
        sync.set_root(Some(root.clone())).unwrap();

        let opened = sync.open("song-1", false).unwrap();
        assert!(opened.founded && !opened.own_file);
        let text = "{title: t}\n";
        sync.with("song-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with("song-1", |p| p.adopt_own()).unwrap();
        let saved = sync.save("song-1").unwrap();
        assert!(saved.wrote && saved.size.unwrap() > 0);
        assert!(!sync.save("song-1").unwrap().wrote);
        assert_eq!(sync.songs().unwrap(), vec!["song-1"]);
        let listed = sync.list().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].text.as_deref(), Some(text));

        // Opening it again keeps it (nothing is lost before a save).
        assert!(!sync.open("song-1", false).unwrap().founded);
        sync.with("song-1", |p| {
            p.edit(|s| {
                s.import_text(
                    "{title: u}
",
                )
            })
        })
        .unwrap();
        assert!(!sync.open("song-1", false).unwrap().founded);
        assert!(sync.with("song-1", |p| Ok(p.needs_save())).unwrap());
        sync.with("song-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with("song-1", |p| p.save()).unwrap();

        // Changing the root saves what is open first.
        sync.with("song-1", |p| {
            p.edit(|s| {
                s.import_text(
                    "{title: v}
",
                )
            })
        })
        .unwrap();
        let other = dir.join("other");
        fs::create_dir_all(&other).unwrap();
        sync.set_root(Some(other)).unwrap();
        sync.set_root(Some(root.clone())).unwrap();
        assert!(!sync.open("song-1", false).unwrap().founded);
        assert_eq!(
            sync.with("song-1", |p| Ok(p.view().text())).unwrap(),
            "{title: v}
"
        );
        sync.with("song-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with("song-1", |p| p.save()).unwrap();

        sync.close("song-1").unwrap();
        assert!(sync.with("song-1", |p| p.save()).is_err());
        assert!(!sync.open("song-1", false).unwrap().founded);
        assert_eq!(sync.with("song-1", |p| Ok(p.view().text())).unwrap(), text);
        assert!(sync.open("../x", false).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_setlist_lives_in_the_parents_folder_and_is_listed() {
        let dir = scratch("parents");
        let root = dir.join("root");
        fs::create_dir_all(&root).unwrap();
        let sync = Sync::new(dir.join("config").join("sync.json")).unwrap();
        sync.set_root(Some(root.clone())).unwrap();
        assert!(sync.open("song-1", false).unwrap().founded);
        assert!(sync.open("set-1", true).unwrap().founded);
        let text = "{title: 春ライブ}\n{kind: setlist}\n{song: song-1 | 曲}\n";
        sync.with("set-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with("set-1", |p| p.adopt_own()).unwrap();
        assert!(sync.save("set-1").unwrap().wrote);
        sync.save("song-1").unwrap();
        assert!(
            root.join(".ice")
                .join("parents")
                .join("set-1")
                .join("project.json")
                .is_file()
        );
        assert!(!root.join("set-1").exists());
        assert_eq!(sync.songs().unwrap(), vec!["song-1", "set-1"]);

        sync.close("set-1").unwrap();
        let listed = sync.list().unwrap();
        let set = listed.iter().find(|l| l.song == "set-1").unwrap();
        assert_eq!(set.text.as_deref(), Some(text));
        assert!(set.summary.as_ref().unwrap().is_mainline);
        assert!(!sync.open("set-1", true).unwrap().founded);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_new_device_is_registered_on_every_song_and_takes_the_person() {
        let dir = scratch("devices");
        let root = dir.join("root");
        fs::create_dir_all(&root).unwrap();
        let a = Sync::new(dir.join("a").join("sync.json")).unwrap();
        let b = Sync::new(dir.join("b").join("sync.json")).unwrap();
        a.set_root(Some(root.clone())).unwrap();
        a.set_profile("自宅のデスクトップ", "MrK").unwrap();
        assert!(a.set_profile(" ", "MrK").is_err());
        let text = "{title: t}
";
        assert!(a.open("song-1", false).unwrap().founded);
        a.with("song-1", |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        a.with("song-1", |p| p.adopt_own()).unwrap();
        a.save("song-1").unwrap();

        // B announces itself; A sees it, unregistered, with its code.
        b.set_root(Some(root.clone())).unwrap();
        b.set_profile("仕事部屋のPC", "MrK").unwrap();
        // B founds a song of its own before it is registered.
        assert!(b.open("song-9", false).unwrap().founded);
        b.save("song-9").unwrap();
        let bs = b.settings().unwrap();
        let seen = a.devices().unwrap();
        assert_eq!(seen.unregistered.len(), 1);
        let new = &seen.unregistered[0];
        assert_eq!(new.device, bs.device);
        assert_eq!(new.name.as_deref(), Some("仕事部屋のPC"));
        assert_eq!(new.code, device_code(&bs.device));
        let listed = b.list().unwrap();
        let song1 = |l: Vec<Listed>| l.into_iter().find(|x| x.song == "song-1").unwrap();
        assert!(!song1(listed).summary.unwrap().is_mainline);
        // Listing only reads: no file of B's for a song it never opened.
        let b_file = root
            .join("song-1")
            .join("devices")
            .join(format!("{}.bin", bs.device));
        assert!(!b_file.exists());

        // A registers B on every song it writes the mainline of.
        assert_eq!(a.register_own(&bs.device).unwrap().songs, 1);
        assert!(a.register_own(&a.settings().unwrap().device).is_err());
        let seen = a.devices().unwrap();
        assert!(seen.unregistered.is_empty());
        assert_eq!(seen.own[0].device, bs.device);

        // B finds its writer in the registry: same person, knows A.
        // Its own earlier song (founded with its old person) does not take
        // the person back, however often the list is read.
        let listed = b.list().unwrap();
        assert!(song1(listed).summary.unwrap().is_mainline);
        let (sa, sb) = (a.settings().unwrap(), b.settings().unwrap());
        assert_eq!(sb.person, sa.person);
        assert_eq!(sb.own, vec![sa.device.clone()]);
        b.list().unwrap();
        assert_eq!(b.settings().unwrap().person, sa.person);

        // A new song founded on A has B as a mainline writer too.
        assert!(a.open("song-2", false).unwrap().founded);
        let writers = a.with("song-2", |p| Ok(p.mainline_writers())).unwrap();
        assert!(writers.iter().any(|w| w.writer == main_writer(&sb.device)));
        a.save("song-2").unwrap();
        // ...unless the owner turned that off.
        a.set_include_own(false).unwrap();
        a.open("song-3", false).unwrap();
        assert_eq!(
            a.with("song-3", |p| Ok(p.mainline_writers()))
                .unwrap()
                .len(),
            1
        );
        a.save("song-3").unwrap();

        // 「本線から外す」
        assert_eq!(a.unregister_own(&sb.device).unwrap().songs, 2);
        assert!(a.settings().unwrap().own.is_empty());
        assert!(a.unregister_own(&a.settings().unwrap().device).is_err());
        assert!(a.unregister_own("../x").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn in_the_web_apps_folder_a_song_waits_for_its_place_and_links_by_code() {
        let dir = scratch("web");
        let root = dir.join("band-sheets");
        let syncd = root.join("sync");
        fs::create_dir_all(&syncd).unwrap();
        let sync = Sync::new(dir.join("config").join("sync.json")).unwrap();
        sync.set_root(Some(root.clone())).unwrap();
        let me = sync.settings().unwrap();
        let song = "0b6f3c1e-4c1a-4d8e-9a57-1f0e2d3c4b5a";
        let text = "{title: t}
";

        assert!(sync.open(song, false).unwrap().founded);
        sync.with(song, |p| p.edit(|s| s.import_text(text)))
            .unwrap();
        sync.with(song, |p| p.adopt_own()).unwrap();
        assert!(sync.save(song).unwrap().wrote);
        let in_sync = || {
            let mut n: Vec<String> = fs::read_dir(&syncd)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            n.sort();
            n
        };
        assert!(in_sync().is_empty(), "never creates a file in sync/");
        assert_eq!(sync.songs().unwrap(), vec![song]);
        sync.close(song).unwrap();

        // The web app links this desktop by its code.
        let link = syncd.join(format!("link-{}.json", device_code(&me.device)));
        fs::write(
            &link,
            format!(
                r#"{{"format":"band-sheets-link-1","code":"{}","webPerson":"perm-1"}}"#,
                device_code(&me.device)
            ),
        )
        .unwrap();
        let listed = sync.list().unwrap();
        assert_eq!(listed[0].text.as_deref(), Some(text));
        assert_eq!(sync.settings().unwrap().person, "perm-1");
        let answer: serde_json::Value = serde_json::from_slice(&fs::read(&link).unwrap()).unwrap();
        assert_eq!(answer["device"], me.device.as_str());
        assert_eq!(answer["person"], "perm-1");
        let project = answer["songs"][0]["project"].as_str().unwrap().to_string();

        // The web app creates the project, the desktop's place and its own
        // file (copied here from the desktop's, as any device file would do).
        fs::write(syncd.join(format!("{song}.project.json")), &project).unwrap();
        fs::write(syncd.join(format!("{song}.{}.bin", me.device)), b"").unwrap();
        sync.list().unwrap();
        let mine = fs::read(syncd.join(format!("{song}.{}.bin", me.device))).unwrap();
        assert!(
            !mine.is_empty(),
            "the next list moves the file to its place"
        );
        let answer: serde_json::Value = serde_json::from_slice(&fs::read(&link).unwrap()).unwrap();
        assert!(answer["songs"].as_array().unwrap().is_empty());
        fs::write(syncd.join(format!("{song}.wabcdefabcdef.bin")), &mine).unwrap();

        // The web app's device is registered on the mainline (same account).
        sync.open(song, false).unwrap();
        let writers = sync.with(song, |p| Ok(p.mainline_writers())).unwrap();
        assert!(writers.iter().any(|w| w.writer == "wabcdefabcdef.main"));
        sync.save(song).unwrap();
        let _ = fs::remove_dir_all(dir);
    }
}
