//! Audio files an AI wants in a song (D12, docs/import-design.md §4): the
//! core's `import_audio` tool asks here, the page shows the person whose
//! files they are, and only what the person allows is read.
//!
//! - One request at a time ([`Asks::ask`]). Until it is allowed nothing on
//!   the disk is touched, not even to see whether the files are there.
//! - The page hears of it with a long poll ([`Asks::next`]) and does the
//!   work, as it does for dropped files: it reads the batch
//!   (`import_status`), stores it, writes the lines and gives the text back
//!   for a draft. A page that is gone ends the request.
//! - The AI waits up to [`WAIT`] at a time ([`Asks::wait`]): clients give a
//!   tool up after a minute or so, and a person may take longer.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use band_sheets_core::mcp::{
    DraftRequest, ImportAnswer, ImportRequest, ImportState, LeftOutFile, SongRead,
};
use serde::Serialize;
use tauri::{AppHandle, Manager, State as Managed, UserAttentionType};

use crate::import::{Batch, Imports, Stored};
use crate::mcp::{Mcp, now_ms};
use crate::sync::Sync;

const POLL: Duration = Duration::from_secs(20);
/// How long one call of the AI waits.
pub const WAIT: Duration = Duration::from_secs(45);
/// How long the question stands.
const ANSWER_IN: Duration = Duration::from_secs(10 * 60);
/// A page not heard for so long is gone (it polls all the time).
const PAGE_GONE: Duration = Duration::from_secs(30);
/// Ended requests whose result can still be asked for.
const KEPT: usize = 20;
const MAX_CLIENT: usize = 60;

const NO_ANSWER: &str = "the person did not answer in time";
const NO_PAGE: &str = "the app's window went away";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AskedFile {
    pub name: String,
    /// The folder it is in, whole.
    pub folder: String,
}

/// The request as the page shows it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub id: u32,
    /// What the AI client calls itself.
    pub client: String,
    pub song: String,
    pub song_title: String,
    pub files: Vec<AskedFile>,
    pub section: Option<String>,
    pub occurrence: u32,
    pub bar: u32,
    pub beat: u32,
    pub track: Option<String>,
    /// The draft's title.
    pub title: String,
    /// The person said yes.
    pub allowed: bool,
}

/// What [`Asks::next`] answers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct News {
    pub seq: u64,
    pub ask: Option<Ask>,
    /// How long the question still stands; none once it is answered.
    pub left_ms: Option<u64>,
}

struct Current {
    ask: Ask,
    paths: Vec<String>,
    since: Instant,
    batch: Option<u32>,
}

#[derive(Default)]
struct Inner {
    seq: u64,
    last: u32,
    current: Option<Current>,
    ended: VecDeque<ImportAnswer>,
    /// Pages waiting for news.
    waiting: usize,
    heard: Option<Instant>,
}

pub struct Asks {
    imports: Arc<Imports>,
    inner: Mutex<Inner>,
    news: Condvar,
}

fn file(path: &str) -> AskedFile {
    let cut = path.rfind(['\\', '/']).map_or(0, |at| at + 1);
    let folder = path[..cut].trim_end_matches(['\\', '/']);
    AskedFile {
        name: path[cut..].into(),
        // "C:\" keeps its end.
        folder: if folder.ends_with(':') {
            path[..cut].into()
        } else {
            folder.into()
        },
    }
}

/// A client's name as the person may be shown it: one short plain line.
fn client_name(client: &str) -> String {
    let plain: String = client
        .chars()
        .filter(|c| c.is_alphanumeric() || " -_.()/+".contains(*c))
        .take(MAX_CLIENT)
        .collect();
    let plain = plain.trim();
    if plain.is_empty() {
        "AI".into()
    } else {
        plain.into()
    }
}

