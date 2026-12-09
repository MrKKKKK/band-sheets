//! The web app's folder, shared with a desktop (issue #162, decided
//! 2026-12-06 in docs/ice-decisions.md). The web app (Drive scope
//! `drive.file`) sees only files it created itself, so it keeps every song
//! in one folder and creates every file a desktop writes:
//!
//! ```text
//! band-sheets/sync/<songId>.project.json      the web app creates it (a parent
//!                                             project's says `kind: "parent"`)
//! band-sheets/sync/<songId>.<device>.bin      the web app creates it, the device rewrites it
//! band-sheets/sync/link-<code>.json           the web app creates it, the desktop answers in it
//! ```
//!
//! A desktop whose sync root is that folder (as Google Drive for desktop
//! syncs it) rewrites only files that are already there: a file it created
//! would be invisible to the web app (and could come back as a same-named
//! duplicate). Until the web app has made its place, the desktop keeps its
//! file and the `project.json` of a song it founded in a local pending
//! folder, and asks for the places in its link file ([`Library::answer_link`]).

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::library::{Library, kind_of, validate_song};
use crate::song_doc::validate_device;
use crate::store::{ProjectStore, read_if_there, write_through_temp};
use crate::{DocKind, Error};

const LINK_FORMAT: &str = "band-sheets-link-1";

/// `<song>.project.json` → the song.
fn project_song(name: &str) -> Option<&str> {
    let song = name.strip_suffix(".project.json")?;
    validate_song(song).is_ok().then_some(song)
}

/// `<song>.<device>.bin` → the song and the device. Song ids have no `.`;
/// a cloud client's duplicate (`<song>.<device> (1).bin`) is not a device.
fn device_file(name: &str) -> Option<(&str, &str)> {
    let (song, device) = name.strip_suffix(".bin")?.split_once('.')?;
    (validate_song(song).is_ok() && validate_device(device).is_ok()).then_some((song, device))
}

/// Non-empty file names in `dir` (none when it is missing). The web app
/// creates a device's place empty: an empty file is no file yet.
fn file_names(dir: &Path) -> io::Result<Vec<String>> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && let Some(name) = entry.file_name().to_str()
        {
            names.push(name.to_string());
        }
    }
    names.sort();
    Ok(names)
}

/// A file's bytes, `None` when it is missing or empty.
fn read_full(path: &Path) -> io::Result<Option<Vec<u8>>> {
    Ok(read_if_there(path)?.filter(|bytes| !bytes.is_empty()))
}

fn remove_if_there(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// One song in the web app's folder, as one device sees it.
pub struct WebStore {
    sync: PathBuf,
    pending: PathBuf,
    song: String,
    /// The only device that writes through this store.
    device: String,
}

impl WebStore {
    /// `sync` is the web app's `sync/` folder, `pending` this installation's
    /// local folder for what has no place there yet.
    pub fn new(
        sync: impl Into<PathBuf>,
        pending: impl Into<PathBuf>,
        song: &str,
        device: &str,
    ) -> Result<Self, Error> {
        validate_song(song)?;
        validate_device(device)?;
        Ok(Self {
            sync: sync.into(),
            pending: pending.into(),
            song: song.into(),
            device: device.into(),
        })
    }

    fn file_name(&self, device: &str) -> String {
        format!("{}.{device}.bin", self.song)
    }

    fn project_name(&self) -> String {
        format!("{}.project.json", self.song)
    }

    /// Whether the web app has made this device's place in `sync/`.
    pub fn has_place(&self) -> bool {
        self.sync.join(self.file_name(&self.device)).is_file()
    }

    /// Whether `sync/` has the song's `project.json`.
    pub fn has_project(&self) -> bool {
        matches!(read_full(&self.sync.join(self.project_name())), Ok(Some(_)))
    }

    fn pending_file(&self) -> PathBuf {
        self.pending.join(self.file_name(&self.device))
    }

    fn pending_project(&self) -> PathBuf {
        self.pending.join(self.project_name())
    }
}

impl ProjectStore for WebStore {
    fn devices(&self) -> io::Result<Vec<String>> {
        let mut devices = BTreeSet::new();
        for name in file_names(&self.sync)? {
            if let Some((song, device)) = device_file(&name)
                && song == self.song
                && read_full(&self.sync.join(&name))?.is_some()
            {
                devices.insert(device.to_string());
            }
        }
        if self.pending_file().is_file() {
            devices.insert(self.device.clone());
        }
        Ok(devices.into_iter().collect())
    }

    fn read(&self, device: &str) -> io::Result<Option<Vec<u8>>> {
        if device == self.device
            && let Some(bytes) = read_full(&self.pending_file())?
        {
            return Ok(Some(bytes));
        }
        read_full(&self.sync.join(self.file_name(device)))
    }

    fn write(&mut self, device: &str, bytes: &[u8]) -> io::Result<()> {
        if device != self.device {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("this store writes only {}'s file", self.device),
            ));
        }
        let name = self.file_name(device);
        if !self.has_place() {
            return write_through_temp(&self.pending, &name, bytes);
        }
        // The place exists: rewrite it (Drive for desktop keeps its id and
        // appProperties, #162 probe), then drop what waited locally.
        write_through_temp(&self.sync, &name, bytes)?;
        remove_if_there(&self.pending_file())?;
        if self.has_project() {
            remove_if_there(&self.pending_project())?;
        }
        Ok(())
    }

    fn read_project(&self) -> io::Result<Option<Vec<u8>>> {
        match read_full(&self.sync.join(self.project_name()))? {
            Some(bytes) => Ok(Some(bytes)),
            None => read_full(&self.pending_project()),
        }
    }

    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()> {
        if self.read_project()?.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} already exists", self.project_name()),
            ));
        }
        // Never in sync/: the web app creates it from the link file.
        write_through_temp(&self.pending, &self.project_name(), bytes)
    }

    fn waits_for_place(&self, device: &str) -> bool {
        device == self.device && self.pending_file().is_file() && self.has_place()
    }
}

