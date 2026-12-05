//! band-sheets core: the `.bandsheet` file format and (later) the project
//! model and sync layer shared by the desktop app and, as WASM, the web app.
//!
//! Step 1 (issue #127): [`split`] cuts a `.bandsheet` text into [`Block`]s,
//! the unit the sync layer will version, and [`join`] puts them back
//! byte for byte.

mod blocks;
mod syntax;

pub use blocks::{Block, BlockKind, MetaField, join, split};
pub use syntax::{Directive, end_kind, parse_directive, section_header_label, start_kind};
