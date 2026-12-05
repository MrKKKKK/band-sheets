//! The Rust core for the web app (issue #132).
//!
//! Built for `wasm32-unknown-unknown` and loaded ONLY inside a dedicated
//! Worker (apps/web/src/core/core.worker.ts): the page's CSP is a `<meta>`
//! (GitHub Pages sends no headers), which a same-origin Worker does not
//! inherit, so WebAssembly compiles there without adding
//! `'wasm-unsafe-eval'` to the page's policy (docs/csp.md). The Worker only
//! computes: no network, no tokens.
//!
//! Structured values cross the boundary as JSON strings.

use band_sheets_core::{BlockKind, Conflict, MemStore, Project, SongDoc, kind_key, split};
use serde::Serialize;
use wasm_bindgen::prelude::*;

/// Version of this crate, to check the glue and the binary match.
#[wasm_bindgen]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[derive(Serialize)]
struct BlockJson<'a> {
    kind: String,
    text: &'a str,
}

/// `split` as JSON: `[{ "kind": <kind key>, "text": <block text> }, …]`.
#[wasm_bindgen(js_name = splitBlocks)]
pub fn split_blocks(text: &str) -> String {
    let blocks = split(text);
    let json: Vec<BlockJson> = blocks
        .iter()
        .map(|b| BlockJson {
            kind: kind_key(&b.kind),
            text: &b.text,
        })
        .collect();
    serde_json::to_string(&json).expect("blocks serialize")
}

fn js_error(e: band_sheets_core::Error) -> JsError {
    JsError::new(&e.to_string())
}

/// One song document ([`SongDoc`]).
#[wasm_bindgen]
pub struct Song {
    inner: SongDoc,
}

#[derive(Serialize)]
struct ConflictJson<'a> {
    id: &'a str,
    candidates: &'a [String],
}

#[wasm_bindgen]
impl Song {
    #[wasm_bindgen(constructor)]
    pub fn new(writer: &str) -> Result<Song, JsError> {
        SongDoc::new(writer)
            .map(|inner| Song { inner })
            .map_err(js_error)
    }

    #[wasm_bindgen(js_name = importText)]
    pub fn import_text(&mut self, text: &str) -> Result<(), JsError> {
        self.inner.import_text(text).map_err(js_error)
    }

    pub fn text(&self) -> String {
        self.inner.text()
    }

    /// `[{ "id", "candidates": [text, …] }, …]`
    #[wasm_bindgen(js_name = conflictsJson)]
    pub fn conflicts_json(&self) -> String {
        let conflicts = self.inner.conflicts();
        let json: Vec<ConflictJson> = conflicts
            .iter()
            .map(|c| ConflictJson {
                id: &c.id,
                candidates: &c.candidates,
            })
            .collect();
        serde_json::to_string(&json).expect("conflicts serialize")
    }
}

/// One song project on this device ([`Project`] over a [`MemStore`], issue
/// #142): the page downloads the device files and puts them in, and uploads
/// what [`SyncProject::save`] and [`SyncProject::take_created_project`] give.
#[wasm_bindgen]
pub struct SyncProject {
    inner: Project<MemStore>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PulledJson<'a> {
    read: usize,
    unreadable: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WriterJson<'a> {
    writer: &'a str,
    person: &'a str,
    founder: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusJson<'a> {
    device: &'a str,
    is_mainline: bool,
    has_newer_mainline: bool,
    needs_save: bool,
    layers: Vec<String>,
    mainline_writers: Vec<WriterJson<'a>>,
}

/// A conflicting block of the view, with where it is in the song (the
/// first candidate's kind) for the editor's notice.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ViewConflictJson<'a> {
    id: &'a str,
    /// `meta` / `chart` / `section` / `part` / `end` / `trivia`.
    place: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    candidates: &'a [String],
}

fn view_conflict(c: &Conflict) -> ViewConflictJson<'_> {
    let kind = c
        .candidates
        .first()
        .and_then(|t| split(t).into_iter().next())
        .map(|b| b.kind)
        .unwrap_or(BlockKind::Trivia);
    let (place, part, label) = match kind {
        BlockKind::Trivia => ("trivia", None, None),
        BlockKind::Meta { .. } => ("meta", None, None),
        BlockKind::Chart { label, .. } => ("chart", None, Some(label)),
        BlockKind::PartPreamble { part } => ("part", Some(part), None),
        BlockKind::PartSection { part, label } => ("section", Some(part), Some(label)),
        BlockKind::PartEnd { part } => ("end", Some(part), None),
    };
    ViewConflictJson {
        id: &c.id,
        place,
        part,
        label,
        candidates: &c.candidates,
    }
}

#[wasm_bindgen]
impl SyncProject {
    /// Founds a project: `device` for `person`. Upload
    /// [`Self::take_created_project`] as `project.json`.
    pub fn create(device: &str, person: &str, project_id: &str) -> Result<SyncProject, JsError> {
        Project::create(MemStore::new(), device, person, project_id)
            .map(|inner| SyncProject { inner })
            .map_err(js_error)
    }

