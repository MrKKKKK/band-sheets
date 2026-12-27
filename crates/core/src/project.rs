//! A song project: the mainline and everyone's personal layer (issue #136,
//! docs/ice-decisions.md §6).
//!
//! Every change in any device file goes into one pool; documents are then
//! BUILT from chosen writers' changes, never by merging everybody:
//!
//! | document       | built from                                        |
//! | -------------- | ------------------------------------------------- |
//! | mainline       | the mainline writers' changes only                |
//! | my view        | the mainline at my base + my personal changes     |
//! | proposal of X  | the latest mainline + X's personal changes        |
//!
//! - **Two writers per device.** Edits in band-sheets always go to the
//!   device's personal writer (`<device>`). The mainline is written only by
//!   adopting blocks ([`Project::adopt`]) and by the registry, through the
//!   device's mainline writer (`<device>.main`), and only while that writer
//!   is on the mainline. The owner's 「自動で採用」 is adopting the owner's
//!   own proposal. Another person's changes never enter the mainline's
//!   history: adoption re-writes the block text.
//! - **Who is on the mainline.** `project.json` (written once) names the
//!   founder's mainline writer; the mainline document holds the registry
//!   (writer → person), which only mainline writers can change, since the
//!   mainline is built from their changes alone. A new device of an owner,
//!   or a nominated member, is registered by an existing mainline device.
//!   A writer taken off keeps the changes it made until then (a seq cap).
//!   No signatures (decided 2026-12-05): anyone who can write to the shared
//!   folder could forge a mainline writer's changes.
//! - **Base.** My view follows the latest mainline, or stays on pinned
//!   mainline heads ([`Base`]). A block both the mainline and I changed
//!   shows as 案A/案B in my view; the mainline is untouched. A value of
//!   mine that the mainline already had once (it was adopted) and that the
//!   mainline then changed is settled to the mainline's value by my writer
//!   on rebuild, and is not offered in the inbox again: adoption re-writes
//!   the text, so my original change stays concurrent with every later
//!   mainline change of that block.
//! - **Proposals and verdicts** (#171, docs/proposals-and-parents-design.md).
//!   「本線に提案」 sends only chosen blocks: [`Project::send`] puts a
//!   `sent:<block>` note (the hash of the sent value) in my layer. The inbox
//!   ([`Project::inbox`]) lists a layer's blocks that were sent, have not
//!   changed since, and have no verdict yet. [`Project::decide`] adopts or
//!   declines them on the mainline with a `verdict:<writer>:<block>` note
//!   (and an optional one-line message), which the proposer reads from the
//!   mainline ([`Project::my_proposals`], [`Project::my_results`]). A
//!   declined value stays in the proposer's layer: what to do with it is
//!   theirs to choose.
//! - **Saving** (issue #139). [`Project::save`] rewrites this device's file
//!   with the whole pool when the pool has anything the file lacks (own
//!   edits, or changes read from others, which the file then relays).
//!   [`Project::pull`] loads the other device files whose bytes changed. The
//!   app decides when (docs/ice-decisions.md §7: a few seconds after the
//!   last edit, on leaving the song, and reading on focus and periodically).

use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};

use automerge::{AutoCommit, Change, ChangeHash, LoadOptions};
use serde::{Deserialize, Serialize};

use crate::order::{self, Entry};
use crate::song_doc::{SongDoc, validate_device, validate_writer};
use crate::store::ProjectStore;
use crate::{DocKind, Error};

const PROJECT_FORMAT: &str = "band-sheets-project-1";
/// Actor of the documents that are only read (the pool, proposals).
const READER: &str = "reader";
/// Bound on rebuilding the mainline while its registry keeps changing.
const MAX_REGISTRY_ROUNDS: usize = 16;

/// `project.json`. Unknown fields are ignored (a later minor version may
/// add some); a new major layout changes `format`.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFile {
    format: String,
    project_id: String,
    founder: Founder,
    /// Absent for a song (#178): song projects stay as older apps wrote
    /// them, and an older app reads a parent's as a project it can open.
    #[serde(default, skip_serializing_if = "DocKind::is_song")]
    kind: DocKind,
}

/// The kind a `project.json` names, `None` when it cannot be read.
pub(crate) fn project_kind(bytes: &[u8]) -> Option<DocKind> {
    serde_json::from_slice::<ProjectFile>(bytes)
        .ok()
        .filter(|f| f.format == PROJECT_FORMAT)
        .map(|f| f.kind)
}

#[derive(Serialize, Deserialize, Clone)]
struct Founder {
    person: String,
    writer: String,
}

/// The mainline writer of a device.
pub fn main_writer(device: &str) -> String {
    format!("{device}.main")
}

/// The writer of the `n`-th AI draft made on `device` (#218): every draft
/// is a personal layer of its own, so it reaches the inbox like any
/// proposal and never touches the mainline or the device's own layer.
pub fn ai_writer(device: &str, n: u32) -> String {
    format!("{device}{AI_INFIX}{n}")
}

/// The device and number of an AI draft writer (`<device>.ai-<n>`, n ≥ 1).
pub fn ai_draft_of(writer: &str) -> Option<(&str, u32)> {
    let (device, n) = writer.rsplit_once(AI_INFIX)?;
    validate_device(device).ok()?;
    let parsed: u32 = n.parse().ok()?;
    (parsed > 0 && parsed.to_string() == n).then_some((device, parsed))
}

const AI_INFIX: &str = ".ai-";

/// Person names in the registry: 1–100 characters, no control characters.
pub fn validate_person(person: &str) -> Result<(), Error> {
    let ok = !person.is_empty()
        && person.chars().count() <= 100
        && !person.chars().any(char::is_control);
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidPerson(person.to_string()))
    }
}

/// What my view is built on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Base {
    /// 「最新に追従」
    Latest,
    /// 「このバージョンに固定」: these mainline heads.
    Pinned(Vec<ChangeHash>),
}

/// A writer on the mainline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MainlineWriter {
    pub writer: String,
    pub person: String,
    /// The founder (from `project.json`) can never be taken off.
    pub founder: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Changed,
    Removed,
    /// An order item (#269, docs/block-groups-design.md): the id is
    /// `order:<group>` and the text the group's heads in the proposed
    /// order, one a line (the blocks both have only).
    Reordered,
}

/// One block a personal layer changes against the latest mainline, or the
/// order of one of its groups ([`ChangeKind::Reordered`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockChange {
    pub id: String,
    pub kind: ChangeKind,
    /// The proposed text (`None` for a removal).
    pub text: Option<String>,
}

/// What the mainline decided about a proposed block.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Adopted,
    Declined,
}

/// A verdict on one of my proposed blocks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub id: String,
    pub decision: Decision,
    /// The one-line reason, if one was given.
    pub message: Option<String>,
    /// The person who decided (from the mainline registry).
    pub by: String,
    /// When (milliseconds since the Unix epoch, as the app gave it).
    pub at: u64,
}

