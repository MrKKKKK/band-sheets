//! Change folders: one writer per folder (issue #130, design memo
//! 「1ファイル1書き手」).
//!
//! ```text
//! <project>/changes/<writer>/000001.bin, 000002.bin, …
//! ```
//!
//! Each writer only ever ADDS files to its own folder: a file holds the
//! writer's own Automerge changes made since its previous file. Pull reads
//! every folder's files not read yet and merges them, in any order — a
//! change whose dependencies have not arrived yet (cloud sync delivers files
//! in no particular order) waits inside Automerge until they do. Files are
//! never rewritten, so cloud storage never sees two writers on one file.
//!
//! The storage is behind [`ChangeStore`] so the same logic can later write
//! to Google Drive from the web app; [`DirStore`] is the local folder.
//! Writer ids are per device for now; one writer id must never be used by
//! two processes at once (the next file name would collide, which
//! [`ChangeStore::create`] refuses instead of overwriting).

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::PathBuf;

use automerge::ChangeHash;

use crate::Error;
use crate::song_doc::{SongDoc, validate_writer, writer_actor};

/// Where change files live. File names are compared as strings.
pub trait ChangeStore {
    /// Writer ids that have a folder.
    fn writers(&self) -> io::Result<Vec<String>>;
    /// Change file names of `writer`, sorted.
    fn files(&self, writer: &str) -> io::Result<Vec<String>>;
    fn read(&self, writer: &str, file: &str) -> io::Result<Vec<u8>>;
    /// Creates a NEW file; fails if it already exists.
    fn create(&mut self, writer: &str, file: &str, bytes: &[u8]) -> io::Result<()>;
}

/// A project folder on the local disk.
pub struct DirStore {
    root: PathBuf,
}

impl DirStore {
    /// `root` is the project folder (it holds `changes/`).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn dir(&self, writer: &str) -> PathBuf {
        self.root.join("changes").join(writer)
    }
}

fn is_change_file(name: &str) -> bool {
    name.len() == 10 && name.ends_with(".bin") && name[..6].bytes().all(|b| b.is_ascii_digit())
}

impl ChangeStore for DirStore {
    fn writers(&self) -> io::Result<Vec<String>> {
        let dir = self.root.join("changes");
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut writers = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if let Some(name) = entry.file_name().to_str()
                && entry.file_type()?.is_dir()
                && validate_writer(name).is_ok()
            {
                writers.push(name.to_string());
            }
        }
        writers.sort();
        Ok(writers)
    }

    fn files(&self, writer: &str) -> io::Result<Vec<String>> {
        let dir = self.dir(writer);
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut files: Vec<String> = fs::read_dir(dir)?
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| is_change_file(n))
            .collect();
        files.sort();
        Ok(files)
    }

    fn read(&self, writer: &str, file: &str) -> io::Result<Vec<u8>> {
        fs::read(self.dir(writer).join(file))
    }

    fn create(&mut self, writer: &str, file: &str, bytes: &[u8]) -> io::Result<()> {
        let dir = self.dir(writer);
        fs::create_dir_all(&dir)?;
        let target = dir.join(file);
        if target.exists() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} already exists", target.display()),
            ));
        }
        // Written under a temporary name first, so a syncing cloud client
        // never picks up half a file (`files` ignores the temporary name).
        let temp = dir.join(format!("{file}.tmp"));
        fs::write(&temp, bytes)?;
        fs::rename(&temp, &target)
    }
}

/// One writer's working copy of a song in a project's change folders.
pub struct Replica<S: ChangeStore> {
    store: S,
    writer: String,
    song: SongDoc,
    /// `(writer, file)` already merged.
    read: HashSet<(String, String)>,
    /// Own changes already in a file.
    saved: HashSet<ChangeHash>,
    next_file: u32,
}

impl<S: ChangeStore> Replica<S> {
    /// Opens the song as `writer` and reads every change file.
    pub fn open(store: S, writer: &str) -> Result<Self, Error> {
        let mut replica = Self {
            store,
            writer: writer.to_string(),
            song: SongDoc::new(writer)?,
            read: HashSet::new(),
            saved: HashSet::new(),
            next_file: 1,
        };
        replica.pull()?;
        Ok(replica)
    }

    pub fn song(&self) -> &SongDoc {
        &self.song
    }

    pub fn song_mut(&mut self) -> &mut SongDoc {
        &mut self.song
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    /// Merges change files not read yet. Returns how many were read.
    pub fn pull(&mut self) -> Result<usize, Error> {
        let mut count = 0;
        for writer in self.store.writers()? {
            for file in self.store.files(&writer)? {
                if writer == self.writer {
                    let n: u32 = file.get(..6).and_then(|s| s.parse().ok()).unwrap_or(0);
                    self.next_file = self.next_file.max(n + 1);
                }
                let key = (writer.clone(), file);
                if self.read.contains(&key) {
                    continue;
                }
                let bytes = self.store.read(&key.0, &key.1)?;
                self.song.doc.load_incremental(&bytes)?;
                self.read.insert(key);
                count += 1;
            }
        }
        // Own changes that came back from the own folder are saved already.
        let me = writer_actor(&self.writer);
        for change in self.song.doc.get_changes(&[]) {
            if *change.actor_id() == me {
                self.saved.insert(change.hash());
            }
        }
        Ok(count)
    }

    /// Writes own changes not saved yet as the next file of the own folder.
    /// Returns its name, or `None` when there was nothing to write.
    pub fn save(&mut self) -> Result<Option<String>, Error> {
        let me = writer_actor(&self.writer);
        let mut bytes = Vec::new();
        let mut hashes = Vec::new();
        for mut change in self.song.doc.get_changes(&[]) {
            if *change.actor_id() == me && !self.saved.contains(&change.hash()) {
                hashes.push(change.hash());
                bytes.extend_from_slice(&change.bytes());
            }
        }
        if hashes.is_empty() {
            return Ok(None);
        }
        let file = format!("{:06}.bin", self.next_file);
        self.store.create(&self.writer, &file, &bytes)?;
        self.read.insert((self.writer.clone(), file.clone()));
        self.saved.extend(hashes);
        self.next_file += 1;
        Ok(Some(file))
    }
}
