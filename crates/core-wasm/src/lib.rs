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

use band_sheets_core::{SongDoc, kind_key, split};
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
