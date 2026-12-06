//! How a project's history grows with editing, and what that costs
//! (issue #153).
//!
//! `cargo run --release -p band-sheets-core --example growth [keystrokes] [save|keystroke]`
//!
//! Two devices of one owner on one folder, as the web app drives them: a
//! save every 10 keystrokes (the 3 s cadence), and the other device pulls
//! and saves every 50 keystrokes. `save` (the default, #153) imports the
//! editor's text once per save; `keystroke` imports every keystroke (the
//! web app before #153). On the mainline each import is followed by
//! `adopt_own`. Prints the device file's size, its change count and how
//! long an import, an adoption, a save and a pull take.

use std::fs;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use band_sheets_core::{DirStore, Project, ProjectStore};

const SONG: &str = include_str!("../tests/fixtures/saints.bandsheet");

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

/// One import of the editor's text (and adoption): (import ms, adopt ms).
fn import(a: &mut Project<DirStore>, from: &str, to: &str) -> (f64, f64) {
    let t = Instant::now();
    a.edit(|s| s.import_edit(from, to)).unwrap();
    let edit = ms(t);
    let t = Instant::now();
    a.adopt_own().unwrap();
    (edit, ms(t))
}

fn main() {
    let mut args = std::env::args().skip(1);
    let keystrokes: usize = args.next().and_then(|a| a.parse().ok()).unwrap_or(1000);
    let per_keystroke = args.next().as_deref() == Some("keystroke");
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("band-sheets-growth-{nanos}"));
    fs::create_dir_all(&dir).unwrap();

    let mut a = Project::create(DirStore::new(&dir), "pca", "me", "song").unwrap();
    a.edit(|s| s.import_text(SONG)).unwrap();
    a.adopt_own().unwrap();
    a.save().unwrap();
    let mut b = Project::open(DirStore::new(&dir), "tabb").unwrap();
    b.save().unwrap();
    a.pull().unwrap();
    a.register("tabb.main", "me").unwrap();
    a.save().unwrap();
    b.pull().unwrap();

    let mode = if per_keystroke { "keystroke" } else { "save" };
    println!(
        "song text: {} bytes, keystrokes: {keystrokes}, import per {mode}",
        SONG.len()
    );
    println!("keys\tfile A\tchanges\timport ms\tadopt ms\tsave A ms\tpull B ms");
    let mut text = a.view().text();
    let mut imported = text.clone();
    let ((mut edit_ms, mut adopt_ms), mut save_ms) = ((0.0, 0.0), 0.0);
    for k in 1..=keystrokes {
        // Type 'x' at the end of a line, moving to the next line every 20.
        let lines = text.matches('\n').count();
        let pos = text
            .match_indices('\n')
            .nth((k / 20) % lines)
            .map(|(i, _)| i)
            .unwrap();
        text = format!("{}x{}", &text[..pos], &text[pos..]);
        if per_keystroke {
            (edit_ms, adopt_ms) = import(&mut a, &imported, &text);
            imported = text.clone();
        }
        if k % 10 == 0 {
            if !per_keystroke {
                (edit_ms, adopt_ms) = import(&mut a, &imported, &text);
                imported = text.clone();
            }
            let t = Instant::now();
            a.save().unwrap();
            save_ms = ms(t);
        }
        if k % 50 == 0 {
            let t = Instant::now();
            b.pull().unwrap();
            let pull_ms = ms(t);
            b.save().unwrap();
            a.pull().unwrap();
            if k % (keystrokes / 10).max(50) == 0 {
                let bytes = a.store().read("pca").unwrap().unwrap();
                let changes = automerge::AutoCommit::load(&bytes)
                    .unwrap()
                    .get_changes(&[])
                    .len();
                println!(
                    "{k}\t{}\t{changes}\t{edit_ms:.1}\t{adopt_ms:.1}\t{save_ms:.1}\t{pull_ms:.1}",
                    bytes.len()
                );
            }
        }
    }
    let _ = fs::remove_dir_all(&dir);
}