/// A song the desktop needs a place for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkSong {
    pub song: String,
    /// The song's `project.json` text, when `sync/` has none (founded on
    /// the desktop): the web app creates `<song>.project.json` with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// `sync/link-<code>.json`: the web app creates it with the desktop's code
/// (and what it wants the desktop to know); the desktop that has that code
/// answers in it with who it is and the songs it needs places for. Fields
/// the desktop does not know are kept as the web app wrote them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkFile {
    pub format: String,
    pub code: String,
    /// The web app's person id (the Drive account), when it gave one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_person: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person: Option<String>,
    #[serde(default)]
    pub songs: Vec<LinkSong>,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

/// What the desktop's answer in its link file did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkAnswer {
    /// The link file was rewritten (it changed).
    pub written: bool,
    /// The web app's person id, when it gave one.
    pub web_person: Option<String>,
    /// Songs still waiting for a place.
    pub waiting: Vec<String>,
}

/// Who answers a link file.
pub struct LinkDevice<'a> {
    pub device: &'a str,
    pub name: &'a str,
    pub owner: &'a str,
    pub person: &'a str,
}

impl Library {
    /// The web app's folder at `root` (`root/sync/` holds the songs), with
    /// this installation's `pending` folder.
    pub fn web(root: impl Into<PathBuf>, pending: impl Into<PathBuf>) -> Self {
        Self::with_layout(root.into(), Some(pending.into()))
    }

    /// The web app's folder when `root` has a `sync/` folder (that is not a
    /// song's folder), else a folder of song folders.
    pub fn detect(root: impl Into<PathBuf>, pending: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let sync = root.join("sync");
        if sync.is_dir() && !sync.join("project.json").is_file() {
            Self::web(root, pending)
        } else {
            Self::new(root)
        }
    }

    pub(crate) fn sync_dir(&self) -> PathBuf {
        self.root().join("sync")
    }

    /// Projects of the web app's folder (of `kind`, else all): a
    /// `project.json` in `sync/` or one waiting in `pending`.
    pub(crate) fn web_projects(
        &self,
        pending: &Path,
        kind: Option<DocKind>,
    ) -> Result<Vec<String>, Error> {
        let mut songs = BTreeSet::new();
        for dir in [self.sync_dir(), pending.to_path_buf()] {
            for name in file_names(&dir)? {
                let path = dir.join(&name);
                if let Some(song) = project_song(&name)
                    && read_full(&path)?.is_some()
                    && kind.is_none_or(|k| kind_of(&path).is_ok_and(|of| of == k))
                {
                    songs.insert(song.to_string());
                }
            }
        }
        Ok(songs.into_iter().collect())
    }

    fn link_path(&self, code: &str) -> PathBuf {
        self.sync_dir().join(format!("link-{code}.json"))
    }

    /// Answers this device's link file, `sync/link-<code>.json`, if the web
    /// app made one: who this device is and the songs it has no place for
    /// (with the `project.json` the web app needs to create). Never creates
    /// the file. `None`: not the web app's folder, or no link file (not
    /// linked yet, or it does not read yet).
    pub fn answer_link(&self, me: &LinkDevice) -> Result<Option<LinkAnswer>, Error> {
        let Some(pending) = self.pending() else {
            return Ok(None);
        };
        validate_device(me.device)?;
        let code = crate::device_code(me.device);
        let path = self.link_path(&code);
        let Some(bytes) = read_full(&path)? else {
            return Ok(None);
        };
        let Ok(mut link) = serde_json::from_slice::<LinkFile>(&bytes) else {
            return Ok(None);
        };
        if link.format != LINK_FORMAT || link.code != code {
            return Ok(None);
        }
        let mut songs = Vec::new();
        for song in self.web_projects(pending, None)? {
            let store = WebStore::new(self.sync_dir(), pending, &song, me.device)?;
            if store.has_place() {
                continue;
            }
            let project = if store.has_project() {
                None
            } else {
                store
                    .read_project()?
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
            };
            songs.push(LinkSong { song, project });
        }
        let waiting = songs.iter().map(|s| s.song.clone()).collect();
        let answered = LinkFile {
            device: Some(me.device.into()),
            name: Some(me.name.into()),
            owner: Some(me.owner.into()),
            person: Some(me.person.into()),
            songs,
            ..link.clone()
        };
        let written = answered != link;
        if written {
            link = answered;
            let bytes = serde_json::to_vec_pretty(&link).expect("link file serializes");
            write_through_temp(&self.sync_dir(), &format!("link-{code}.json"), &bytes)?;
        }
        Ok(Some(LinkAnswer {
            written,
            web_person: link.web_person,
            waiting,
        }))
    }
}