/// Whether a block of my layer was sent to the mainline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SendState {
    Unsent,
    Sent,
    /// Sent, then changed: the sent value is no longer what the layer has.
    ChangedSinceSent,
}

/// One block my layer changes against the latest mainline, with whether
/// it was sent and the verdict on the value sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyProposal {
    #[serde(flatten)]
    pub change: BlockChange,
    pub state: SendState,
    /// Only while `state` is `Sent`.
    pub verdict: Option<Verdict>,
}

/// A layer's blocks waiting for a decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxEntry {
    pub writer: String,
    pub changes: Vec<BlockChange>,
}

/// What an AI draft says about itself (#218): the `draft:info` note of its
/// layer. `at` is milliseconds since the Unix epoch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftInfo {
    /// One line from the AI: what the draft is (e.g. 「サビのベース 案1」).
    pub title: String,
    /// The AI client that wrote it (its MCP `clientInfo.name`).
    pub client: String,
    pub at: u64,
}

/// [`Project::write_draft`]'s answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftWritten {
    /// The draft's layer, `<device>.ai-<n>`.
    pub writer: String,
    /// The blocks it changes (each sent to the inbox).
    pub blocks: Vec<BlockChange>,
}

const DRAFT_NOTE: &str = "draft:info";

/// `sent:<block>` (in the proposer's layer).
#[derive(Serialize, Deserialize)]
struct SentNote {
    h: String,
    at: u64,
}

/// `verdict:<writer>:<block>` (in the mainline).
#[derive(Serialize, Deserialize)]
struct VerdictNote {
    r: Decision,
    h: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    m: Option<String>,
    by: String,
    at: u64,
}

const SENT: &str = "sent:";
const VERDICT: &str = "verdict:";
/// The mainline note that makes a song a rough sketch (#175).
const SKETCH: &str = "sketch:";
const SKETCH_NOTE: &str = "sketch:song";

/// `sketch:song` in the mainline: the song is a rough sketch, not on the
/// song list yet (docs/proposals-and-parents-design.md §3).
#[derive(Debug, Serialize, Deserialize)]
struct SketchNote {
    at: u64,
}

fn verdict_prefix(writer: &str) -> String {
    format!("{VERDICT}{writer}:")
}

/// A short, stable hash (FNV-1a, 64 bits) of a proposed value: its kind key
/// and text, or a fixed mark for a removal. Stable across builds and
/// platforms, unlike `DefaultHasher`.
fn value_hash(change: &BlockChange, key: &str) -> String {
    let value = match &change.text {
        Some(text) => format!("{key}\0{text}"),
        None => "\0removed".to_string(),
    };
    fnv_hex(value.as_bytes())
}

/// FNV-1a, 64 bits, as 16 hex digits.
fn fnv_hex(bytes: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

/// Notes under `prefix`, by the rest of their key, parsed (unreadable ones,
/// e.g. from a later format, are skipped).
fn parse_notes<T: for<'de> Deserialize<'de>>(doc: &SongDoc, prefix: &str) -> HashMap<String, T> {
    doc.notes(prefix)
        .into_iter()
        .filter_map(|(k, v)| {
            let rest = k.strip_prefix(prefix)?.to_string();
            serde_json::from_str(&v).ok().map(|t| (rest, t))
        })
        .collect()
}

/// One-line messages on a verdict: 1–100 characters, no control characters
/// (empty or blank means none).
pub fn validate_message(message: &str) -> Result<Option<String>, Error> {
    let message = message.trim();
    if message.is_empty() {
        return Ok(None);
    }
    if message.chars().count() > 100 || message.chars().any(char::is_control) {
        return Err(Error::InvalidMessage(message.to_string()));
    }
    Ok(Some(message.to_string()))
}

/// What [`Project::pull`] read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Pulled {
    /// Device files loaded (new or changed since the last pull).
    pub read: usize,
    /// Device files that could not be loaded (still arriving, or broken):
    /// tried again on the next pull.
    pub unreadable: Vec<String>,
}

/// One device's working copy of a song project.
pub struct Project<S: ProjectStore> {
    store: S,
    device: String,
    main: String,
    project_id: String,
    founder: Founder,
    kind: DocKind,
    /// Every change read or made, the genesis included.
    pool: AutoCommit,
    /// Other devices' files loaded, by a hash of their bytes.
    loaded: HashMap<String, u64>,
    /// Heads of the pool as last written to (or read from) this device's file.
    written: BTreeSet<ChangeHash>,
    base: Base,
    /// Mainline writers → seq cap (`None` = all their changes).
    accepted: BTreeMap<String, Option<u64>>,
    mainline: SongDoc,
    view: SongDoc,
    /// Pool heads the mainline and my view were last built from (#153): a
    /// rebuild applies only the changes after them. Empty: build from all.
    built: Vec<ChangeHash>,
    /// Every `(block id, raw value)` the mainline's changes ever put
    /// (#142), decoded up to the mainline heads `history_heads`.
    history: HashSet<(String, String)>,
    history_heads: Vec<ChangeHash>,
    /// My changes read for [`Self::my_order_changes`] (up to this seq) and
    /// those of them that touched the order, oldest first (#269).
    order_scan: (u64, Vec<ChangeHash>),
}

/// Loads a whole device file into `pool`. Unlike `load_incremental`, a file
/// cut short (still syncing) is an error, not silently partly read.
fn load_file(pool: &mut AutoCommit, bytes: &[u8]) -> Result<(), Error> {
    let mut file = AutoCommit::load_with_options(bytes, LoadOptions::new())?;
    pool.merge(&mut file)?;
    Ok(())
}

/// Adds every `(block id, raw value)` that `changes` put to `out`.
fn add_history(out: &mut HashSet<(String, String)>, changes: &[Change]) {
    use automerge::ScalarValue;
    use automerge::legacy::{Key, OpType};
    for change in changes {
        for op in change.clone().decode().operations {
            if let (Key::Map(key), OpType::Put(ScalarValue::Str(value))) = (&op.key, &op.action)
                && value.contains('\0')
            {
                out.insert((key.to_string(), value.to_string()));
            }
        }
    }
}

/// Whether `accepted` lets `change` into the mainline.
fn on_mainline(accepted: &BTreeMap<String, Option<u64>>, change: &Change) -> bool {
    match accepted.get(&writer_of(change)) {
        Some(None) => true,
        Some(Some(cap)) => change.seq() <= *cap,
        None => false,
    }
}

fn writer_of(change: &Change) -> String {
    String::from_utf8_lossy(change.actor_id().to_bytes()).into_owned()
}

/// Changes of `doc` after the heads `since`, written by `writer`, that
/// `pool` does not have yet (only the new ones are read: #153).
fn new_changes(
    pool: &mut AutoCommit,
    doc: &mut AutoCommit,
    writer: &str,
    since: &[ChangeHash],
) -> Vec<Change> {
    doc.get_changes(since)
        .into_iter()
        .filter(|c| writer_of(c) == writer && pool.get_change_by_hash(&c.hash()).is_none())
        .collect()
}

