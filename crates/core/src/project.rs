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

use crate::Error;
use crate::song_doc::{SongDoc, validate_device, validate_writer};
use crate::store::ProjectStore;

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

/// Person names in the registry: 1–100 characters, no control characters.
fn validate_person(person: &str) -> Result<(), Error> {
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainlineWriter {
    pub writer: String,
    pub person: String,
    /// The founder (from `project.json`) can never be taken off.
    pub founder: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Added,
    Changed,
    Removed,
}

/// One block a personal layer changes against the latest mainline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockChange {
    pub id: String,
    pub kind: ChangeKind,
    /// The proposed text (`None` for a removal).
    pub text: Option<String>,
}

/// What [`Project::pull`] read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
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
}

/// Loads a whole device file into `pool`. Unlike `load_incremental`, a file
/// cut short (still syncing) is an error, not silently partly read.
fn load_file(pool: &mut AutoCommit, bytes: &[u8]) -> Result<(), Error> {
    let mut file = AutoCommit::load_with_options(bytes, LoadOptions::new())?;
    pool.merge(&mut file)?;
    Ok(())
}

/// Every `(block id, raw value)` the mainline's changes ever put.
fn mainline_history(mainline: &mut AutoCommit) -> HashSet<(String, String)> {
    use automerge::ScalarValue;
    use automerge::legacy::{Key, OpType};
    let mut out = HashSet::new();
    for change in mainline.get_changes(&[]) {
        for op in change.decode().operations {
            if let (Key::Map(key), OpType::Put(ScalarValue::Str(value))) = (&op.key, &op.action)
                && value.contains('\0')
            {
                out.insert((key.to_string(), value.to_string()));
            }
        }
    }
    out
}

fn writer_of(change: &Change) -> String {
    String::from_utf8_lossy(change.actor_id().to_bytes()).into_owned()
}

/// Changes of `doc` written by `writer` that `pool` does not have yet.
fn new_changes(pool: &mut AutoCommit, doc: &mut AutoCommit, writer: &str) -> Vec<Change> {
    doc.get_changes(&[])
        .into_iter()
        .filter(|c| writer_of(c) == writer && pool.get_change_by_hash(&c.hash()).is_none())
        .collect()
}

