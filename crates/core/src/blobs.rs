//! Blobs: recorded audio files the timeline's clips point at (D6-1, #242,
//! docs/timeline-design.md §3) and plugin states the inserts point at
//! (D7-3b, docs/mix-design.md §6).
//!
//! ```text
//! <root>/blobs/<sha256 hex>.wav
//! <root>/blobs/<sha256 hex>.flac
//! <root>/blobs/<sha256 hex>.mid
//! <root>/blobs/<sha256 hex>.state
//! ```
//!
//! One folder for the whole sync root (two songs using one recording share
//! it), also in the web app's folder, which the web app never reads. A
//! blob's name is its content's hash, so a written blob never changes: it
//! is written through a unique temporary name and only when missing. Only
//! the desktop writes blobs (not built for wasm32). Nothing removes them
//! yet.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::{Error, Library};

/// The folder's name under the sync root.
pub const BLOB_DIR: &str = "blobs";

/// What a blob holds, which its extension says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobKind {
    /// A recording (`.wav`).
    Audio,
    /// A recording, compressed (`.flac`, D10, #308).
    Flac,
    /// A MIDI clip (`.mid`, D11, #340).
    Midi,
    /// A plugin's state (`.state`, D7-3b).
    State,
}

impl BlobKind {
    const ALL: [Self; 4] = [Self::Audio, Self::Flac, Self::Midi, Self::State];

    fn extension(self) -> &'static str {
        match self {
            BlobKind::Audio => ".wav",
            BlobKind::Flac => ".flac",
            BlobKind::Midi => ".mid",
            BlobKind::State => ".state",
        }
    }
}

/// A blob's name: 64 lowercase hex digits + `.wav`, `.flac`, `.mid` or `.state`
/// (TS `BLOB_NAME` / `MIDI_NAME` / `STATE_NAME` in apps/web/src/lib/timeline.ts). Anything
/// else is refused before it touches a path, so a line of the song can
/// never point outside `blobs/`.
pub fn validate_blob(name: &str) -> Result<(), Error> {
    let hash = (BlobKind::ALL.iter()).find_map(|kind| name.strip_suffix(kind.extension()));
    let ok = hash.is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidBlob(name.to_string()))
    }
}

/// The name `bytes` are stored under.
fn blob_name(bytes: &[u8], kind: BlobKind) -> String {
    name_of_hash(Sha256::digest(bytes).as_slice(), kind)
}

fn name_of_hash(hash: &[u8], kind: BlobKind) -> String {
    let mut name = String::with_capacity(70);
    for b in hash {
        name.push_str(&format!("{b:02x}"));
    }
    name.push_str(kind.extension());
    name
}

/// Renames tried this many times, [`RENAME_WAIT`] apart: a sync app or a
/// virus scanner may hold a new file for a moment (Windows refuses then).
const RENAME_TRIES: u32 = 5;
const RENAME_WAIT: std::time::Duration = std::time::Duration::from_millis(200);

fn rename_with_retries(from: &Path, to: &Path) -> io::Result<()> {
    let mut tries = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(_) if tries + 1 < RENAME_TRIES && !to.is_file() => {
                tries += 1;
                std::thread::sleep(RENAME_WAIT);
            }
            Err(e) => return Err(e),
        }
    }
}