impl<S: ProjectStore> Project<S> {
    /// Starts a song project in an empty store: `device` founds it for
    /// `person`.
    pub fn create(store: S, device: &str, person: &str, project_id: &str) -> Result<Self, Error> {
        Self::create_kind(store, device, person, project_id, DocKind::Song)
    }

    /// Starts a project of `kind` (a song or a parent project: #178).
    pub fn create_kind(
        mut store: S,
        device: &str,
        person: &str,
        project_id: &str,
        kind: DocKind,
    ) -> Result<Self, Error> {
        validate_device(device)?;
        validate_person(person)?;
        validate_writer(project_id)
            .map_err(|_| Error::InvalidProject(format!("project id {project_id:?}")))?;
        let file = ProjectFile {
            format: PROJECT_FORMAT.into(),
            project_id: project_id.into(),
            founder: Founder {
                person: person.into(),
                writer: main_writer(device),
            },
            kind,
        };
        let bytes = serde_json::to_vec_pretty(&file).expect("project.json serializes");
        store.create_project(&bytes)?;
        Self::open(store, device)
    }

    /// Opens the project in `store` as `device` and reads every device file.
    /// This device's own file must load (it is the only copy of edits not
    /// relayed yet).
    pub fn open(store: S, device: &str) -> Result<Self, Error> {
        validate_device(device)?;
        let bytes = store.read_project()?.ok_or(Error::NoProject)?;
        let file: ProjectFile =
            serde_json::from_slice(&bytes).map_err(|e| Error::InvalidProject(e.to_string()))?;
        if file.format != PROJECT_FORMAT {
            return Err(Error::InvalidProject(format!("format {:?}", file.format)));
        }
        validate_writer(&file.founder.writer)
            .map_err(|_| Error::InvalidProject(format!("founder {:?}", file.founder.writer)))?;
        let main = main_writer(device);
        let mut project = Self {
            store,
            device: device.into(),
            mainline: SongDoc::of_kind(&main, file.kind)?,
            view: SongDoc::of_kind(device, file.kind)?,
            main,
            project_id: file.project_id,
            founder: file.founder,
            kind: file.kind,
            pool: SongDoc::new(READER)?.doc,
            loaded: HashMap::new(),
            written: BTreeSet::new(),
            base: Base::Latest,
            accepted: BTreeMap::new(),
            built: Vec::new(),
            history: HashSet::new(),
            history_heads: Vec::new(),
            order_scan: (0, Vec::new()),
        };
        if let Some(bytes) = project.store.read(device)? {
            load_file(&mut project.pool, &bytes)?;
            project.written = project.pool.get_heads().into_iter().collect();
        }
        project.pull()?;
        Ok(project)
    }

