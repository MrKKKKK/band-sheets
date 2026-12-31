//! Files dragged over the main window (D12, docs/import-design.md §3). They
//! reach the app here, with their paths; the page asks what is over it with
//! a long poll ([`Drops::next`]) and gets names and places only, and once
//! they are let go a batch of [`crate::import::Imports`].
//!
//! Alt (to the beat instead of the bar) is asked from the system: the page
//! gets no keys while another program drags.

use std::path::PathBuf;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{DragDropEvent, Manager, State as Managed};

use crate::import::{Batch, Imports};

const POLL: Duration = Duration::from_secs(20);
/// How often Alt is looked at while files are over the window.
const ALT_EVERY: Duration = Duration::from_millis(40);
/// A page that asked this recently still listens (it asks again at once).
const LISTENS_FOR: Duration = Duration::from_secs(1);

/// Where the pointer is, in physical pixels of the page.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct Place {
    pub x: f64,
    pub y: f64,
    pub alt: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Drag {
    pub files: Vec<String>,
    /// The new tracks they need: a MIDI file one for each of its own, once
    /// it was looked into (null = not yet).
    pub tracks: Option<usize>,
    /// One of them is a folder.
    pub folder: bool,
    #[serde(flatten)]
    pub place: Place,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Dropped {
    pub batch: Batch,
    pub folder: bool,
    #[serde(flatten)]
    pub place: Place,
}

/// What [`Drops::next`] answers.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct News {
    /// To ask on from.
    pub seq: u64,
    pub drag: Option<Drag>,
    /// Let go since `after`.
    pub dropped: Option<Dropped>,
}

#[derive(Default)]
struct Inner {
    seq: u64,
    drag: Option<Drag>,
    dropped: Option<(u64, Dropped)>,
    waiting: usize,
    asked: Option<Instant>,
    /// Counts the drags that came over the window.
    drags: u64,
}

#[derive(Default)]
pub struct Drops {
    inner: Mutex<Inner>,
    news: Condvar,
}

impl Drops {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn change(&self, change: impl FnOnce(&mut Inner)) {
        let mut inner = self.lock();
        inner.seq += 1;
        change(&mut inner);
        self.news.notify_all();
    }

    /// Answers the drag's number, for [`Self::counted`].
    fn enter(&self, files: Vec<String>, folder: bool, place: Place) -> u64 {
        let mut drag = 0;
        self.change(|i| {
            i.drags += 1;
            drag = i.drags;
            i.drag = Some(Drag {
                files,
                tracks: None,
                folder,
                place,
            });
        });
        drag
    }

    fn counted(&self, drag: u64, tracks: usize) {
        let inner = self.lock();
        if inner.drags != drag || inner.drag.is_none() {
            return;
        }
        drop(inner);
        self.change(|i| {
            if let Some(over) = i.drag.as_mut().filter(|_| i.drags == drag) {
                over.tracks = Some(tracks);
            }
        });
    }

    fn over(&self, place: Place) {
        // Nothing of ours is dragged (text).
        if self.lock().drag.is_none() {
            return;
        }
        self.change(|i| {
            if let Some(drag) = &mut i.drag {
                drag.place = place;
            }
        });
    }

    fn leave(&self) {
        self.change(|i| i.drag = None);
    }

    /// Lets go of the files; `offer` makes their batch, only when a page
    /// that takes them listens.
    fn let_go(&self, folder: bool, place: Place, offer: impl FnOnce() -> Batch) {
        let listens = {
            let i = self.lock();
            i.waiting > 0 || i.asked.is_some_and(|at| at.elapsed() < LISTENS_FOR)
        };
        let batch = listens.then(offer);
        self.change(|i| {
            i.drag = None;
            i.dropped = batch.map(|batch| {
                let dropped = Dropped {
                    batch,
                    folder,
                    place,
                };
                (i.seq, dropped)
            });
        });
    }

    /// What changed after `after` (none = what is over the window now, at
    /// once); waits up to [`POLL`], `alt` = whether Alt is down.
    fn next(&self, after: Option<u64>, poll: Duration, alt: impl Fn() -> bool) -> News {
        let until = Instant::now() + poll;
        let mut inner = self.lock();
        inner.waiting += 1;
        while after == Some(inner.seq) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let wait = if inner.drag.is_some() {
                left.min(ALT_EVERY)
            } else {
                left
            };
            inner = self
                .news
                .wait_timeout(inner, wait)
                .unwrap_or_else(|e| e.into_inner())
                .0;
            if let Some(drag) = &mut inner.drag {
                let now = alt();
                if drag.place.alt != now {
                    drag.place.alt = now;
                    inner.seq += 1;
                }
            }
        }
        inner.waiting -= 1;
        inner.asked = Some(Instant::now());
        News {
            seq: inner.seq,
            drag: inner.drag.clone(),
            dropped: inner
                .dropped
                .as_ref()
                .filter(|(at, _)| after.is_some_and(|after| *at > after))
                .map(|(_, d)| d.clone()),
        }
    }
}