    /// Opens a project from its `project.json` and this device's own file
    /// (if it has one); put the other files with [`Self::put_file`], then
    /// [`Self::pull`].
    pub fn open(
        device: &str,
        project_json: Vec<u8>,
        own_file: Option<Vec<u8>>,
    ) -> Result<SyncProject, JsError> {
        let mut store = MemStore::new();
        store.put_project(project_json);
        if let Some(bytes) = own_file {
            store.put_file(device, bytes);
        }
        Project::open(store, device)
            .map(|inner| SyncProject { inner })
            .map_err(js_error)
    }

    /// `project.json` written by [`Self::create`], once.
    #[wasm_bindgen(js_name = takeCreatedProject)]
    pub fn take_created_project(&mut self) -> Option<Vec<u8>> {
        self.inner.store_mut().take_created_project()
    }

    /// Puts (or replaces) another device's file.
    #[wasm_bindgen(js_name = putFile)]
    pub fn put_file(&mut self, device: &str, bytes: Vec<u8>) {
        self.inner.store_mut().put_file(device, bytes);
    }

    /// `{ "read": n, "unreadable": [device, …] }`
    #[wasm_bindgen(js_name = pullJson)]
    pub fn pull_json(&mut self) -> Result<String, JsError> {
        let pulled = self.inner.pull().map_err(js_error)?;
        Ok(serde_json::to_string(&PulledJson {
            read: pulled.read,
            unreadable: &pulled.unreadable,
        })
        .expect("pulled serializes"))
    }

    /// Puts the editor's whole text into my personal layer.
    #[wasm_bindgen(js_name = importText)]
    pub fn import_text(&mut self, text: &str) -> Result<(), JsError> {
        self.inner.edit(|s| s.import_text(text)).map_err(js_error)
    }

    /// An editor edit from `base` (the text last imported) to `text`, keeping
    /// what other devices changed meanwhile ([`SongDoc::import_edit`]).
    #[wasm_bindgen(js_name = importEdit)]
    pub fn import_edit(&mut self, base: &str, text: &str) -> Result<(), JsError> {
        self.inner
            .edit(|s| s.import_edit(base, text))
            .map_err(js_error)
    }

    /// Adopts my own layer's changes (only on the mainline). Returns how
    /// many blocks.
    #[wasm_bindgen(js_name = adoptOwn)]
    pub fn adopt_own(&mut self) -> Result<usize, JsError> {
        self.inner.adopt_own().map_err(js_error)
    }

    /// Settles block `id`'s 案A/案B to `text`, one of its candidates
    /// ([`Project::choose`]).
    pub fn choose(&mut self, id: &str, text: &str) -> Result<(), JsError> {
        self.inner.choose(id, text).map_err(js_error)
    }

    pub fn register(&mut self, writer: &str, person: &str) -> Result<(), JsError> {
        self.inner.register(writer, person).map_err(js_error)
    }

    /// This device's file to upload, or `undefined` when it lacks nothing.
    pub fn save(&mut self) -> Result<Option<Vec<u8>>, JsError> {
        if !self.inner.save().map_err(js_error)? {
            return Ok(None);
        }
        let device = self.inner.device().to_string();
        Ok(self.inner.store_mut().take_written().remove(&device))
    }

    #[wasm_bindgen(js_name = viewText)]
    pub fn view_text(&self) -> String {
        self.inner.view().text()
    }

    /// My view's 案A/案B blocks: `[{ id, place, part?, label?, candidates }]`.
    #[wasm_bindgen(js_name = conflictsJson)]
    pub fn conflicts_json(&self) -> String {
        let conflicts = self.inner.view().conflicts();
        let json: Vec<ViewConflictJson> = conflicts.iter().map(view_conflict).collect();
        serde_json::to_string(&json).expect("conflicts serialize")
    }

    #[wasm_bindgen(js_name = mainlineText)]
    pub fn mainline_text(&self) -> String {
        self.inner.mainline().text()
    }

    /// `{ device, isMainline, hasNewerMainline, needsSave, layers,
    /// mainlineWriters: [{ writer, person, founder }] }`
    #[wasm_bindgen(js_name = statusJson)]
    pub fn status_json(&mut self) -> String {
        let has_newer_mainline = self.inner.has_newer_mainline();
        let needs_save = self.inner.needs_save();
        let layers = self.inner.layers();
        let writers = self.inner.mainline_writers();
        let status = StatusJson {
            device: self.inner.device(),
            is_mainline: self.inner.is_mainline(),
            has_newer_mainline,
            needs_save,
            layers,
            mainline_writers: writers
                .iter()
                .map(|w| WriterJson {
                    writer: &w.writer,
                    person: &w.person,
                    founder: w.founder,
                })
                .collect(),
        };
        serde_json::to_string(&status).expect("status serializes")
    }
}