    pub fn device(&self) -> &str {
        &self.device
    }

    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    /// A song or a parent project (`project.json`'s `kind`).
    pub fn kind(&self) -> DocKind {
        self.kind
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    /// To put files in (a [`crate::MemStore`]) before [`Self::pull`].
    pub fn store_mut(&mut self) -> &mut S {
        &mut self.store
    }

    /// The project's truth.
    pub fn mainline(&self) -> &SongDoc {
        &self.mainline
    }

    /// What this device shows and edits: the mainline at [`Self::base`] +
    /// this device's personal changes.
    pub fn view(&self) -> &SongDoc {
        &self.view
    }

    pub fn base(&self) -> &Base {
        &self.base
    }

    /// Whether this device may adopt blocks and change the registry.
    pub fn is_mainline(&self) -> bool {
        self.accepted.get(&self.main) == Some(&None)
    }

    /// The writers on the mainline now (taken-off ones not included).
    pub fn mainline_writers(&self) -> Vec<MainlineWriter> {
        let registry = self.mainline.registry();
        let mut writers = vec![MainlineWriter {
            writer: self.founder.writer.clone(),
            person: self.founder.person.clone(),
            founder: true,
        }];
        for (writer, person) in registry.writers {
            if writer != self.founder.writer && !registry.removed.contains_key(&writer) {
                writers.push(MainlineWriter {
                    writer,
                    person,
                    founder: false,
                });
            }
        }
        writers
    }

    /// Writers with changes that are not mainline writers: the personal
    /// layers (this device's own included, once it has edited), sorted.
    pub fn layers(&mut self) -> Vec<String> {
        let writers: BTreeSet<String> = self
            .pool
            .get_changes(&[])
            .iter()
            .map(writer_of)
            .filter(|w| {
                (validate_device(w).is_ok() || ai_draft_of(w).is_some())
                    && !self.accepted.contains_key(w)
                    && w != READER
            })
            .collect();
        writers.into_iter().collect()
    }

    /// Loads the other devices' files that are new or changed and rebuilds
    /// the documents. A file that does not load is skipped this time.
    pub fn pull(&mut self) -> Result<Pulled, Error> {
        let mut pulled = Pulled::default();
        for device in self.store.devices()? {
            if device == self.device {
                continue;
            }
            let Some(bytes) = self.store.read(&device)? else {
                continue;
            };
            let mut hasher = DefaultHasher::new();
            bytes.hash(&mut hasher);
            let hash = hasher.finish();
            if self.loaded.get(&device) == Some(&hash) {
                continue;
            }
            // A half-synced file fails; the next pull reads it again.
            match load_file(&mut self.pool, &bytes) {
                Ok(_) => {
                    self.loaded.insert(device, hash);
                    pulled.read += 1;
                }
                Err(_) => pulled.unreadable.push(device),
            }
        }
        self.rebuild()?;
        Ok(pulled)
    }

    /// Brings the mainline and my view up to the pool, then settles my
    /// absorbed values (#142).
    fn rebuild(&mut self) -> Result<(), Error> {
        if !self.build_incremental()? {
            let (accepted, mainline, view) = self.build_full()?;
            self.accepted = accepted;
            self.mainline = mainline;
            self.view = view;
            self.history.clear();
            self.history_heads.clear();
        }
        #[cfg(debug_assertions)]
        self.check_build()?;
        if self.base == Base::Latest {
            self.update_history();
            let before = self.view.doc.get_heads();
            let settled =
                self.view.settle_absorbed(&self.mainline, &self.history)? + self.settle_orders()?;
            if settled > 0 {
                let changes =
                    new_changes(&mut self.pool, &mut self.view.doc, &self.device, &before);
                self.pool.apply_changes(changes)?;
            }
        }
        self.built = self.pool.get_heads();
        Ok(())
    }

    /// Applies the pool's changes since the last build to the mainline and
    /// my view (#153). False when only a full build will do: nothing built
    /// yet, a pinned base, or the registry changed (a writer's earlier
    /// changes come in, or a cap takes some out).
    fn build_incremental(&mut self) -> Result<bool, Error> {
        if self.built.is_empty() || self.base != Base::Latest {
            return Ok(false);
        }
        let new = self.pool.get_changes(&self.built);
        let (main, own): (Vec<Change>, Vec<Change>) = new
            .into_iter()
            .filter(|c| on_mainline(&self.accepted, c) || writer_of(c) == self.device)
            .partition(|c| on_mainline(&self.accepted, c));
        if main.is_empty() && own.is_empty() {
            return Ok(true);
        }
        self.mainline.doc.apply_changes(main.clone())?;
        if self.accepted_from(&self.mainline) != self.accepted {
            return Ok(false);
        }
        self.view.doc.apply_changes(main.into_iter().chain(own))?;
        Ok(true)
    }

    /// The writers (and seq caps) a mainline document's registry lets in.
    fn accepted_from(&self, mainline: &SongDoc) -> BTreeMap<String, Option<u64>> {
        let founder = &self.founder.writer;
        let registry = mainline.registry();
        let mut accepted = BTreeMap::from([(founder.clone(), None)]);
        for writer in registry.writers.keys() {
            if writer != founder {
                accepted.insert(writer.clone(), registry.removed.get(writer).copied());
            }
        }
        accepted
    }

    /// Builds the mainline (until its registry stops changing) and my view
    /// from the whole pool.
    #[allow(clippy::type_complexity)]
    fn build_full(&mut self) -> Result<(BTreeMap<String, Option<u64>>, SongDoc, SongDoc), Error> {
        let all = self.pool.get_changes(&[]);
        let mut accepted = BTreeMap::from([(self.founder.writer.clone(), None)]);
        let mut mainline = None;
        for _ in 0..MAX_REGISTRY_ROUNDS {
            let changes: Vec<Change> = all
                .iter()
                .filter(|c| on_mainline(&accepted, c))
                .cloned()
                .collect();
            let doc = SongDoc::from_changes(&self.main, self.kind, changes)?;
            let next = self.accepted_from(&doc);
            mainline = Some(doc);
            if next == accepted {
                break;
            }
            accepted = next;
        }
        let mut mainline = mainline.expect("at least one round");
        let view = Self::build_view(&self.device, &mut mainline, &self.base, &all)?;
        Ok((accepted, mainline, view))
    }

    /// Debug builds: the incremental build must equal a full one.
    #[cfg(debug_assertions)]
    fn check_build(&mut self) -> Result<(), Error> {
        let sorted = |mut h: Vec<ChangeHash>| {
            h.sort();
            h
        };
        let (accepted, mut mainline, mut view) = self.build_full()?;
        assert_eq!(accepted, self.accepted, "incremental build: registry");
        assert_eq!(
            sorted(mainline.doc.get_heads()),
            sorted(self.mainline.doc.get_heads()),
            "incremental build: mainline"
        );
        assert_eq!(
            sorted(view.doc.get_heads()),
            sorted(self.view.doc.get_heads()),
            "incremental build: view"
        );
        Ok(())
    }

    /// Decodes the mainline changes `history` does not cover yet.
    fn update_history(&mut self) {
        let new = self.mainline.doc.get_changes(&self.history_heads);
        add_history(&mut self.history, &new);
        self.history_heads = self.mainline.doc.get_heads();
    }

    /// Settles the groups whose order in my view differs from the
    /// mainline's only because the mainline moved on (#269). For each such
    /// group, take the order my last change to it left (on the blocks the
    /// mainline has now): when the mainline had that order, either on the
    /// heads that change was made on or in a later mainline change (my
    /// order was adopted), the mainline then moved on, and my view takes
    /// its order. An order I made against another mainline order and that
    /// the mainline never took stays: it is mine, to propose. Returns how
    /// many groups.
    fn settle_orders(&mut self) -> Result<usize, Error> {
        let mine = self.view.entries();
        let main_seqs = order::sequences(&self.mainline.entries());
        let differ = order::differences(&mine, &self.mainline.entries());
        if differ.is_empty() {
            return Ok(0);
        }
        let changes = self.my_order_changes();
        let mut work = mine;
        let mut settled = 0;
        for (group, _, _) in differ {
            let Some(theirs) = main_seqs.get(&group) else {
                continue;
            };
            let Some((last, left)) = self.last_change_to(&group, &changes) else {
                continue;
            };
            let (target, _) = order::common(&left, theirs);
            if target.len() < 2 {
                continue;
            }
            let seen = self.mainline_seen_by(last);
            let mut heads: Vec<Vec<ChangeHash>> = vec![seen.clone()];
            heads.extend(
                self.mainline
                    .doc
                    .get_changes(&seen)
                    .into_iter()
                    .filter(touches_order)
                    .map(|c| vec![c.hash()]),
            );
            let had = heads.iter().any(|h| {
                order::sequences(&self.mainline.entries_at(h))
                    .get(&group)
                    .is_some_and(|s| order::holds_in_order(s, &target))
            });
            if had {
                work = order::reseat(&work, &group, theirs);
                settled += 1;
            }
        }
        if settled > 0 {
            write_work(&mut self.view, work, &[], &[])?;
        }
        Ok(settled)
    }

    /// My changes that touched the block order, oldest first (only my
    /// changes not read before are decoded).
    fn my_order_changes(&mut self) -> Vec<ChangeHash> {
        let device = self.device.clone();
        let scanned = self.order_scan.0;
        let mut mine: Vec<Change> = self
            .pool
            .get_changes(&[])
            .into_iter()
            .filter(|c| writer_of(c) == device && c.seq() > scanned)
            .collect();
        mine.sort_by_key(Change::seq);
        if let Some(top) = mine.last().map(Change::seq) {
            self.order_scan.0 = top;
            self.order_scan
                .1
                .extend(mine.iter().filter(|c| touches_order(c)).map(Change::hash));
        }
        self.order_scan.1.clone()
    }

    /// The latest of `changes` (mine, oldest first) that changed `group`'s
    /// order in my view, with the order it left.
    fn last_change_to(
        &mut self,
        group: &str,
        changes: &[ChangeHash],
    ) -> Option<(ChangeHash, Vec<String>)> {
        for h in changes.iter().rev() {
            let Some(change) = self.pool.get_change_by_hash(h) else {
                continue;
            };
            let seq_at = |heads: &[ChangeHash]| {
                order::sequences(&self.view.entries_at(heads))
                    .remove(group)
                    .unwrap_or_default()
            };
            let after = seq_at(&[*h]);
            if after != seq_at(change.deps()) {
                return Some((*h, after));
            }
        }
        None
    }

    /// The mainline heads change `of` (one of mine) was made on: the
    /// mainline changes among its dependencies, through my own changes.
    fn mainline_seen_by(&mut self, of: ChangeHash) -> Vec<ChangeHash> {
        let mut seen = Vec::new();
        let mut stack = vec![of];
        let mut visited = HashSet::new();
        while let Some(h) = stack.pop() {
            if !visited.insert(h) {
                continue;
            }
            let Some(change) = self.pool.get_change_by_hash(&h) else {
                continue;
            };
            if writer_of(&change) == self.device {
                stack.extend(change.deps().iter().copied());
            } else if self.mainline.doc.get_change_by_hash(&h).is_some() {
                seen.push(h);
            }
        }
        seen
    }

    fn build_view(
        device: &str,
        mainline: &mut SongDoc,
        base: &Base,
        all: &[Change],
    ) -> Result<SongDoc, Error> {
        let base_changes = match base {
            Base::Latest => mainline.doc.get_changes(&[]),
            Base::Pinned(heads) => mainline.doc.fork_at(heads)?.get_changes(&[]),
        };
        let mut view = SongDoc::from_changes(device, mainline.kind(), base_changes)?;
        let own: Vec<Change> = all
            .iter()
            .filter(|c| writer_of(c) == device)
            .cloned()
            .collect();
        view.doc.apply_changes(own)?;
        Ok(view)
    }

    /// 「最新に追従」 or 「このバージョンに固定」. Refused (and nothing changes) when
    /// my own changes were made on a newer mainline than `base`.
    pub fn set_base(&mut self, base: Base) -> Result<(), Error> {
        let all = self.pool.get_changes(&[]);
        let mut view = Self::build_view(&self.device, &mut self.mainline, &base, &all)?;
        if !view.doc.get_missing_deps(&[]).is_empty() {
            return Err(Error::BaseTooOld);
        }
        self.base = base;
        self.view = view;
        Ok(())
    }

    /// Whether my view is pinned to a mainline version older than the latest
    /// (the UI's 「新しいバージョンあり」).
    pub fn has_newer_mainline(&mut self) -> bool {
        match &self.base {
            Base::Latest => false,
            Base::Pinned(heads) => {
                let pinned: BTreeSet<&ChangeHash> = heads.iter().collect();
                let latest = self.mainline.doc.get_heads();
                latest.iter().collect::<BTreeSet<_>>() != pinned
            }
        }
    }

    /// The latest mainline heads (what [`Base::Pinned`] takes).
    pub fn mainline_heads(&mut self) -> Vec<ChangeHash> {
        self.mainline.doc.get_heads()
    }

    /// Edits my view (my personal layer). Use [`SongDoc::import_text`],
    /// [`SongDoc::resolve`] and the orphan calls inside `f`.
    pub fn edit<R>(
        &mut self,
        f: impl FnOnce(&mut SongDoc) -> Result<R, Error>,
    ) -> Result<R, Error> {
        let before = self.view.doc.get_heads();
        let result = f(&mut self.view)?;
        let changes = new_changes(&mut self.pool, &mut self.view.doc, &self.device, &before);
        self.pool.apply_changes(changes)?;
        Ok(result)
    }

    /// Changes the mainline through this device's mainline writer.
    fn edit_mainline<R>(
        &mut self,
        f: impl FnOnce(&mut SongDoc) -> Result<R, Error>,
    ) -> Result<R, Error> {
        if !self.is_mainline() {
            return Err(Error::NotMainline);
        }
        let before = self.mainline.doc.get_heads();
        let result = f(&mut self.mainline)?;
        let changes = new_changes(&mut self.pool, &mut self.mainline.doc, &self.main, &before);
        self.pool.apply_changes(changes)?;
        self.rebuild()?;
        Ok(result)
    }

    /// Puts `writer` on the mainline as `person`: a new device of a person
    /// already on it, or a nominated member's device.
    pub fn register(&mut self, writer: &str, person: &str) -> Result<(), Error> {
        validate_writer(writer)?;
        validate_person(person)?;
        self.edit_mainline(|m| m.register(writer, person))
    }

    /// Takes `writer` off the mainline. The changes it made so far stay.
    pub fn unregister(&mut self, writer: &str) -> Result<(), Error> {
        if writer == self.founder.writer {
            return Err(Error::FounderStays);
        }
        let cap = self
            .mainline
            .doc
            .get_changes(&[])
            .iter()
            .filter(|c| writer_of(c) == writer)
            .map(Change::seq)
            .max()
            .unwrap_or(0);
        self.edit_mainline(|m| m.unregister(writer, cap))
    }

    /// The latest mainline with `writer`'s personal changes on top.
    pub fn proposal(&mut self, writer: &str) -> Result<SongDoc, Error> {
        validate_writer(writer)?;
        let mut changes = self.mainline.doc.get_changes(&[]);
        changes.extend(
            self.pool
                .get_changes(&[])
                .into_iter()
                .filter(|c| writer_of(c) == writer),
        );
        SongDoc::from_changes(READER, self.kind, changes)
    }

    /// `writer`'s layer against the latest mainline: the changed blocks
    /// (with their kind keys), the proposal's block order and the layer's
    /// `sent:` notes (block → hash sent).
    #[allow(clippy::type_complexity)]
    fn proposal_diff(
        &mut self,
        writer: &str,
    ) -> Result<
        (
            Vec<(BlockChange, String)>,
            Vec<String>,
            HashMap<String, String>,
        ),
        Error,
    > {
        self.update_history();
        let sent = |doc: &SongDoc| {
            parse_notes::<SentNote>(doc, SENT)
                .into_iter()
                .map(|(id, n)| (id, n.h))
                .collect()
        };
        // My own layer on the latest mainline is my view: no new build (#153).
        if writer == self.device && self.base == Base::Latest {
            let changes = diff(&self.view, &self.mainline, &self.history);
            return Ok((changes, self.view.block_ids(), sent(&self.view)));
        }
        let proposal = self.proposal(writer)?;
        let changes = diff(&proposal, &self.mainline, &self.history);
        Ok((changes, proposal.block_ids(), sent(&proposal)))
    }

    /// The mainline's verdicts on `writer`'s blocks.
    fn verdict_notes(&self, writer: &str) -> HashMap<String, VerdictNote> {
        parse_notes(&self.mainline, &verdict_prefix(writer))
    }

    /// The person this device's mainline writer is registered as.
    fn my_person(&self) -> Option<String> {
        self.mainline_writers()
            .into_iter()
            .find(|w| w.writer == self.main)
            .map(|w| w.person)
    }

    /// 「本線に提案」: marks the blocks `ids` of my layer as sent (a block
    /// sent before is sent again with its value now). Ids my layer does
    /// not change are skipped; returns how many blocks were marked.
    pub fn send(&mut self, ids: &[&str], at: u64) -> Result<usize, Error> {
        let device = self.device.clone();
        let (changes, _, _) = self.proposal_diff(&device)?;
        let put: Vec<(String, String)> = changes
            .iter()
            .filter(|(c, _)| ids.contains(&c.id.as_str()))
            .map(|(c, key)| {
                let note = SentNote {
                    h: value_hash(c, key),
                    at,
                };
                let json = serde_json::to_string(&note).expect("note serializes");
                (format!("{SENT}{}", c.id), json)
            })
            .collect();
        let sent = put.len();
        self.edit(|v| v.write_notes(&put, &[]))?;
        Ok(sent)
    }

    /// Whether the song is a rough sketch (#175): the mainline has the
    /// `sketch` note.
    pub fn is_sketch(&self) -> bool {
        !self.mainline.notes(SKETCH).is_empty()
    }

    /// Makes the song a rough sketch (the founder does it right after
    /// founding). `at` is milliseconds since the Unix epoch.
    pub fn mark_sketch(&mut self, at: u64) -> Result<(), Error> {
        if self.is_sketch() {
            return Ok(());
        }
        let json = serde_json::to_string(&SketchNote { at }).expect("note serializes");
        self.edit_mainline(|m| m.write_notes(&[(SKETCH_NOTE.to_string(), json)], &[]))
    }

    /// 「曲にする」: takes the sketch note off, so the song is an ordinary
    /// one. Returns whether it was a sketch.
    pub fn promote_sketch(&mut self) -> Result<bool, Error> {
        if !self.is_sketch() {
            return Ok(false);
        }
        let keys: Vec<String> = self.mainline.notes(SKETCH).into_keys().collect();
        self.edit_mainline(|m| m.write_notes(&[], &keys))?;
        Ok(true)
    }

    /// Takes the 「本線に提案」 mark off the blocks `ids` of my layer.
    pub fn unsend(&mut self, ids: &[&str]) -> Result<(), Error> {
        let marked = self.view.notes(SENT);
        let delete: Vec<String> = ids
            .iter()
            .map(|id| format!("{SENT}{id}"))
            .filter(|k| marked.contains_key(k))
            .collect();
        self.edit(|v| v.write_notes(&[], &delete))
    }

    /// 「本線に戻す」: my layer takes the mainline's value for the blocks
    /// `ids` it changes (a changed block gets the mainline's text back, an
    /// added one goes, a removed one comes back after the nearest block
    /// before it). The sent marks stay, so a verdict stays in
    /// [`Self::my_results`] as history. Returns how many blocks.
    pub fn revert(&mut self, ids: &[&str]) -> Result<usize, Error> {
        let device = self.device.clone();
        let (changes, _, _) = self.proposal_diff(&device)?;
        let chosen: Vec<BlockChange> = changes
            .into_iter()
            .map(|(c, _)| c)
            .filter(|c| ids.contains(&c.id.as_str()))
            .collect();
        if chosen.is_empty() {
            return Ok(0);
        }
        let main = self.mainline.entries();
        let main_value = |id: &str| main.iter().find(|(m, _, _)| m == id);
        let before = self.view.entries();
        let mut work = before.clone();
        let mut delete = Vec::new();
        // Removals first, then values, then orders, then what comes back.
        for change in &chosen {
            if change.kind == ChangeKind::Added {
                work.retain(|(id, _, _)| *id != change.id);
                delete.push(change.id.clone());
            }
        }
        for change in &chosen {
            if change.kind == ChangeKind::Changed
                && let Some(m) = main_value(&change.id)
                && let Some(w) = work.iter_mut().find(|(id, _, _)| *id == change.id)
            {
                *w = m.clone();
            }
        }
        let main_seqs = order::sequences(&main);
        for change in &chosen {
            if change.kind == ChangeKind::Reordered
                && let Some(group) = order::group_of_item(&change.id)
                && let Some(seq) = main_seqs.get(group)
            {
                work = order::reseat(&work, group, seq);
            }
        }
        for change in &chosen {
            if change.kind != ChangeKind::Removed {
                continue;
            }
            let Some(m) = main_value(&change.id) else {
                continue;
            };
            if work.iter().any(|(id, _, _)| *id == m.0) {
                continue;
            }
            // After the nearest block before it that my layer has.
            let at = main.iter().position(|(id, _, _)| *id == m.0).unwrap_or(0);
            let after = main[..at]
                .iter()
                .rev()
                .find_map(|(prev, _, _)| work.iter().position(|(id, _, _)| id == prev));
            work.insert(after.map_or(0, |i| i + 1), m.clone());
        }
        self.edit(|v| write_work(v, work, &delete, &[]))?;
        Ok(chosen.len())
    }

    /// The inbox: for each other layer, the blocks it sent that are still
    /// what it has and that the mainline has not decided on yet.
    pub fn inbox(&mut self) -> Result<Vec<InboxEntry>, Error> {
        let mine = self.device.clone();
        let mut out = Vec::new();
        for writer in self.layers() {
            if writer == mine {
                continue;
            }
            let (changes, _, sent) = self.proposal_diff(&writer)?;
            let decided = self.verdict_notes(&writer);
            let changes: Vec<BlockChange> = changes
                .into_iter()
                .filter(|(c, key)| {
                    let h = value_hash(c, key);
                    sent.get(&c.id) == Some(&h) && decided.get(&c.id).is_none_or(|v| v.h != h)
                })
                .map(|(c, _)| c)
                .collect();
            if !changes.is_empty() {
                out.push(InboxEntry { writer, changes });
            }
        }
        Ok(out)
    }

    /// Adopts or declines the blocks `ids` of `writer`'s proposal (only on
    /// the mainline), with an optional one-line `message`, and records the
    /// verdict for the proposer. Adopting writes the blocks and the verdict
    /// in one mainline change; declining changes no block. Only blocks the
    /// layer sent and still has as sent are decided (as in [`Self::inbox`]):
    /// a value changed after sending, read in just before, is never
    /// decided unseen. Returns how many blocks were decided.
    pub fn decide(
        &mut self,
        writer: &str,
        ids: &[&str],
        decision: Decision,
        message: &str,
        at: u64,
    ) -> Result<usize, Error> {
        if !self.is_mainline() {
            return Err(Error::NotMainline);
        }
        validate_writer(writer)?;
        let message = validate_message(message)?;
        let by = self.my_person().unwrap_or_default();
        let (changes, order, sent) = self.proposal_diff(writer)?;
        let chosen: Vec<(BlockChange, String)> = changes
            .into_iter()
            .filter(|(c, key)| {
                ids.contains(&c.id.as_str()) && sent.get(&c.id) == Some(&value_hash(c, key))
            })
            .collect();
        if chosen.is_empty() {
            return Ok(0);
        }
        let notes: Vec<(String, String)> = chosen
            .iter()
            .map(|(c, key)| {
                let note = VerdictNote {
                    r: decision,
                    h: value_hash(c, key),
                    m: message.clone(),
                    by: by.clone(),
                    at,
                };
                let json = serde_json::to_string(&note).expect("note serializes");
                (format!("{}{}", verdict_prefix(writer), c.id), json)
            })
            .collect();
        match decision {
            Decision::Adopted => self.adopt_chosen(&chosen, &order, &notes),
            Decision::Declined => {
                self.edit_mainline(|m| m.write_notes(&notes, &[]))?;
                Ok(chosen.len())
            }
        }
    }

    /// My layer's changes against the latest mainline, with whether each
    /// was sent and the verdict on the value sent.
    pub fn my_proposals(&mut self) -> Result<Vec<MyProposal>, Error> {
        let device = self.device.clone();
        let (changes, _, sent) = self.proposal_diff(&device)?;
        let verdicts = self.verdict_notes(&device);
        Ok(changes
            .into_iter()
            .map(|(change, key)| {
                let h = value_hash(&change, &key);
                let state = match sent.get(&change.id) {
                    None => SendState::Unsent,
                    Some(s) if *s == h => SendState::Sent,
                    Some(_) => SendState::ChangedSinceSent,
                };
                let verdict = verdicts
                    .get(&change.id)
                    .filter(|v| state == SendState::Sent && v.h == h)
                    .map(|v| verdict_of(&change.id, v));
                MyProposal {
                    change,
                    state,
                    verdict,
                }
            })
            .collect())
    }

    /// The verdicts on the values my layer last sent (adopted ones
    /// included, which the mainline now has), by block id. The app keeps
    /// which it has shown.
    pub fn my_results(&mut self) -> Vec<Verdict> {
        let device = self.device.clone();
        let sent: HashMap<String, SentNote> = parse_notes(&self.view, SENT);
        let mut out: Vec<Verdict> = self
            .verdict_notes(&device)
            .iter()
            .filter(|(id, v)| sent.get(*id).is_some_and(|s| s.h == v.h))
            .map(|(id, v)| verdict_of(id, v))
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// The blocks `writer`'s personal layer changes against the latest
    /// mainline, in the proposal's order (removals last): the inbox.
    pub fn proposal_changes(&mut self, writer: &str) -> Result<Vec<BlockChange>, Error> {
        validate_writer(writer)?;
        let (changes, _, _) = self.proposal_diff(writer)?;
        Ok(changes.into_iter().map(|(change, _)| change).collect())
    }

    /// Adopts the blocks `ids` of `writer`'s proposal into the mainline: the
    /// proposed text is written by this device's mainline writer (the
    /// proposal's own changes are not merged). Returns how many blocks were
    /// adopted (ids without a change are skipped).
    pub fn adopt(&mut self, writer: &str, ids: &[&str]) -> Result<usize, Error> {
        if !self.is_mainline() {
            return Err(Error::NotMainline);
        }
        validate_writer(writer)?;
        let (changes, proposal_order, _) = self.proposal_diff(writer)?;
        let chosen: Vec<(BlockChange, String)> = changes
            .into_iter()
            .filter(|(c, _)| ids.contains(&c.id.as_str()))
            .collect();
        self.adopt_chosen(&chosen, &proposal_order, &[])
    }

    /// Writes the `chosen` proposed blocks (placed by the proposal's
    /// order) and `notes` to the mainline in one change.
    fn adopt_chosen(
        &mut self,
        chosen: &[(BlockChange, String)],
        proposal_order: &[String],
        notes: &[(String, String)],
    ) -> Result<usize, Error> {
        if chosen.is_empty() {
            return Ok(0);
        }
        let mut work = self.mainline.entries();
        let mut delete = Vec::new();
        // Removals, then values, then orders (on the blocks as they are
        // now), then the added blocks (placed in the new order).
        for (change, _) in chosen {
            if change.kind == ChangeKind::Removed {
                work.retain(|(id, _, _)| *id != change.id);
                delete.push(change.id.clone());
            }
        }
        for (change, key) in chosen {
            if change.kind == ChangeKind::Changed
                && let Some(w) = work.iter_mut().find(|(id, _, _)| *id == change.id)
            {
                *w = (
                    change.id.clone(),
                    key.clone(),
                    change.text.clone().unwrap_or_default(),
                );
            }
        }
        for (change, _) in chosen {
            if change.kind == ChangeKind::Reordered
                && let Some(group) = order::group_of_item(&change.id)
            {
                let want = order::item_seq(change.text.as_deref().unwrap_or_default());
                work = order::reseat(&work, group, &want);
            }
        }
        for (change, key) in chosen {
            if change.kind != ChangeKind::Added {
                continue;
            }
            // After the nearest block before it that the mainline has
            // (added blocks come in proposal order).
            let at = proposal_order
                .iter()
                .position(|id| *id == change.id)
                .unwrap_or(0);
            let after = proposal_order[..at]
                .iter()
                .rev()
                .find_map(|prev| work.iter().position(|(id, _, _)| id == prev));
            let text = change.text.clone().unwrap_or_default();
            work.insert(
                after.map_or(0, |i| i + 1),
                (change.id.clone(), key.clone(), text),
            );
        }
        self.edit_mainline(|m| write_work(m, work, &delete, notes))?;
        Ok(chosen.len())
    }

    /// Adopts every block my own layer changes (the owner's 「自動で採用」).
    /// Returns how many blocks were adopted.
    pub fn adopt_own(&mut self) -> Result<usize, Error> {
        let device = self.device.clone();
        let mut adopted = 0;
        let mut last: Vec<String> = Vec::new();
        // A second round for an order the first one's values made (an
        // insert moved to another channel and ordered there); never for
        // what the first round could not change.
        for _ in 0..2 {
            let ids: Vec<String> = self
                .proposal_changes(&device)?
                .into_iter()
                .map(|c| c.id)
                .collect();
            if ids.is_empty() || ids == last {
                break;
            }
            let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
            adopted += self.adopt(&device, &refs)?;
            last = ids;
        }
        Ok(adopted)
    }

    /// Settles a block with 案A/案B in my view to `text`, one of its
    /// candidates (issue #149, the picker). On a mainline device a block
    /// the mainline itself has 案A/案B for is resolved there by my mainline
    /// writer (adopting the winner's text would change nothing); what my
    /// layer still differs on is resolved in my layer, and adopted on a
    /// mainline device (else it is my proposal).
    pub fn choose(&mut self, id: &str, text: &str) -> Result<(), Error> {
        let in_view = |doc: &SongDoc| {
            doc.conflicts()
                .into_iter()
                .find(|c| c.id == id)
                .and_then(|c| c.candidates.iter().position(|t| t == text))
        };
        if in_view(&self.view).is_none() {
            return Err(Error::NotACandidate(id.to_string()));
        }
        if self.is_mainline()
            && let Some(i) = in_view(&self.mainline)
        {
            self.edit_mainline(|m| m.resolve(id, i))?;
        }
        if let Some(i) = in_view(&self.view) {
            self.edit(|v| v.resolve(id, i))?;
            if self.is_mainline() {
                self.adopt_own()?;
            }
        }
        Ok(())
    }

    /// Whether the pool has changes this device's file lacks.
    /// A short name of the latest mainline (its heads), for an AI that read
    /// the song to say which version its draft is based on.
    pub fn mainline_revision(&mut self) -> String {
        let mut heads: Vec<String> = self
            .mainline
            .doc
            .get_heads()
            .iter()
            .map(ToString::to_string)
            .collect();
        heads.sort();
        fnv_hex(heads.join(",").as_bytes())
    }

    /// Writes an AI draft (#218) as a new layer `<device>.ai-<n>`: `text` is
    /// the whole song as the AI wants it, made from the mainline at
    /// `revision` ([`Self::mainline_revision`]; any other revision is
    /// [`Error::StaleRevision`]: the AI reads the song again). Only the
    /// blocks the AI changed are written, on the latest mainline, and each
    /// is marked sent, so the draft reaches the inbox as a proposal. The
    /// mainline and this device's own layer are not touched.
    pub fn write_draft(
        &mut self,
        revision: &str,
        text: &str,
        info: &DraftInfo,
    ) -> Result<DraftWritten, Error> {
        if revision != self.mainline_revision() {
            return Err(Error::StaleRevision);
        }
        let title = validate_message(&info.title)?.ok_or(Error::InvalidMessage(String::new()))?;
        let n = self
            .pool
            .get_changes(&[])
            .iter()
            .map(writer_of)
            .filter_map(|w| match ai_draft_of(&w) {
                Some((d, n)) if d == self.device => Some(n),
                _ => None,
            })
            .max()
            .unwrap_or(0)
            + 1;
        let writer = ai_writer(&self.device, n);
        validate_writer(&writer)?;
        let mut draft =
            SongDoc::from_changes(&writer, self.kind, self.mainline.doc.get_changes(&[]))?;
        let before = draft.doc.get_heads();
        let base = self.mainline.text();
        draft.import_edit(&base, text)?;
        self.update_history();
        let changes = diff(&draft, &self.mainline, &self.history);
        if changes.is_empty() {
            return Err(Error::NothingChanged);
        }
        let mut notes: Vec<(String, String)> = changes
            .iter()
            .map(|(c, key)| {
                let note = SentNote {
                    h: value_hash(c, key),
                    at: info.at,
                };
                let json = serde_json::to_string(&note).expect("note serializes");
                (format!("{SENT}{}", c.id), json)
            })
            .collect();
        let info = DraftInfo {
            title,
            client: info.client.clone(),
            at: info.at,
        };
        notes.push((
            DRAFT_NOTE.to_string(),
            serde_json::to_string(&info).expect("note serializes"),
        ));
        draft.write_notes(&notes, &[])?;
        let new = new_changes(&mut self.pool, &mut draft.doc, &writer, &before);
        self.pool.apply_changes(new)?;
        Ok(DraftWritten {
            writer,
            blocks: changes.into_iter().map(|(c, _)| c).collect(),
        })
    }

    /// What an AI draft's layer says about itself (`None` for other
    /// writers, or a draft without a readable note).
    pub fn draft_info(&mut self, writer: &str) -> Option<DraftInfo> {
        ai_draft_of(writer)?;
        let layer = self.proposal(writer).ok()?;
        let json = layer.notes(DRAFT_NOTE).remove(DRAFT_NOTE)?;
        serde_json::from_str(&json).ok()
    }

    pub fn needs_save(&mut self) -> bool {
        self.pool.get_heads().into_iter().collect::<BTreeSet<_>>() != self.written
            || self.store.waits_for_place(&self.device)
    }

    /// Rewrites this device's file with the whole pool, if it lacks
    /// anything. Returns whether the file was written.
    pub fn save(&mut self) -> Result<bool, Error> {
        if !self.needs_save() {
            return Ok(false);
        }
        let heads = self.pool.get_heads();
        let bytes = self.pool.save();
        self.store.write(&self.device, &bytes)?;
        self.written = heads.into_iter().collect();
        Ok(true)
    }
}

/// Writes `work` (the blocks as they should be, in order) to `doc` in one
/// change: the values that differ, the order, `delete` and `notes`. Every
/// block but the last ends with a line break ([`order::close_lines`]).
fn write_work(
    doc: &mut SongDoc,
    mut work: Vec<Entry>,
    delete: &[String],
    notes: &[(String, String)],
) -> Result<(), Error> {
    order::close_lines(&mut work);
    let before: HashMap<String, (String, String)> = doc
        .entries()
        .into_iter()
        .map(|(id, key, text)| (id, (key, text)))
        .collect();
    let put: Vec<(String, String, String)> = work
        .iter()
        .filter(|(id, key, text)| before.get(id).is_none_or(|(k, t)| k != key || t != text))
        .cloned()
        .collect();
    let ids: Vec<String> = work.into_iter().map(|(id, _, _)| id).collect();
    doc.write_blocks(&put, delete, &ids, notes)
}

/// Whether `change` touched the block order (the document's only list).
fn touches_order(change: &Change) -> bool {
    use automerge::legacy::Key;
    change
        .clone()
        .decode()
        .operations
        .iter()
        .any(|op| matches!(op.key, Key::Seq(_)))
}

fn verdict_of(id: &str, v: &VerdictNote) -> Verdict {
    Verdict {
        id: id.to_string(),
        decision: v.r,
        message: v.m.clone(),
        by: v.by.clone(),
        at: v.at,
    }
}

/// Blocks `proposal` changes against `mainline`, with each block's kind key.
fn diff(
    proposal: &SongDoc,
    mainline: &SongDoc,
    history: &HashSet<(String, String)>,
) -> Vec<(BlockChange, String)> {
    let main: HashMap<String, String> = mainline
        .entries()
        .into_iter()
        .map(|(id, _, text)| (id, text))
        .collect();
    let mut out = Vec::new();
    let mut listed = HashSet::new();
    for (id, _, _) in proposal.entries() {
        listed.insert(id.clone());
        let values = proposal.values(&id);
        let found = match main.get(&id) {
            // New in the proposal: its shown text.
            None => values.first().map(|v| (ChangeKind::Added, v)),
            // A value other than the mainline's (with a concurrent mainline
            // edit both are there, 案A/案B; the proposal's is the other one),
            // unless the mainline had it once (adopted, then changed).
            Some(text) => values
                .iter()
                .find(|(k, t)| t != text && !SongDoc::absorbed(history, &id, k, t))
                .map(|v| (ChangeKind::Changed, v)),
        };
        if let Some((kind, (key, text))) = found {
            out.push((
                BlockChange {
                    id,
                    kind,
                    text: Some(text.clone()),
                },
                key.clone(),
            ));
        }
    }
    let main_entries = mainline.entries();
    for (id, key, _) in &main_entries {
        if !listed.contains(id) {
            out.push((
                BlockChange {
                    id: id.clone(),
                    kind: ChangeKind::Removed,
                    text: None,
                },
                key.clone(),
            ));
        }
    }
    for (group, proposed, _) in order::differences(&proposal.entries(), &main_entries) {
        let id = order::item_id(&group);
        out.push((
            BlockChange {
                id: id.clone(),
                kind: ChangeKind::Reordered,
                text: Some(order::item_text(&proposed)),
            },
            id,
        ));
    }
    out
}
