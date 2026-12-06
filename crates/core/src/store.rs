//! Device files: one file per device (issues #130, #139, design memo
//! 「1ファイル1書き手」).
//!
//! ```text
//! <project>/project.json              written once by the founder
//! <project>/devices/<device>.bin      rewritten only by that device
//! ```
//!
//! A device file is the device's whole pool saved by Automerge: every change
//! the device has made or read (its two writers' and the ones it read from
//! other files), compressed. Readers load every device file; which changes
//! make the mainline and which a personal layer is decided by the change's
//! writer (actor), not by the file it came in ([`crate::Project`]). So the
//! owner's file alone carries the mainline and every layer the owner has
//! read: a web member picks that one file (drive.file, docs/ice-decisions.md
//! §6).
//!
//! Only one process may write a device's file: device ids are random per
//! installation. The storage is behind [`ProjectStore`]: [`DirStore`] is the
//! local folder (also the folder that Google Drive for desktop syncs, which keeps a
//! file's Drive id when it is replaced through a temporary name — checked
//! 2026-12-05); [`MemStore`] holds the files in memory for a caller that does
//! the I/O itself (the web app's Worker: the page downloads and uploads).

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::song_doc::validate_device;

/// Where device files live.
pub trait ProjectStore {
    /// Devices that have a file, sorted.
    fn devices(&self) -> io::Result<Vec<String>>;
    /// The device's file; `None` when it has none.
    fn read(&self, device: &str) -> io::Result<Option<Vec<u8>>>;
    /// Replaces the device's file as a whole.
    fn write(&mut self, device: &str, bytes: &[u8]) -> io::Result<()>;
    /// `project.json`, if there is one.
    fn read_project(&self) -> io::Result<Option<Vec<u8>>>;
    /// Writes `project.json`; fails if it already exists.
    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()>;
    /// Whether the device's file is kept somewhere it must move from, so it
    /// is rewritten even when the pool has nothing new (#162: a desktop's
    /// file waiting for the place the web app made).
    fn waits_for_place(&self, _device: &str) -> bool {
        false
    }
}

/// Writes `bytes` to `dir/name` through a temporary name, so a syncing cloud
/// client never picks up half a file.
pub(crate) fn write_through_temp(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let temp = dir.join(format!("{name}.tmp"));
    fs::write(&temp, bytes)?;
    fs::rename(&temp, dir.join(name))
}

pub(crate) fn read_if_there(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// A project folder on the local disk.
pub struct DirStore {
    root: PathBuf,
}

impl DirStore {
    /// `root` is the project folder (it holds `project.json` and `devices/`).
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    fn devices_dir(&self) -> PathBuf {
        self.root.join("devices")
    }
}

impl ProjectStore for DirStore {
    fn devices(&self) -> io::Result<Vec<String>> {
        let dir = self.devices_dir();
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut devices = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if let Some(name) = entry.file_name().to_str()
                && let Some(device) = name.strip_suffix(".bin")
                && entry.file_type()?.is_file()
                && validate_device(device).is_ok()
            {
                devices.push(device.to_string());
            }
        }
        devices.sort();
        Ok(devices)
    }

    fn read(&self, device: &str) -> io::Result<Option<Vec<u8>>> {
        read_if_there(&self.devices_dir().join(format!("{device}.bin")))
    }

    fn write(&mut self, device: &str, bytes: &[u8]) -> io::Result<()> {
        // `devices` ignores the temporary name (`<device>.bin.tmp`).
        write_through_temp(&self.devices_dir(), &format!("{device}.bin"), bytes)
    }

    fn read_project(&self) -> io::Result<Option<Vec<u8>>> {
        read_if_there(&self.root.join("project.json"))
    }

    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()> {
        let target = self.root.join("project.json");
        if target.exists() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("{} already exists", target.display()),
            ));
        }
        write_through_temp(&self.root, "project.json", bytes)
    }
}

/// Device files in memory. The caller puts the files it downloaded
/// ([`Self::put_file`], [`Self::put_project`]) and uploads what
/// [`Self::take_written`] / [`Self::take_created_project`] return.
#[derive(Debug, Default)]
pub struct MemStore {
    project: Option<Vec<u8>>,
    created_project: Option<Vec<u8>>,
    files: BTreeMap<String, Vec<u8>>,
    written: BTreeMap<String, Vec<u8>>,
}

impl MemStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn put_project(&mut self, bytes: Vec<u8>) {
        self.project = Some(bytes);
    }

    /// Puts (or replaces) a device's file; an invalid device id or an empty
    /// file is ignored, as the stores on disk ignore them.
    pub fn put_file(&mut self, device: &str, bytes: Vec<u8>) {
        // An empty file is a place made for a device that has not written
        // it yet (#162), not a device file.
        if validate_device(device).is_ok() && !bytes.is_empty() {
            self.files.insert(device.to_string(), bytes);
        }
    }

    /// `project.json` as [`ProjectStore::create_project`] wrote it, once.
    pub fn take_created_project(&mut self) -> Option<Vec<u8>> {
        self.created_project.take()
    }

    /// Files written since the last call, by device.
    pub fn take_written(&mut self) -> BTreeMap<String, Vec<u8>> {
        std::mem::take(&mut self.written)
    }
}

impl ProjectStore for MemStore {
    fn devices(&self) -> io::Result<Vec<String>> {
        Ok(self.files.keys().cloned().collect())
    }

    fn read(&self, device: &str) -> io::Result<Option<Vec<u8>>> {
        Ok(self.files.get(device).cloned())
    }

    fn write(&mut self, device: &str, bytes: &[u8]) -> io::Result<()> {
        self.files.insert(device.to_string(), bytes.to_vec());
        self.written.insert(device.to_string(), bytes.to_vec());
        Ok(())
    }

    fn read_project(&self) -> io::Result<Option<Vec<u8>>> {
        Ok(self.project.clone())
    }

    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()> {
        if self.project.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "project.json already exists",
            ));
        }
        self.project = Some(bytes.to_vec());
        self.created_project = Some(bytes.to_vec());
        Ok(())
    }
}

/// A song's store in a [`crate::Library`]: its own folder, or its files in
/// the web app's folder (#162).
pub enum SongStore {
    Dir(DirStore),
    Web(crate::web_folder::WebStore),
}

impl SongStore {
    fn inner(&self) -> &dyn ProjectStore {
        match self {
            Self::Dir(s) => s,
            Self::Web(s) => s,
        }
    }

    fn inner_mut(&mut self) -> &mut dyn ProjectStore {
        match self {
            Self::Dir(s) => s,
            Self::Web(s) => s,
        }
    }
}

impl ProjectStore for SongStore {
    fn devices(&self) -> io::Result<Vec<String>> {
        self.inner().devices()
    }

    fn read(&self, device: &str) -> io::Result<Option<Vec<u8>>> {
        self.inner().read(device)
    }

    fn write(&mut self, device: &str, bytes: &[u8]) -> io::Result<()> {
        self.inner_mut().write(device, bytes)
    }

    fn read_project(&self) -> io::Result<Option<Vec<u8>>> {
        self.inner().read_project()
    }

    fn create_project(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.inner_mut().create_project(bytes)
    }

    fn waits_for_place(&self, device: &str) -> bool {
        self.inner().waits_for_place(device)
    }
}