impl<S: ProjectStore> Project<S> {
    /// Starts a project in an empty store: `device` founds it for `person`.
    pub fn create(
        mut store: S,
        device: &str,
        person: &str,
        project_id: &str,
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
            mainline: SongDoc::new(&main)?,
            view: SongDoc::new(device)?,
            main,
            project_id: file.project_id,
            founder: file.founder,
            pool: SongDoc::new(READER)?.doc,
            loaded: HashMap::new(),
            written: BTreeSet::new(),
            base: Base::Latest,
            accepted: BTreeMap::new(),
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
            .filter(|w| validate_device(w).is_ok() && !self.accepted.contains_key(w) && w != READER)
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

    /// Builds the mainline (until its registry stops changing) and my view.
    fn rebuild(&mut self) -> Result<(), Error> {
        let all = self.pool.get_changes(&[]);
        let founder = self.founder.writer.clone();
        let mut accepted = BTreeMap::from([(founder.clone(), None)]);
        let mut mainline = None;
        for _ in 0..MAX_REGISTRY_ROUNDS {
            let changes: Vec<Change> = all
                .iter()
                .filter(|c| match accepted.get(&writer_of(c)) {
                    Some(None) => true,
                    Some(Some(cap)) => c.seq() <= *cap,
                    None => false,
                })
                .cloned()
                .collect();
            let doc = SongDoc::from_changes(&self.main, changes)?;
            let registry = doc.registry();
            let mut next = BTreeMap::from([(founder.clone(), None)]);
            for writer in registry.writers.keys() {
                if *writer != founder {
                    next.insert(writer.clone(), registry.removed.get(writer).copied());
                }
            }
            mainline = Some(doc);
            if next == accepted {
                break;
            }
            accepted = next;
        }
        self.mainline = mainline.expect("at least one round");
        self.accepted = accepted;
        self.view = self.build_view(&self.base.clone(), &all)?;
        if self.base == Base::Latest {
            let history = mainline_history(&mut self.mainline.doc);
            if self.view.settle_absorbed(&self.mainline, &history)? > 0 {
                let changes = new_changes(&mut self.pool, &mut self.view.doc, &self.device);
                self.pool.apply_changes(changes)?;
            }
        }
        Ok(())
    }

    fn build_view(&mut self, base: &Base, all: &[Change]) -> Result<SongDoc, Error> {
        let base_changes = match base {
            Base::Latest => self.mainline.doc.get_changes(&[]),
            Base::Pinned(heads) => self.mainline.doc.fork_at(heads)?.get_changes(&[]),
        };
        let mut view = SongDoc::from_changes(&self.device, base_changes)?;
        let own: Vec<Change> = all
            .iter()
            .filter(|c| writer_of(c) == self.device)
            .cloned()
            .collect();
        view.doc.apply_changes(own)?;
        Ok(view)
    }

    /// 「最新に追従」 or 「このバージョンに固定」. Refused (and nothing changes) when
    /// my own changes were made on a newer mainline than `base`.
    pub fn set_base(&mut self, base: Base) -> Result<(), Error> {
        let all = self.pool.get_changes(&[]);
        let mut view = self.build_view(&base, &all)?;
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
        let result = f(&mut self.view)?;
        let changes = new_changes(&mut self.pool, &mut self.view.doc, &self.device);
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
        let result = f(&mut self.mainline)?;
        let changes = new_changes(&mut self.pool, &mut self.mainline.doc, &self.main);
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
        SongDoc::from_changes(READER, changes)
    }

    /// The blocks `writer`'s personal layer changes against the latest
    /// mainline, in the proposal's order (removals last): the inbox.
    pub fn proposal_changes(&mut self, writer: &str) -> Result<Vec<BlockChange>, Error> {
        let proposal = self.proposal(writer)?;
        let history = mainline_history(&mut self.mainline.doc);
        Ok(diff(&proposal, &self.mainline, &history)
            .into_iter()
            .map(|(change, _)| change)
            .collect())
    }

    /// Adopts the blocks `ids` of `writer`'s proposal into the mainline: the
    /// proposed text is written by this device's mainline writer (the
    /// proposal's own changes are not merged). Returns how many blocks were
    /// adopted (ids without a change are skipped).
    pub fn adopt(&mut self, writer: &str, ids: &[&str]) -> Result<usize, Error> {
        if !self.is_mainline() {
            return Err(Error::NotMainline);
        }
        let proposal = self.proposal(writer)?;
        let proposal_order = proposal.block_ids();
        let history = mainline_history(&mut self.mainline.doc);
        let chosen: Vec<(BlockChange, String)> = diff(&proposal, &self.mainline, &history)
            .into_iter()
            .filter(|(c, _)| ids.contains(&c.id.as_str()))
            .collect();
        if chosen.is_empty() {
            return Ok(0);
        }
        let mut order = self.mainline.block_ids();
        let mut put = Vec::new();
        let mut delete = Vec::new();
        for (change, key) in &chosen {
            match change.kind {
                ChangeKind::Removed => {
                    order.retain(|id| *id != change.id);
                    delete.push(change.id.clone());
                }
                ChangeKind::Changed | ChangeKind::Added => {
                    let text = change.text.clone().unwrap_or_default();
                    put.push((change.id.clone(), key.clone(), text));
                    if change.kind == ChangeKind::Added {
                        // After the nearest block before it that the
                        // mainline has (added blocks come in proposal order).
                        let at = proposal_order
                            .iter()
                            .position(|id| *id == change.id)
                            .unwrap_or(0);
                        let after = proposal_order[..at]
                            .iter()
                            .rev()
                            .find_map(|prev| order.iter().position(|id| id == prev));
                        order.insert(after.map_or(0, |i| i + 1), change.id.clone());
                    }
                }
            }
        }
        self.edit_mainline(|m| m.write_blocks(&put, &delete, &order))?;
        Ok(chosen.len())
    }

    /// Adopts every block my own layer changes (the owner's 「自動で採用」).
    /// Returns how many blocks were adopted.
    pub fn adopt_own(&mut self) -> Result<usize, Error> {
        let device = self.device.clone();
        let ids: Vec<String> = self
            .proposal_changes(&device)?
            .into_iter()
            .map(|c| c.id)
            .collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        self.adopt(&device, &ids)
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
    pub fn needs_save(&mut self) -> bool {
        self.pool.get_heads().into_iter().collect::<BTreeSet<_>>() != self.written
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
    for (id, key, _) in mainline.entries() {
        if !listed.contains(&id) {
            out.push((
                BlockChange {
                    id,
                    kind: ChangeKind::Removed,
                    text: None,
                },
                key,
            ));
        }
    }
    out
}