/// A temporary name no other write (in this process or another) uses.
fn temp_name(name: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!(
        ".{name}.{}-{}-{nanos}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

impl Library {
    /// `<root>/blobs`.
    pub fn blob_dir(&self) -> PathBuf {
        self.root().join(BLOB_DIR)
    }

    /// Where blob `name` is (whether or not it is there yet).
    pub fn blob_path(&self, name: &str) -> Result<PathBuf, Error> {
        validate_blob(name)?;
        Ok(self.blob_dir().join(name))
    }

    /// Whether blob `name` is here (the sync app may not have brought it).
    pub fn has_blob(&self, name: &str) -> Result<bool, Error> {
        Ok(self.blob_path(name)?.is_file())
    }

    /// Stores `bytes` as a recording and gives the blob's name. Writes
    /// nothing when a blob of that name is already here (its content is
    /// the same).
    pub fn put_blob(&self, bytes: &[u8]) -> Result<String, Error> {
        self.put_blob_as(bytes, BlobKind::Audio)
    }

    /// [`Library::put_blob`] for a blob of `kind`.
    pub fn put_blob_as(&self, bytes: &[u8], kind: BlobKind) -> Result<String, Error> {
        let name = blob_name(bytes, kind);
        let path = self.blob_path(&name)?;
        if path.is_file() {
            return Ok(name);
        }
        let dir = self.blob_dir();
        fs::create_dir_all(&dir)?;
        let temp = dir.join(temp_name(&name));
        let written = (|| -> io::Result<()> {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            rename_with_retries(&temp, &path)
        })();
        if let Err(e) = written {
            let _ = fs::remove_file(&temp);
            // Someone else (another process, the sync app) put it meanwhile.
            if path.is_file() {
                return Ok(name);
            }
            return Err(e.into());
        }
        Ok(name)
    }

    /// Stores the file at `source` (a recorded take, D6-2) and gives the
    /// blob's name, without reading it into memory: its hash is taken while
    /// it is copied to a temporary file in `blobs/`, which then gets the
    /// blob's name (tried again a few times while something holds it). The
    /// source is left as it is: the caller removes it once this succeeded.
    pub fn put_blob_file(&self, source: &Path) -> Result<String, Error> {
        self.put_blob_file_as(source, BlobKind::Audio)
    }

    /// [`Library::put_blob_file`] for a blob of `kind` (a plugin's state
    /// the engine wrote, D7-3b).
    pub fn put_blob_file_as(&self, source: &Path, kind: BlobKind) -> Result<String, Error> {
        let dir = self.blob_dir();
        fs::create_dir_all(&dir)?;
        let temp = dir.join(temp_name("take"));
        let copied = (|| -> io::Result<String> {
            let mut from = fs::File::open(source)?;
            let mut to = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0u8; 1 << 16];
            loop {
                let n = from.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                hasher.update(&buffer[..n]);
                to.write_all(&buffer[..n])?;
            }
            to.sync_all()?;
            Ok(name_of_hash(hasher.finalize().as_slice(), kind))
        })();
        let name = match copied {
            Ok(name) => name,
            Err(e) => {
                let _ = fs::remove_file(&temp);
                return Err(e.into());
            }
        };
        let path = self.blob_path(&name)?;
        if path.is_file() {
            let _ = fs::remove_file(&temp);
            return Ok(name);
        }
        if let Err(e) = rename_with_retries(&temp, &path) {
            let _ = fs::remove_file(&temp);
            if path.is_file() {
                return Ok(name);
            }
            return Err(e.into());
        }
        Ok(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        let good = format!("{}.wav", "0a".repeat(32));
        assert!(validate_blob(&good).is_ok());
        assert!(validate_blob(&format!("{}.state", "0a".repeat(32))).is_ok());
        assert!(validate_blob(&format!("{}.flac", "0a".repeat(32))).is_ok());
        assert!(validate_blob(&format!("{}.mid", "0a".repeat(32))).is_ok());
        for bad in [
            String::new(),
            ".wav".into(),
            format!("{}.wav", "0A".repeat(32)),
            format!("{}.wav", "0a".repeat(31)),
            format!("{}.WAV", "0a".repeat(32)),
            format!("../{good}"),
            format!("{}/../x.wav", "0a".repeat(31)),
            format!("{good}.tmp"),
            format!("{}.State", "0a".repeat(32)),
            format!("{}.wav.state", "0a".repeat(32)),
            format!("{}.wav.flac", "0a".repeat(32)),
            format!("{}.FLAC", "0a".repeat(32)),
            format!("{}.midi", "0a".repeat(32)),
        ] {
            assert!(validate_blob(&bad).is_err(), "{bad:?}");
        }
        // SHA-256 of "abc".
        assert_eq!(
            blob_name(b"abc", BlobKind::Audio),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.wav"
        );
        assert_eq!(
            blob_name(b"abc", BlobKind::State),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.state"
        );
    }

    #[test]
    fn temp_names_differ() {
        assert_ne!(temp_name("x"), temp_name("x"));
    }
}
