//! band-sheets core: the `.bandsheet` file format and the song's sync layer,
//! shared by the desktop app and, as WASM, the web app.
//!
//! - Step 1 (issue #127): [`split`] cuts a `.bandsheet` text into
//!   [`Block`]s and [`join`] puts them back byte for byte.
//! - Step 2 (issue #130): [`SongDoc`] keeps the blocks in an Automerge
//!   document (concurrent edits of one block = [`Conflict`], 案A/案B), and
//!   [`Replica`] reads and writes it through one-writer change folders.

mod blocks;
mod changes;
mod song_doc;
mod syntax;

pub use blocks::{Block, BlockKind, MetaField, join, split};
pub use changes::{ChangeStore, DirStore, Replica};
pub use song_doc::{Conflict, Orphan, SongDoc, kind_key, validate_writer};
pub use syntax::{Directive, end_kind, parse_directive, section_header_label, start_kind};

/// Errors of the sync layer.
#[derive(Debug)]
pub enum Error {
    /// Writer ids must be 1–64 of `A-Z a-z 0-9 _ -`.
    InvalidWriter(String),
    /// `resolve` was given a candidate index the block does not have.
    NoSuchCandidate(String, usize),
    Automerge(automerge::AutomergeError),
    Io(std::io::Error),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidWriter(w) => write!(f, "invalid writer id {w:?}"),
            Self::NoSuchCandidate(id, i) => write!(f, "block {id:?} has no candidate {i}"),
            Self::Automerge(e) => write!(f, "automerge: {e}"),
            Self::Io(e) => write!(f, "io: {e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Automerge(e) => Some(e),
            Self::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<automerge::AutomergeError> for Error {
    fn from(e: automerge::AutomergeError) -> Self {
        Self::Automerge(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}
