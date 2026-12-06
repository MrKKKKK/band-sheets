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

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use band_sheets_core::report::{Status, ViewConflict};
use band_sheets_core::{DirStore, Library, Project, ProjectStore, Pulled};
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
    /// file): `p` + 12 of a–z0–9.
    pub person: String,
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
    songs: HashMap<String, Project<DirStore>>,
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
}

fn own_file(project: &Project<DirStore>) -> Result<Option<Vec<u8>>, String> {
    project.store().read(project.device()).map_err(err)
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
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
        Ok(inner.settings.clone())
    }

    fn library(inner: &Inner) -> Result<Library, String> {
        let root = inner.settings.root.as_ref().ok_or("no sync folder")?;
        Ok(Library::new(root))
    }

    pub fn songs(&self) -> Result<Vec<String>, String> {
        let inner = self.lock()?;
        Self::library(&inner)?.songs().map_err(err)
    }

    /// Opens (or founds) `song`. A song already open stays open (with any
    /// edits not saved yet) and reads the other devices' files again.
    pub fn open(&self, song: &str) -> Result<Opened, String> {
        let mut inner = self.lock()?;
        if let Some(project) = inner.songs.get_mut(song) {
            project.pull().map_err(err)?;
            let own_file = own_file(project)?.is_some();
            return Ok(Opened {
                founded: false,
                own_file,
            });
        }
        let lib = Self::library(&inner)?;
        let (project, founded) = lib
            .open_or_found(song, &inner.settings.device, &inner.settings.person)
            .map_err(err)?;
        let own_file = own_file(&project)?.is_some();
        inner.songs.insert(song.to_string(), project);
        Ok(Opened { founded, own_file })
    }

    /// Every song in the root with my view of it (an open song's as it is
    /// now; the others are read without writing anything).
    ///
    /// The lock is held only to read the open songs: reading the others'
    /// files does not block the editor's commands.
    pub fn list(&self) -> Result<Vec<Listed>, String> {
        let (lib, device, mut open) = {
            let inner = self.lock()?;
            let open: HashMap<String, String> = inner
                .songs
                .iter()
                .map(|(song, project)| (song.clone(), project.view().text()))
                .collect();
            let device = inner.settings.device.clone();
            (Self::library(&inner)?, device, open)
        };
        let mut out = Vec::new();
        for song in lib.songs().map_err(err)? {
            let text = match open.remove(&song) {
                Some(text) => Some(text),
                None => lib
                    .store(&song)
                    .and_then(|store| Project::open(store, &device))
                    .map(|project| project.view().text())
                    .ok(),
            };
            out.push(Listed { song, text });
        }
        Ok(out)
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

    /// Runs `f` on the open song.
    pub fn with<T>(
        &self,
        song: &str,
        f: impl FnOnce(&mut Project<DirStore>) -> Result<T, band_sheets_core::Error>,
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
    Sync::new(dir.join("sync.json"))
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
pub fn sync_open(sync: State<'_, Sync>, song: String) -> Result<Opened, String> {
    sync.open(&song)
}

#[tauri::command(async)]
pub fn sync_close(sync: State<'_, Sync>, song: String) -> Result<(), String> {
    sync.close(&song)
}

#[tauri::command(async)]
pub fn sync_pull(sync: State<'_, Sync>, song: String) -> Result<Pulled, String> {
    sync.with(&song, |p| p.pull())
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
    fn a_song_is_opened_edited_and_saved_in_the_root() {
        let dir = scratch("sync");
        let root = dir.join("root");
        fs::create_dir_all(&root).unwrap();
        let sync = Sync::new(dir.join("config").join("sync.json")).unwrap();
        assert!(sync.songs().is_err(), "no root yet");
        assert!(sync.set_root(Some(dir.join("missing"))).is_err());
        sync.set_root(Some(root.clone())).unwrap();

        let opened = sync.open("song-1").unwrap();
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
        assert!(!sync.open("song-1").unwrap().founded);
        sync.with("song-1", |p| {
            p.edit(|s| {
                s.import_text(
                    "{title: u}
",
                )
            })
        })
        .unwrap();
        assert!(!sync.open("song-1").unwrap().founded);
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
        assert!(!sync.open("song-1").unwrap().founded);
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
        assert!(!sync.open("song-1").unwrap().founded);
        assert_eq!(sync.with("song-1", |p| Ok(p.view().text())).unwrap(), text);
        assert!(sync.open("../x").is_err());
        let _ = fs::remove_dir_all(dir);
    }
}