#[cfg(windows)]
fn alt_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_MENU};
    unsafe { GetAsyncKeyState(i32::from(VK_MENU)) < 0 }
}

#[cfg(not(windows))]
fn alt_down() -> bool {
    false
}

fn name(path: &std::path::Path) -> String {
    path.file_name()
        .map_or_else(|| path.to_string_lossy(), |n| n.to_string_lossy())
        .into_owned()
}

fn has_folder(paths: &[PathBuf]) -> bool {
    paths.iter().any(|p| p.is_dir())
}

/// The main window's drag and drop.
pub fn window_event(app: &tauri::AppHandle, event: &DragDropEvent) {
    let drops = app.state::<Drops>();
    let at = |p: &tauri::PhysicalPosition<f64>| Place {
        x: p.x,
        y: p.y,
        alt: alt_down(),
    };
    match event {
        // Something dragged that is no file (text): not ours.
        DragDropEvent::Enter { paths, position } if !paths.is_empty() => {
            let drag = drops.enter(
                paths.iter().map(|p| name(p)).collect(),
                has_folder(paths),
                at(position),
            );
            // Read apart: a file of a synced folder may have to come first.
            let (app, paths) = (app.clone(), paths.clone());
            std::thread::spawn(move || {
                let tracks = paths.iter().map(|p| crate::import::tracks_of(p)).sum();
                app.state::<Drops>().counted(drag, tracks);
            });
        }
        DragDropEvent::Over { position } => drops.over(at(position)),
        DragDropEvent::Drop { paths, position } if !paths.is_empty() => {
            let imports = app.state::<std::sync::Arc<Imports>>();
            drops.let_go(has_folder(paths), at(position), || {
                imports.offer(paths.clone())
            });
        }
        _ => drops.leave(),
    }
}

/// The files over the window, and the ones let go (a long poll).
#[tauri::command(async)]
pub fn import_drops(drops: Managed<'_, Drops>, after: Option<u64>) -> News {
    drops.next(after, POLL, alt_down)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(x: f64) -> Place {
        Place {
            x,
            y: 1.0,
            alt: false,
        }
    }

    fn batch(batch: u32) -> Batch {
        Batch {
            batch,
            files: Vec::new(),
        }
    }

    const SOON: Duration = Duration::from_millis(5);

    #[test]
    fn a_drag_is_told_as_it_moves_and_a_drop_once() {
        let drops = Drops::default();
        // Nobody listens: the files are not even offered.
        drops.enter(vec!["a.wav".into()], false, at(1.0));
        drops.let_go(false, at(1.0), || unreachable!());

        let now = drops.next(None, SOON, || false);
        assert_eq!((now.drag, now.dropped), (None, None));
        drops.enter(vec!["a.wav".into()], false, at(2.0));
        drops.over(at(3.0));
        // Looked into meanwhile; the first drag is long gone.
        drops.counted(1, 9);
        drops.counted(2, 5);
        let moved = drops.next(Some(now.seq), SOON, || false);
        let drag = moved.drag.expect("over the window");
        assert_eq!((drag.files.len(), drag.place.x), (1, 3.0));
        assert_eq!(drag.tracks, Some(5));
        // Alt pressed without a move.
        let alt = drops.next(Some(moved.seq), Duration::from_secs(5), || true);
        assert!(alt.drag.expect("still over").place.alt);

        drops.let_go(true, at(4.0), || batch(7));
        let let_go = drops.next(Some(alt.seq), SOON, || false);
        assert_eq!(let_go.drag, None);
        let dropped = let_go.dropped.expect("let go");
        assert_eq!((dropped.batch.batch, dropped.folder), (7, true));
        let after = drops.next(Some(let_go.seq), SOON, || false);
        assert_eq!((after.seq, after.dropped), (let_go.seq, None));
        // A page that begins to listen does not get the last page's.
        assert_eq!(drops.next(None, SOON, || false).dropped, None);
    }

    #[test]
    fn a_waiting_page_hears_at_once() {
        let drops = std::sync::Arc::new(Drops::default());
        let first = drops.next(None, SOON, || false).seq;
        let other = drops.clone();
        let page = std::thread::spawn(move || {
            let news = other.next(Some(first), Duration::from_secs(10), || false);
            (news, Instant::now())
        });
        std::thread::sleep(Duration::from_millis(30));
        let at_drop = Instant::now();
        drops.let_go(false, at(1.0), || batch(1));
        let (news, heard) = page.join().unwrap();
        assert!(news.dropped.is_some());
        assert!(heard.duration_since(at_drop) < Duration::from_secs(2));
    }
}
