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
//! installation. The storage is behind [`ProjectStore`] so the same logic can
//! later write to Google Drive from the web app; [`DirStore`] is the local
//! folder (also the folder that Google Drive for desktop syncs, which keeps a
//! file's Drive id when it is replaced through a temporary name — checked
//! 2026-12-05).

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
}

/// Writes `bytes` to `dir/name` through a temporary name, so a syncing cloud
/// client never picks up half a file.
fn write_through_temp(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let temp = dir.join(format!("{name}.tmp"));
    fs::write(&temp, bytes)?;
    fs::rename(&temp, dir.join(name))
}

fn read_if_there(path: &Path) -> io::Result<Option<Vec<u8>>> {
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
