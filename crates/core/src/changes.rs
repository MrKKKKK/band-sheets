//! Change folders: one writer per folder (issue #130, design memo
//! 「1ファイル1書き手」).
//!
//! ```text
//! <project>/project.json                         written once by the founder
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
//! Which folders make the mainline and which are personal layers is
//! [`crate::Project`]'s business; the store only moves bytes. One writer
//! id must never be used by two processes at once (the next file name
//! would collide, which [`ChangeStore::create`] refuses instead of
//! overwriting).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::song_doc::validate_writer;

/// Where change files live. File names are compared as strings.
pub trait ChangeStore {
    /// Writer ids that have a folder.
    fn writers(&self) -> io::Result<Vec<String>>;
    /// Change file names of `writer`, sorted.
    fn files(&self, writer: &str) -> io::Result<Vec<String>>;
    fn read(&self, writer: &str, file: &str) -> io::Result<Vec<u8>>;
    /// Creates a NEW file; fails if it already exists.
    fn create(&mut self, writer: &str, file: &str, bytes: &[u8]) -> io::Result<()>;
    /// `project.json`, if there is one.
    fn read_project(&self) -> io::Result<Option<Vec<u8>>>;
    /// Writes `project.json`; fails if it already exists.
    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()>;
}

/// Writes `bytes` to `target` through a temporary name, so a syncing cloud
/// client never picks up half a file; refuses to overwrite.
fn create_new(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let target = dir.join(name);
    if target.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("{} already exists", target.display()),
        ));
    }
    let temp = dir.join(format!("{name}.tmp"));
    fs::write(&temp, bytes)?;
    fs::rename(&temp, &target)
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
        // `files` ignores the temporary name.
        create_new(&self.dir(writer), file, bytes)
    }

    fn read_project(&self) -> io::Result<Option<Vec<u8>>> {
        match fs::read(self.root.join("project.json")) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()> {
        create_new(&self.root, "project.json", bytes)
    }
}
