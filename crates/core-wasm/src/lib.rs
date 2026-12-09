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

use band_sheets_core::report::{self, Status, ViewConflict};
use band_sheets_core::{Decision, DocKind, MemStore, Project, SongDoc, kind_key, split};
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

/// A JS time (`Date.now()`) as whole milliseconds (0 if not a time).
fn millis(at: f64) -> u64 {
    if at.is_finite() && at > 0.0 {
        at as u64
    } else {
        0
    }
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

#[wasm_bindgen]
impl SyncProject {
    /// Founds a project: `device` for `person`. Upload
    /// [`Self::take_created_project`] as `project.json`.
    pub fn create(device: &str, person: &str, project_id: &str) -> Result<SyncProject, JsError> {
        Project::create(MemStore::new(), device, person, project_id)
            .map(|inner| SyncProject { inner })
            .map_err(js_error)
    }

    /// Founds a parent project (setlist, album, medley: #178), its text a
    /// `.bandset`. Opening one needs nothing more: its `project.json` says
    /// what it is.
    #[wasm_bindgen(js_name = createParent)]
    pub fn create_parent(
        device: &str,
        person: &str,
        project_id: &str,
    ) -> Result<SyncProject, JsError> {
        Project::create_kind(MemStore::new(), device, person, project_id, DocKind::Parent)
            .map(|inner| SyncProject { inner })
            .map_err(js_error)
    }

    /// `"song"` or `"parent"`, as its `project.json` says.
    pub fn kind(&self) -> String {
        match self.inner.kind() {
            DocKind::Song => "song".into(),
            DocKind::Parent => "parent".into(),
        }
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
        Ok(serde_json::to_string(&pulled).expect("pulled serializes"))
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

    /// 「本線に提案」: marks blocks of my layer as sent (#171). `at` is
    /// milliseconds since the Unix epoch. Returns how many blocks.
    pub fn send(&mut self, ids: Vec<String>, at: f64) -> Result<usize, JsError> {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        self.inner.send(&ids, millis(at)).map_err(js_error)
    }

    /// Makes the song a rough sketch (#175); `at` in milliseconds.
    #[wasm_bindgen(js_name = markSketch)]
    pub fn mark_sketch(&mut self, at: f64) -> Result<(), JsError> {
        self.inner.mark_sketch(millis(at)).map_err(js_error)
    }

    /// 「曲にする」: an ordinary song again. Returns whether it was a sketch.
    #[wasm_bindgen(js_name = promoteSketch)]
    pub fn promote_sketch(&mut self) -> Result<bool, JsError> {
        self.inner.promote_sketch().map_err(js_error)
    }

    /// Takes the sent mark off blocks of my layer.
    pub fn unsend(&mut self, ids: Vec<String>) -> Result<(), JsError> {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        self.inner.unsend(&ids).map_err(js_error)
    }

    /// `[{ writer, blocks: [{ id, kind, place, part?, label?, mainline,
    /// proposed }] }]`: blocks sent and not decided yet.
    #[wasm_bindgen(js_name = inboxJson)]
    pub fn inbox_json(&mut self) -> Result<String, JsError> {
        let inbox = report::inbox(&mut self.inner).map_err(js_error)?;
        Ok(serde_json::to_string(&inbox).expect("inbox serializes"))
    }

    /// Adopts (`adopt` true) or declines blocks of `writer`'s proposal with
    /// an optional one-line message (only on the mainline). Returns how
    /// many blocks.
    pub fn decide(
        &mut self,
        writer: &str,
        ids: Vec<String>,
        adopt: bool,
        message: &str,
        at: f64,
    ) -> Result<usize, JsError> {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        let decision = if adopt {
            Decision::Adopted
        } else {
            Decision::Declined
        };
        self.inner
            .decide(writer, &ids, decision, message, millis(at))
            .map_err(js_error)
    }

    /// 「本線に戻す」: my layer takes the mainline's value for `ids`.
    pub fn revert(&mut self, ids: Vec<String>) -> Result<usize, JsError> {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        self.inner.revert(&ids).map_err(js_error)
    }

    /// `[{ id, kind, place, part?, label?, mainline, proposed, state,
    /// verdict? }]`: my layer's changes.
    #[wasm_bindgen(js_name = myProposalsJson)]
    pub fn my_proposals_json(&mut self) -> Result<String, JsError> {
        let mine = report::my_proposals(&mut self.inner).map_err(js_error)?;
        Ok(serde_json::to_string(&mine).expect("proposals serialize"))
    }

    /// `[{ id, decision, message, by, at }]`: verdicts on what I sent.
    #[wasm_bindgen(js_name = myResultsJson)]
    pub fn my_results_json(&mut self) -> String {
        serde_json::to_string(&report::my_results(&mut self.inner)).expect("results serialize")
    }

    /// Settles block `id`'s 案A/案B to `text`, one of its candidates
    /// ([`Project::choose`]).
    pub fn choose(&mut self, id: &str, text: &str) -> Result<(), JsError> {
        self.inner.choose(id, text).map_err(js_error)
    }

    pub fn register(&mut self, writer: &str, person: &str) -> Result<(), JsError> {
        self.inner.register(writer, person).map_err(js_error)
    }

    /// Takes `writer` off the mainline (#162: a desktop no longer linked).
    pub fn unregister(&mut self, writer: &str) -> Result<(), JsError> {
        self.inner.unregister(writer).map_err(js_error)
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
        serde_json::to_string(&ViewConflict::all(self.inner.view())).expect("conflicts serialize")
    }

    #[wasm_bindgen(js_name = mainlineText)]
    pub fn mainline_text(&self) -> String {
        self.inner.mainline().text()
    }

    /// `{ device, isMainline, hasNewerMainline, needsSave, layers,
    /// mainlineWriters: [{ writer, person, founder }] }`
    #[wasm_bindgen(js_name = statusJson)]
    pub fn status_json(&mut self) -> String {
        let status = Status::of(&mut self.inner);
        serde_json::to_string(&status).expect("status serializes")
    }
}
