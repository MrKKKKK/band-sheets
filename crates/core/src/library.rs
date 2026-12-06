//! A folder of song projects (issue #156): the desktop app's sync root,
//! usually a folder that Google Drive for desktop (or Dropbox, OneDrive)
//! syncs. One song is one project (docs/ice-decisions.md §6):
//!
//! ```text
//! <root>/<songId>/project.json
//! <root>/<songId>/devices/<device>.bin
//! ```
//!
//! Or the web app's folder (#162, [`Library::web`]): every song in
//! `<root>/sync/`, see [`crate::web_folder`].

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::Error;
use crate::project::Project;
use crate::store::{DirStore, ProjectStore, SongStore};
use crate::web_folder::WebStore;

/// Names Windows keeps for devices, in any case (`CON`, `COM1`, …): a
/// folder cannot have them.
fn reserved_on_windows(name: &str) -> bool {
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

    /// Songs with a `project.json`, sorted. Other folders and files (a
    /// cloud client's own, a song still arriving) are skipped.
    pub fn songs(&self) -> Result<Vec<String>, Error> {
        if let Some(pending) = &self.pending {
            return self.web_songs(pending);
        }
        let entries = match fs::read_dir(&self.root) {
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
        let store = self.store(song, device)?;
        if store.read_project()?.is_some() {
            return Ok((Project::open(store, device)?, false));
        }
        match Project::create(store, device, person, song) {
            Ok(project) => Ok((project, true)),
            Err(Error::Io(e)) if e.kind() == io::ErrorKind::AlreadyExists => {
                Ok((Project::open(self.store(song, device)?, device)?, false))
            }
            Err(e) => Err(e),
        }
    }
}