impl Asks {
    pub fn new(imports: Arc<Imports>) -> Self {
        Self {
            imports,
            inner: Mutex::default(),
            news: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn end(&self, inner: &mut Inner, state: ImportState) {
        let Some(current) = inner.current.take() else {
            return;
        };
        if let Some(batch) = current.batch {
            self.imports.discard(batch);
        }
        inner.ended.push_back(ImportAnswer {
            request: current.ask.id,
            state,
        });
        if inner.ended.len() > KEPT {
            inner.ended.pop_front();
        }
        inner.seq += 1;
        self.news.notify_all();
    }

    fn hears(inner: &Inner) -> bool {
        inner.waiting > 0 || inner.heard.is_some_and(|at| at.elapsed() < PAGE_GONE)
    }

    /// Ends a request nobody answers any more.
    fn settle(&self, inner: &mut Inner) {
        let Some(current) = &inner.current else {
            return;
        };
        let state = if !Self::hears(inner) {
            ImportState::Failed {
                reason: NO_PAGE.into(),
            }
        } else if !current.ask.allowed && current.since.elapsed() >= ANSWER_IN {
            ImportState::Refused {
                reason: NO_ANSWER.into(),
            }
        } else {
            return;
        };
        self.end(inner, state);
    }

    /// Whether a page is there to ask the person.
    pub fn listens(&self) -> bool {
        Self::hears(&self.lock())
    }

    /// Puts the question; its number.
    pub fn ask(
        &self,
        client: &str,
        song_title: &str,
        request: &ImportRequest,
    ) -> Result<u32, String> {
        let mut inner = self.lock();
        self.settle(&mut inner);
        if !Self::hears(&inner) {
            return Err("the app has no window open to ask the person in".into());
        }
        if inner.current.is_some() {
            return Err("another import is not over yet: try again later".into());
        }
        inner.last += 1;
        inner.seq += 1;
        let id = inner.last;
        inner.current = Some(Current {
            ask: Ask {
                id,
                client: client_name(client),
                song: request.song.clone(),
                song_title: song_title.into(),
                files: request.files.iter().map(|p| file(p)).collect(),
                section: request.section.clone(),
                occurrence: request.occurrence,
                bar: request.bar,
                beat: request.beat,
                track: request.track.clone(),
                title: request.title.trim().into(),
                allowed: false,
            },
            paths: request.files.clone(),
            since: Instant::now(),
            batch: None,
        });
        self.news.notify_all();
        Ok(id)
    }

    /// How request `id` stands, once it is over or `wait` has passed.
    pub fn wait(&self, id: u32, wait: Duration) -> Result<ImportAnswer, String> {
        let until = Instant::now() + wait;
        let mut inner = self.lock();
        loop {
            self.settle(&mut inner);
            if let Some(answer) = inner.ended.iter().find(|a| a.request == id) {
                return Ok(answer.clone());
            }
            let allowed = match &inner.current {
                Some(c) if c.ask.id == id => c.ask.allowed,
                _ => return Err(format!("no import request {id}")),
            };
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let state = if allowed {
                    ImportState::Reading
                } else {
                    ImportState::Asked
                };
                return Ok(ImportAnswer { request: id, state });
            }
            // Woken now and then to see whether the page is still there.
            inner = self
                .news
                .wait_timeout(inner, left.min(Duration::from_secs(1)))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }

    /// The request there is, once it is another than at `after` (none = at
    /// once) or `poll` has passed.
    pub fn next(&self, after: Option<u64>, poll: Duration) -> News {
        let until = Instant::now() + poll;
        let mut inner = self.lock();
        inner.waiting += 1;
        loop {
            self.settle(&mut inner);
            let left = until.saturating_duration_since(Instant::now());
            if after != Some(inner.seq) || left.is_zero() {
                break;
            }
            inner = self
                .news
                .wait_timeout(inner, left.min(Duration::from_secs(1)))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        inner.waiting -= 1;
        inner.heard = Some(Instant::now());
        News {
            seq: inner.seq,
            ask: inner.current.as_ref().map(|c| c.ask.clone()),
            left_ms: inner
                .current
                .as_ref()
                .filter(|c| !c.ask.allowed)
                .map(|c| ANSWER_IN.saturating_sub(c.since.elapsed()).as_millis() as u64),
        }
    }

    /// The current request when it is `id` and as far as `allowed` says.
    fn current(inner: &mut Inner, id: u32, allowed: bool) -> Result<&mut Current, String> {
        inner
            .current
            .as_mut()
            .filter(|c| c.ask.id == id && c.ask.allowed == allowed)
            .ok_or_else(|| "this request is over".to_string())
    }

    /// The person allows it: its files become a batch, and are read.
    pub fn allow(&self, id: u32) -> Result<Batch, String> {
        let paths = {
            let mut inner = self.lock();
            self.settle(&mut inner);
            let current = Self::current(&mut inner, id, false)?;
            current.ask.allowed = true;
            let paths = current.paths.iter().map(Into::into).collect();
            inner.seq += 1;
            self.news.notify_all();
            paths
        };
        // Without the lock: a sleeping disk takes seconds to answer.
        let batch = self.imports.offer_audio(paths).batch;
        match Self::current(&mut self.lock(), id, true) {
            Ok(current) => current.batch = Some(batch),
            Err(e) => {
                self.imports.discard(batch);
                return Err(e);
            }
        }
        // When it cannot begin the page ends the request, which is noted.
        self.imports.start(batch)
    }

    /// Puts files that were read into `blobs/`: all of them, or none.
    pub fn store(
        &self,
        id: u32,
        files: &[usize],
        put: impl Fn(&Path) -> Result<String, String>,
    ) -> Result<Stored, String> {
        let batch = Self::current(&mut self.lock(), id, true)?.batch;
        // The clips' memory is not asked for: the engine may hold another
        // song, and a draft is not loaded before it is adopted.
        self.imports.store(
            batch.ok_or("nothing is read yet")?,
            files,
            None,
            put,
            |_| Err("a MIDI file".into()),
        )
    }

    /// Writes the draft with `write` (client, song, title); it ends the
    /// request only when that works, so the page can try again on a text
    /// that changed meanwhile.
    pub fn draft(
        &self,
        id: u32,
        imported: Vec<String>,
        left_out: Vec<LeftOutFile>,
        write: impl FnOnce(&Ask) -> Result<String, String>,
    ) -> Result<Ask, String> {
        // Held while writing: the request cannot end in between.
        let mut inner = self.lock();
        let ask = Self::current(&mut inner, id, true)?.ask.clone();
        let writer = write(&ask)?;
        let state = ImportState::Done {
            writer,
            imported,
            left_out,
        };
        self.end(&mut inner, state);
        Ok(ask)
    }

    /// The person says no (`refused`; also while the files are read), or it
    /// cannot be done.
    fn give_up(&self, id: u32, refused: bool, reason: String) -> Result<Ask, String> {
        let mut inner = self.lock();
        let ask = match &inner.current {
            Some(c) if c.ask.id == id => c.ask.clone(),
            _ => return Err("this request is over".into()),
        };
        let state = if refused {
            ImportState::Refused { reason }
        } else {
            ImportState::Failed { reason }
        };
        self.end(&mut inner, state);
        Ok(ask)
    }
}

/// The song's name in the access log.
pub fn song_name<'a>(title: &'a str, song: &'a str) -> &'a str {
    if title.is_empty() { song } else { title }
}

/// What an AI asks for (a long poll).
#[tauri::command(async)]
pub fn mcp_import_next(asks: Managed<'_, Asks>, after: Option<u64>) -> News {
    asks.next(after, POLL)
}

/// The song's mainline as it is now, to put the files into.
#[tauri::command(async)]
pub fn mcp_import_song(sync: Managed<'_, Sync>, song: String) -> Result<SongRead, String> {
    sync.mcp_read(&song)
}

/// The person allows it; the batch is followed with `import_status`.
#[tauri::command(async)]
pub fn mcp_import_allow(asks: Managed<'_, Asks>, id: u32) -> Result<Batch, String> {
    asks.allow(id)
}

#[tauri::command(async)]
pub fn mcp_import_store(
    asks: Managed<'_, Asks>,
    sync: Managed<'_, Sync>,
    id: u32,
    files: Vec<usize>,
) -> Result<Stored, String> {
    asks.store(id, &files, |work| sync.put_blob_file(work))
}

/// Writes `text` (the song at `revision` with the files' lines) as the
/// AI's draft.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn mcp_import_draft(
    asks: Managed<'_, Asks>,
    sync: Managed<'_, Sync>,
    mcp: Managed<'_, Mcp>,
    id: u32,
    revision: String,
    text: String,
    imported: Vec<String>,
    left_out: Vec<LeftOutFile>,
) -> Result<(), String> {
    let count = imported.len();
    let ask = asks.draft(id, imported, left_out, |ask| {
        let draft = DraftRequest {
            song: ask.song.clone(),
            revision,
            text,
            title: ask.title.clone(),
        };
        let (written, _) = sync.mcp_draft(&ask.client, &draft, now_ms())?;
        Ok(written.writer)
    })?;
    let name = song_name(&ask.song_title, &ask.song);
    let text = format!(
        "「{name}」に音声ファイルを {count} つ読み込み、下書き「{}」を作成",
        ask.title
    );
    mcp.note(&ask.client, text, false);
    Ok(())
}

/// Has the main window's taskbar button flash while the question stands and
/// the person is somewhere else.
#[tauri::command(async)]
pub fn mcp_import_attention(app: AppHandle, on: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let away = !window.is_focused().unwrap_or(false);
    let _ = window.request_user_attention((on && away).then_some(UserAttentionType::Informational));
}

/// The person refuses or stops it (`refused`), or the import cannot be
/// done; `reason` is told to the AI.
#[tauri::command(async)]
pub fn mcp_import_end(
    asks: Managed<'_, Asks>,
    mcp: Managed<'_, Mcp>,
    id: u32,
    refused: bool,
    reason: String,
) -> Result<(), String> {
    let why = reason.clone();
    let ask = asks.give_up(id, refused, reason)?;
    let name = song_name(&ask.song_title, &ask.song);
    let text = if refused && ask.allowed {
        format!("「{name}」への音声ファイルの読み込みは途中でやめられました")
    } else if refused {
        format!("「{name}」への音声ファイルの読み込みは許可されませんでした")
    } else {
        format!("「{name}」に音声ファイルを読み込めませんでした：{why}")
    };
    mcp.note(&ask.client, text, true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import::Step;
    use crate::import::tests::{engine, media};

    const SOON: Duration = Duration::from_millis(5);

    fn request(files: &[&str]) -> ImportRequest {
        ImportRequest {
            song: "s1".into(),
            files: files.iter().map(|f| f.to_string()).collect(),
            section: Some("サビ".into()),
            occurrence: 2,
            bar: 1,
            beat: 1,
            track: None,
            title: "歌".into(),
        }
    }

    fn asks(name: &str) -> (Asks, std::path::PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("band-sheets-ask-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let imports = Arc::new(Imports::new(engine(), Some(dir.clone())));
        (Asks::new(imports), dir)
    }

    #[test]
    fn a_request_is_shown_whole_and_refused() {
        let (asks, _) = asks("refuse");
        let files = request(&[r"C:\Music\ギター.wav", "D:/a.mp3"]);
        // No page to ask in.
        assert!(!asks.listens());
        assert!(asks.ask("ai", "曲A", &files).is_err());

        let first = asks.next(None, SOON);
        assert_eq!(first.ask, None);
        assert!(asks.listens());
        let id = asks.ask("Claude\u{202E}\n Code", "曲A", &files).unwrap();
        let news = asks.next(Some(first.seq), Duration::from_secs(10));
        let ask = news.ask.expect("asked");
        assert_eq!((ask.id, ask.client.as_str()), (id, "Claude Code"));
        let shown: Vec<_> = ask.files.iter().map(|f| (&*f.folder, &*f.name)).collect();
        assert_eq!(shown, [(r"C:\Music", "ギター.wav"), ("D:/", "a.mp3")]);
        assert!(!ask.allowed);
        let left = news.left_ms.expect("still asked");
        assert!(left > 590_000 && left <= 600_000, "{left}");

        // One at a time; the AI hears that the person has not answered.
        assert!(asks.ask("other", "曲A", &files).is_err());
        assert_eq!(asks.wait(id, SOON).unwrap().state, ImportState::Asked);
        assert!(asks.store(id, &[0], |_| unreachable!()).is_err());
        assert!(
            asks.draft(id, vec![], vec![], |_| unreachable!()).is_err(),
            "not allowed"
        );
        asks.give_up(id, true, "no".into()).unwrap();
        let refused = ImportState::Refused {
            reason: "no".into(),
        };
        assert_eq!(asks.wait(id, SOON).unwrap().state, refused);
        assert!(asks.allow(id).is_err());
        assert_eq!(asks.next(Some(news.seq), SOON).ask, None);
        assert!(asks.wait(id + 1, SOON).is_err());
    }

    #[test]
    fn allowed_files_are_read_and_end_in_a_draft() {
        let (asks, dir) = asks("allow");
        asks.next(None, SOON);
        let burst = media("burst.ogg");
        let files = request(&[burst.to_str().unwrap(), r"C:\no\such\file.wav"]);
        let id = asks.ask("", "曲A", &files).unwrap();
        let batch = asks.allow(id).unwrap().batch;
        assert_eq!(asks.next(None, SOON).left_ms, None);
        assert!(asks.allow(id).is_err(), "once");
        assert_eq!(asks.wait(id, SOON).unwrap().state, ImportState::Reading);
        let until = Instant::now() + Duration::from_secs(20);
        let files = loop {
            let files = asks.imports.status(batch).unwrap().files;
            let busy = |s: &Step| matches!(s, Step::Waiting | Step::Reading { .. });
            if !files.iter().any(|f| busy(&f.step)) {
                break files;
            }
            assert!(Instant::now() < until, "{files:?}");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert!(matches!(files[0].step, Step::Read { .. }));
        assert!(matches!(files[1].step, Step::Failed { .. }));
        asks.store(id, &[0], |_| Ok("a.wav".into())).unwrap();

        // The song changed meanwhile: the page tries again.
        let stale = asks.draft(id, vec![], vec![], |_| Err("stale".into()));
        assert_eq!(stale, Err("stale".into()));
        let left_out = vec![LeftOutFile {
            name: "file.wav".into(),
            reason: "cannotOpen".into(),
        }];
        asks.draft(id, vec!["burst.ogg".into()], left_out.clone(), |ask| {
            assert_eq!(ask.client, "AI");
            Ok("d1.ai-1".into())
        })
        .unwrap();
        let done = ImportState::Done {
            writer: "d1.ai-1".into(),
            imported: vec!["burst.ogg".into()],
            left_out,
        };
        assert_eq!(asks.wait(id, SOON).unwrap().state, done);
        assert!(asks.imports.status(batch).is_err(), "forgotten");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_person_can_stop_it_while_it_reads() {
        let (asks, dir) = asks("stop");
        asks.next(None, SOON);
        let burst = media("burst.ogg");
        let id = asks
            .ask("ai", "曲A", &request(&[burst.to_str().unwrap()]))
            .unwrap();
        let batch = asks.allow(id).unwrap().batch;
        assert!(asks.give_up(id, true, "stopped".into()).unwrap().allowed);
        assert!(asks.imports.status(batch).is_err(), "given up");
        assert!(asks.store(id, &[0], |_| unreachable!()).is_err());
        let state = asks.wait(id, SOON).unwrap().state;
        assert!(matches!(state, ImportState::Refused { reason } if reason == "stopped"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_question_nobody_answers_ends() {
        let (asks, _) = asks("late");
        let files = request(&[r"C:\a.wav"]);
        asks.next(None, SOON);
        let id = asks.ask("ai", "曲A", &files).unwrap();
        asks.lock().current.as_mut().unwrap().since = Instant::now() - ANSWER_IN;
        assert!(asks.allow(id).is_err(), "too late");
        let late = asks.wait(id, SOON).unwrap().state;
        assert!(matches!(late, ImportState::Refused { reason } if reason == NO_ANSWER));

        let id = asks.ask("ai", "曲A", &files).unwrap();
        asks.lock().heard = Some(Instant::now() - PAGE_GONE);
        let gone = asks.wait(id, Duration::from_secs(5)).unwrap().state;
        assert!(matches!(gone, ImportState::Failed { reason } if reason == NO_PAGE));
    }
}
