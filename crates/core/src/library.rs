//! A folder of song projects (issue #156): the desktop app's sync root,
//! usually a folder that Google Drive for desktop (or Dropbox, OneDrive)
//! syncs. One song is one project (docs/ice-decisions.md §6):
//!
//! ```text
//! <root>/<songId>/project.json
//! <root>/<songId>/devices/<device>.bin
//! <root>/.ice/parents/<parentId>/…              parent projects (#178), same layout
//! ```
//!
//! Or the web app's folder (#162, [`Library::web`]): every song and parent
//! project in `<root>/sync/`, see [`crate::web_folder`]; a parent's
//! `project.json` says `kind: "parent"`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::project::{Project, project_kind};
use crate::store::{DirStore, ProjectStore, SongStore};
use crate::web_folder::WebStore;
use crate::{DocKind, Error};

/// Names Windows keeps for devices, in any case (`CON`, `COM1`, …): a
/// folder cannot have them.
pub(crate) fn reserved_on_windows(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.len() == 4
            && upper.as_bytes()[3].is_ascii_digit())
}

/// Song ids name folders: 1–59 of `A-Z a-z 0-9 _ -` (no `.`, so no `..`
/// and no name Windows would cut a trailing dot from), and not a name
/// Windows keeps for devices. The web app's song ids are UUIDs.
pub fn validate_song(song: &str) -> Result<(), Error> {
    let ok = !song.is_empty()
        && song.len() <= 59
        && song
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && !reserved_on_windows(song);
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidSong(song.to_string()))
    }
}

/// The sync root.
pub struct Library {
    root: PathBuf,
    /// The web app's folder: this installation's folder for what has no
    /// place in `sync/` yet. `None`: one folder per song.
    pending: Option<PathBuf>,
}

impl Library {
    /// A folder of song folders.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self::with_layout(root.into(), None)
    }

    pub(crate) fn with_layout(root: PathBuf, pending: Option<PathBuf>) -> Self {
        Self { root, pending }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether this is the web app's folder ([`Library::web`]).
    pub fn is_web(&self) -> bool {
        self.pending.is_some()
    }

    pub(crate) fn pending(&self) -> Option<&Path> {
        self.pending.as_deref()
    }

    /// The song's store as `device` uses it.
    pub fn store(&self, song: &str, device: &str) -> Result<SongStore, Error> {
        validate_song(song)?;
        Ok(match &self.pending {
            None => SongStore::Dir(DirStore::new(self.root.join(song))),
            Some(pending) => SongStore::Web(WebStore::new(self.sync_dir(), pending, song, device)?),
        })
    }

    /// The parent project's store as `device` uses it (#178).
    pub fn parent_store(&self, parent: &str, device: &str) -> Result<SongStore, Error> {
        validate_song(parent)?;
        Ok(match &self.pending {
            None => SongStore::Dir(DirStore::new(self.parents_dir().join(parent))),
            Some(_) => self.store(parent, device)?,
        })
    }

    fn parents_dir(&self) -> PathBuf {
        self.root.join(".ice").join("parents")
    }

    /// Songs with a `project.json`, sorted. Other folders and files (a
    /// cloud client's own, a song still arriving) are skipped, and so are
    /// parent projects.
    pub fn songs(&self) -> Result<Vec<String>, Error> {
        self.projects(DocKind::Song)
    }

    /// Parent projects with a `project.json`, sorted (#178).
    pub fn parents(&self) -> Result<Vec<String>, Error> {
        self.projects(DocKind::Parent)
    }

    fn projects(&self, kind: DocKind) -> Result<Vec<String>, Error> {
        if let Some(pending) = &self.pending {
            return self.web_projects(pending, Some(kind));
        }
        let dir = match kind {
            DocKind::Song => self.root.clone(),
            DocKind::Parent => self.parents_dir(),
        };
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut songs = Vec::new();
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str()
                && validate_song(name).is_ok()
                && entry.path().join("project.json").is_file()
                && kind_of(&entry.path().join("project.json"))? == kind
            {
                songs.push(name.to_string());
            }
        }
        songs.sort();
        Ok(songs)
    }

    /// Opens the song's project as `device`, or founds it for `person` when
    /// it has none. Returns the project and whether it was founded here (the
    /// caller then imports the song's text). If another process founded it
    /// at the same moment, this opens theirs.
    pub fn open_or_found(
        &self,
        song: &str,
        device: &str,
        person: &str,
    ) -> Result<(Project<SongStore>, bool), Error> {
        self.open_or_found_kind(song, device, person, DocKind::Song)
    }

    /// [`Self::open_or_found`] for a parent project (#178).
    pub fn open_or_found_parent(
        &self,
        parent: &str,
        device: &str,
        person: &str,
    ) -> Result<(Project<SongStore>, bool), Error> {
        self.open_or_found_kind(parent, device, person, DocKind::Parent)
    }

    fn open_or_found_kind(
        &self,
        id: &str,
        device: &str,
        person: &str,
        kind: DocKind,
    ) -> Result<(Project<SongStore>, bool), Error> {
        let open = |store: SongStore| -> Result<Project<SongStore>, Error> {
            let project = Project::open(store, device)?;
            if project.kind() != kind {
                return Err(Error::InvalidProject(format!(
                    "{id:?} is a {:?} project",
                    project.kind()
                )));
            }
            Ok(project)
        };
        let store = self.store_of(id, device, kind)?;
        if store.read_project()?.is_some() {
            return Ok((open(store)?, false));
        }
        match Project::create_kind(store, device, person, id, kind) {
            Ok(project) => Ok((project, true)),
            Err(Error::Io(e)) if e.kind() == io::ErrorKind::AlreadyExists => {
                Ok((open(self.store_of(id, device, kind)?)?, false))
            }
            Err(e) => Err(e),
        }
    }

    fn store_of(&self, id: &str, device: &str, kind: DocKind) -> Result<SongStore, Error> {
        match kind {
            DocKind::Song => self.store(id, device),
            DocKind::Parent => self.parent_store(id, device),
        }
    }
}

/// The kind `project.json` at `path` names; one that cannot be read counts
/// as a song (it is listed, and opening it reports why).
pub(crate) fn kind_of(path: &Path) -> Result<DocKind, Error> {
    Ok(crate::store::read_if_there(path)?
        .and_then(|bytes| project_kind(&bytes))
        .unwrap_or_default())
}
