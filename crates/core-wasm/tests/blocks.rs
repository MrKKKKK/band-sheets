//! `splitBlocks` output for every shared fixture, as `<name>.blocks.json`
//! next to it (issue #132). The web app's CSP e2e (e2e/csp/csp.spec.ts)
//! runs the SAME function compiled to WebAssembly inside the core Worker
//! and compares with these files, so the browser build is checked against
//! the native one (which tests/fixtures.rs of crates/core checks against
//! the TS reader).
//!
//! `UPDATE_BLOCKS=1 cargo test -p band-sheets-core-wasm` rewrites them.

use std::fs;
use std::path::Path;

use band_sheets_core_wasm::split_blocks;

#[test]
fn blocks_json_matches_every_fixture() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../core/tests/fixtures");
    let update = std::env::var_os("UPDATE_BLOCKS").is_some();
    let mut count = 0;
    for entry in fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "bandsheet") {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&split_blocks(&text)).unwrap();
        let pretty = serde_json::to_string_pretty(&value).unwrap() + "\n";
        let file = path.with_extension("blocks.json");
        if update {
            fs::write(&file, &pretty).unwrap();
        } else {
            let expected = fs::read_to_string(&file)
                .unwrap_or_else(|e| panic!("{file:?}: {e}; run with UPDATE_BLOCKS=1 to write it"));
            assert_eq!(pretty, expected, "{file:?} is stale (UPDATE_BLOCKS=1)");
        }
        count += 1;
    }
    assert!(count >= 6, "found only {count} fixtures");
}
