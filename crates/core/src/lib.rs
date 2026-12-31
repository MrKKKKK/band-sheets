//! band-sheets core: the `.bandsheet` file format and the song's sync layer,
//! shared by the desktop app and, as WASM, the web app.
//!
//! - Step 1 (issue #127): [`split`] cuts a `.bandsheet` text into
//!   [`Block`]s and [`join`] puts them back byte for byte.
//! - Step 2 (issue #130): [`SongDoc`] keeps the blocks in an Automerge
//!   document (concurrent edits of one block = [`Conflict`], 案A/案B), kept
//!   built from Automerge changes.
//! - Issue #136: [`Project`] builds the mainline and each personal layer
//!   from everyone's changes (adoption, registry, pinned base).
//! - Issue #139: one file per device ([`ProjectStore`], [`DirStore`]).
//! - Issue #156: a folder of song projects ([`Library`], the desktop app's
//!   sync root) and the JSON the editor is told ([`report`]); devices
//!   announce themselves there ([`DeviceCard`], [`device_code`]).
//! - Issue #162: a desktop shares the web app's folder ([`Library::web`],
//!   [`WebStore`], link files).
//! - Issue #217: MIDI controls mapped to app actions ([`midi`]).
//! - Issue #315: what is played on a MIDI instrument ([`play`]).
//! - Issue #340: the notes of a MIDI clip and its file ([`midi_clip`]),
//!   and the `.mid` files of other programs ([`midi_file`]).
//! - Issue #218: an MCP server's messages ([`mcp`]); AI drafts as layers
//!   ([`Project::write_draft`]).

#[cfg(not(target_arch = "wasm32"))]
mod blobs;
mod blocks;
mod devices;
mod library;
pub mod mcp;
pub mod midi;
#[cfg(not(target_arch = "wasm32"))]
pub mod midi_clip;
#[cfg(not(target_arch = "wasm32"))]
pub mod midi_edit;
#[cfg(not(target_arch = "wasm32"))]
pub mod midi_file;
mod order;
pub mod play;
mod project;
pub mod report;
mod song_doc;
mod store;
mod syntax;
mod web_folder;

pub use automerge::ChangeHash;
#[cfg(not(target_arch = "wasm32"))]
pub use blobs::{BlobKind, validate_blob};
pub use blocks::{Block, BlockKind, DocKind, MetaField, join, set_song_id, split, split_parent};
pub use devices::{DeviceCard, device_code};
pub use library::{Library, validate_song};
pub use project::{
    Base, BlockChange, ChangeKind, Decision, DraftInfo, DraftWritten, InboxEntry, MainlineWriter,
    MyProposal, Project, Pulled, SendState, Verdict, ai_draft_of, ai_writer, main_writer,
    validate_message, validate_person,
};
pub use song_doc::{Conflict, Orphan, SongDoc, kind_key, validate_device, validate_writer};
pub use store::{DirStore, MemStore, ProjectStore, SongStore};
pub use syntax::{
    Directive, TimelineKind, end_kind, is_mix_channel, is_timeline_id, parse_directive,
    section_header_label, start_kind, timeline_line,
};
pub use web_folder::{LinkAnswer, LinkDevice, LinkFile, LinkSong, WebStore};

/// Errors of the sync layer.
#[derive(Debug)]
pub enum Error {
    /// Writer ids must be 1–64 of `A-Z a-z 0-9 _ -`.
    InvalidWriter(String),
    /// `resolve` was given a candidate index the block does not have.
    NoSuchCandidate(String, usize),
    /// `choose` was given a text that is not one of the block's 案A/案B in my view.
    NotACandidate(String),
    /// Person names are 1–100 characters without control characters.
    InvalidPerson(String),
    /// A verdict's message is one line of at most 100 characters.
    InvalidMessage(String),
    /// Song ids name folders: 1–59 of `A-Z a-z 0-9 _ -`.
    InvalidSong(String),
    /// A blob's name is its SHA-256 in lowercase hex + `.wav`, `.flac`,
    /// `.mid` or `.state` (#242).
    InvalidBlob(String),
    /// The store has no `project.json`.
    NoProject,
    /// `project.json` cannot be read as a project of this version.
    InvalidProject(String),
    /// This device's mainline writer is not on the mainline.
    NotMainline,
    /// The founder can never be taken off the mainline.
    FounderStays,
    /// My own changes were made on a newer mainline than the base asked for.
    BaseTooOld,
    /// An AI draft was made from a mainline that has changed since (#218).
    StaleRevision,
    /// An AI draft that changes nothing (#218).
    NothingChanged,
    Automerge(automerge::AutomergeError),
    Io(std::io::Error),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidWriter(w) => write!(f, "invalid writer id {w:?}"),
            Self::InvalidMessage(m) => write!(f, "invalid message {m:?}"),
            Self::NoSuchCandidate(id, i) => write!(f, "block {id:?} has no candidate {i}"),
            Self::NotACandidate(id) => write!(f, "block {id:?} has no such candidate text"),
            Self::InvalidPerson(p) => write!(f, "invalid person name {p:?}"),
            Self::InvalidSong(s) => write!(f, "invalid song id {s:?}"),
            Self::InvalidBlob(b) => write!(f, "invalid blob name {b:?}"),
            Self::NoProject => write!(f, "no project.json"),
            Self::InvalidProject(why) => write!(f, "invalid project.json: {why}"),
            Self::NotMainline => write!(f, "this device is not on the mainline"),
            Self::FounderStays => write!(f, "the founder cannot be taken off the mainline"),
            Self::BaseTooOld => write!(f, "own changes are newer than that mainline version"),
            Self::StaleRevision => write!(f, "the mainline has changed since it was read"),
            Self::NothingChanged => write!(f, "the draft changes nothing"),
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
