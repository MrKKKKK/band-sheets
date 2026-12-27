//! The song as an Automerge document (issue #130, design agreed 2026-12-05).
//!
//! ```text
//! ROOT
//! ├─ format:  "bandsheet-blocks-2"
//! ├─ order:   List<str>        block ids, in file order (the timeline)
//! ├─ blocks:  Map<id, str>     "<kind key>\0<block text>"
//! ├─ writers: Map<writer, str> mainline registry: writer id → person (issue #136)
//! ├─ removed: Map<writer, u64> writers taken off the mainline: how many of
//! │                            their changes (by seq) still count
//! └─ <kind>:<…>: str           notes (#171): JSON kept as keys of the root
//!                              itself, e.g. `sent:<block>` in a personal
//!                              layer, `verdict:<writer>:<block>` in the
//!                              mainline (crate::project)
//! ```
//!
//! Notes are root keys, not a map, so adding them changed neither the
//! genesis nor the format: a new map made later would hide one of two made
//! concurrently, and a new genesis would make every later change unreadable
//! to an app built before it. Apps that do not know a note ignore it.
//!
//! The registry only means something in the MAINLINE document, which is
//! built from the mainline writers' changes alone ([`crate::Project`]).
//!
//! A block's kind and text are ONE scalar value, never a text CRDT: two
//! writers changing the same block concurrently leave Automerge with both
//! values, which [`SongDoc::conflicts`] surfaces as 案A/案B, and nothing is
//! ever mixed character by character. Changes to different blocks merge.
//!
//! - **Genesis.** `order` / `blocks` are created by one fixed change
//!   (fixed actor, time 0) that every replica builds identically, so
//!   replicas that start apart still share the same objects. It is never
//!   written to a change folder.
//! - **Import** ([`SongDoc::import_text`]): the editor hands over the whole
//!   file; it is [`split`] and aligned with the current blocks by kind key
//!   (LCS). Aligned blocks keep their id (text written only if changed);
//!   an unaligned block whose kind key is still unused elsewhere was moved
//!   and keeps its id; in the gaps between aligned blocks, a new block with
//!   the same kind category and the same body (text minus its first line)
//!   as an unaligned old one is a rename and keeps that id. The rest is
//!   added / removed.
//! - **Ids** of new blocks are deterministic (`<kind key>#<n>`, first one
//!   free), so two writers adding the same section concurrently hit the
//!   same key: identical texts collapse, different ones become 案A/案B.
//!   The id is opaque afterwards (a renamed block keeps its old id).
//! - **Export** ([`SongDoc::text`]): [`join`] of the blocks in `order` (an
//!   id listed twice, after concurrent inserts, counts once). A conflicted
//!   block shows Automerge's winner, the same on every replica.
//! - **Removed vs. edited.** A block removed by one writer while another
//!   edited it stays in `blocks` but not in `order`: an [`Orphan`] to
//!   restore or discard, never silently lost.

use std::collections::{HashMap, HashSet};

use automerge::transaction::{CommitOptions, Transactable};
use std::collections::BTreeMap;

use automerge::{ActorId, AutoCommit, Change, ObjId, ObjType, ROOT, ReadDoc, ScalarValue, Value};

use crate::{Block, BlockKind, DocKind, Error, join};

const FORMAT: &str = "bandsheet-blocks-2";
const GENESIS_ACTOR: &[u8] = b"band-sheets genesis";
const SEP: char = '\0';

/// A block changed concurrently by several writers (案A, 案B, …).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conflict {
    pub id: String,
    /// Distinct texts, in an order that is the same on every replica; the
    /// first is the one [`SongDoc::text`] shows.
    pub candidates: Vec<String>,
}

/// A block removed by one writer while another edited it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Orphan {
    pub id: String,
    pub text: String,
}

/// Stable identity of a block's kind, used to align old and new blocks.
/// Injective: names and labels are written with Rust's `{:?}` escaping.
pub fn kind_key(kind: &BlockKind) -> String {
    match kind {
        BlockKind::Trivia => "trivia".into(),
        BlockKind::Meta { field } => format!("meta {field:?}"),
        BlockKind::Chart { kind, label } => format!("chart {kind:?} {label:?}"),
        BlockKind::PartPreamble { part } => format!("part {part:?}"),
        BlockKind::PartSection { part, label } => format!("section {part:?} {label:?}"),
        BlockKind::PartEnd { part } => format!("end {part:?}"),
        BlockKind::Track { id } => format!("track {id:?}"),
        BlockKind::Clip { id } => format!("clip {id:?}"),
        BlockKind::Mix { channel } => format!("mix {channel:?}"),
        BlockKind::Insert { id } => format!("insert {id:?}"),
        BlockKind::SetMeta { name } => format!("setmeta {name:?}"),
        BlockKind::SetSong { song } => format!("setsong {song:?}"),
        BlockKind::SetLine => "setline".into(),
    }
}

/// The first word of a kind key: a rename never changes it.
fn category(key: &str) -> &str {
    key.split(' ').next().unwrap_or(key)
}

/// Whether a block of this kind key can be a rename of another. A track,
/// clip, mix or insert is one line, so its body is always empty: removing
/// one clip and adding another must not hand the new one the removed one's
/// id (#242).
fn renamable(key: &str) -> bool {
    !matches!(category(key), "track" | "clip" | "mix" | "insert")
}

/// A block's text without its first line (the line that holds the label).
fn body(text: &str) -> &str {
    text.split_once('\n').map_or("", |(_, rest)| rest)
}

fn encode(key: &str, text: &str) -> String {
    format!("{key}{SEP}{text}")
}

fn decode(value: &str) -> (&str, &str) {
    value.split_once(SEP).unwrap_or(("", value))
}

fn as_str(value: &Value<'_>) -> Option<String> {
    value.as_str().map(str::to_string)
}

/// Writer ids name change folders: 1–64 of `A-Z a-z 0-9 _ - .`, starting
/// with a letter or digit. A device's personal writer is its device id
/// ([`validate_device`], no `.`); its mainline writer is `<device>.main`.
pub fn validate_writer(writer: &str) -> Result<(), Error> {
    let ok = writer.len() <= 64
        && writer
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphanumeric())
        && writer
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.');
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidWriter(writer.to_string()))
    }
}

/// Device ids: 1–59 of `A-Z a-z 0-9 _ -` (room for the `.main` suffix).
pub fn validate_device(device: &str) -> Result<(), Error> {
    let ok = !device.is_empty()
        && device.len() <= 59
        && device
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(Error::InvalidWriter(device.to_string()))
    }
}

pub(crate) fn writer_actor(writer: &str) -> ActorId {
    ActorId::from(writer.as_bytes())
}

pub struct SongDoc {
    pub(crate) doc: AutoCommit,
    order: ObjId,
    blocks: ObjId,
    writers: ObjId,
    removed: ObjId,
    kind: DocKind,
}

/// The mainline registry as one document shows it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Registry {
    /// writer → person
    pub writers: BTreeMap<String, String>,
    /// writer → how many of its changes count (seq cap)
    pub removed: BTreeMap<String, u64>,
}

struct Current {
    id: String,
    key: String,
    text: String,
}

impl SongDoc {
    /// An empty song for `writer` (see the module docs for the genesis).
    pub fn new(writer: &str) -> Result<Self, Error> {
        Self::of_kind(writer, DocKind::Song)
    }

    /// An empty document of `kind` for `writer`. The genesis is the same for
    /// every kind: the kind only decides how a text is cut into blocks.
    pub fn of_kind(writer: &str, kind: DocKind) -> Result<Self, Error> {
        validate_writer(writer)?;
        let mut doc = AutoCommit::new().with_actor(ActorId::from(GENESIS_ACTOR));
        doc.put(ROOT, "format", FORMAT)?;
        let order = doc.put_object(ROOT, "order", ObjType::List)?;
        let blocks = doc.put_object(ROOT, "blocks", ObjType::Map)?;
        let writers = doc.put_object(ROOT, "writers", ObjType::Map)?;
        let removed = doc.put_object(ROOT, "removed", ObjType::Map)?;
        doc.commit_with(CommitOptions::default().with_time(0));
        doc.set_actor(writer_actor(writer));
        Ok(Self {
            doc,
            order,
            blocks,
            writers,
            removed,
            kind,
        })
    }

    /// An empty song for `writer` with `changes` applied on top of the
    /// genesis (changes whose dependencies are missing wait inside).
    pub(crate) fn from_changes(
        writer: &str,
        kind: DocKind,
        changes: Vec<Change>,
    ) -> Result<Self, Error> {
        let mut song = Self::of_kind(writer, kind)?;
        song.doc.apply_changes(changes)?;
        Ok(song)
    }

    /// The registry (meaningful in the mainline document only).
    pub(crate) fn registry(&self) -> Registry {
        let mut registry = Registry::default();
        for writer in self.doc.keys(&self.writers) {
            if let Ok(Some((value, _))) = self.doc.get(&self.writers, &writer)
                && let Some(person) = as_str(&value)
            {
                registry.writers.insert(writer, person);
            }
        }
        for writer in self.doc.keys(&self.removed) {
            if let Ok(Some((Value::Scalar(s), _))) = self.doc.get(&self.removed, &writer)
                && let ScalarValue::Uint(cap) = s.as_ref()
            {
                registry.removed.insert(writer, *cap);
            }
        }
        registry
    }

    /// Puts `writer` on the mainline as `person` (lifts an earlier removal).
    pub(crate) fn register(&mut self, writer: &str, person: &str) -> Result<(), Error> {
        self.doc.put(&self.writers, writer, person)?;
        if self.doc.get(&self.removed, writer)?.is_some() {
            self.doc.delete(&self.removed, writer)?;
        }
        self.doc.commit();
        Ok(())
    }

    /// Takes `writer` off the mainline: only its first `cap` changes count.
    pub(crate) fn unregister(&mut self, writer: &str, cap: u64) -> Result<(), Error> {
        self.doc.put(&self.removed, writer, cap)?;
        self.doc.commit();
        Ok(())
    }

    /// `(id, kind key, text)` of the blocks in order (each id once).
    pub(crate) fn entries(&self) -> Vec<(String, String, String)> {
        self.current()
            .into_iter()
            .map(|c| (c.id, c.key, c.text))
            .collect()
    }

    /// [`Self::entries`] as they were at the heads `heads`.
    pub(crate) fn entries_at(
        &self,
        heads: &[automerge::ChangeHash],
    ) -> Vec<(String, String, String)> {
        let mut seen = HashSet::new();
        self.doc
            .list_range_at(&self.order, .., heads)
            .filter_map(|item| as_str(&Value::from(item.value)))
            .filter(|id| seen.insert(id.clone()))
            .filter_map(|id| {
                let (value, _) = self.doc.get_at(&self.blocks, id.as_str(), heads).ok()??;
                let value = as_str(&value)?;
                let (key, text) = decode(&value);
                Some((id.clone(), key.to_string(), text.to_string()))
            })
            .collect()
    }

    /// Distinct `(kind key, text)` values of a block, winner first.
    pub(crate) fn values(&self, id: &str) -> Vec<(String, String)> {
        self.candidates(id)
    }

    /// Settles blocks whose only disagreement with `mainline` is values the
    /// mainline already had once (`history`: `(block id, raw value)` pairs):
    /// such a value was adopted (or reached the mainline otherwise) and the
    /// mainline moved on, so this document takes the mainline's current
    /// value. A value the mainline never had stays as 案A/案B. Commits one
    /// change if anything was settled; returns how many blocks.
    pub(crate) fn settle_absorbed(
        &mut self,
        mainline: &SongDoc,
        history: &HashSet<(String, String)>,
    ) -> Result<usize, Error> {
        let mut settled = 0;
        for id in self.order_ids() {
            let values = self.candidates(&id);
            if values.len() < 2 {
                continue;
            }
            // The mainline itself has 案A/案B: my view shows them as they are.
            let main = mainline.candidates(&id);
            let [(mk, mt)] = main.as_slice() else {
                continue;
            };
            let has_main = values.iter().any(|(k, t)| k == mk && t == mt);
            let others_absorbed = values
                .iter()
                .filter(|(k, t)| !(k == mk && t == mt))
                .all(|(k, t)| history.contains(&(id.clone(), encode(k, t))));
            if has_main && others_absorbed {
                self.doc.put(&self.blocks, id.as_str(), encode(mk, mt))?;
                settled += 1;
            }
        }
        if settled > 0 {
            self.doc.commit();
        }
        Ok(settled)
    }

    /// Whether `raw` (an encoded block value) is in `history` for `id`.
    pub(crate) fn absorbed(
        history: &HashSet<(String, String)>,
        id: &str,
        key: &str,
        text: &str,
    ) -> bool {
        history.contains(&(id.to_string(), encode(key, text)))
    }

    /// The notes whose key starts with `prefix`: key → value (the winner
    /// where two writers put one key concurrently).
    pub(crate) fn notes(&self, prefix: &str) -> BTreeMap<String, String> {
        self.doc
            .keys(ROOT)
            .filter(|k| k.starts_with(prefix) && k.contains(':'))
            .filter_map(|k| match self.doc.get(ROOT, &k) {
                Ok(Some((value, _))) => as_str(&value).map(|v| (k, v)),
                _ => None,
            })
            .collect()
    }

    /// Puts and deletes notes in one change (none if nothing to do).
    pub(crate) fn write_notes(
        &mut self,
        put: &[(String, String)],
        delete: &[String],
    ) -> Result<(), Error> {
        self.put_notes(put, delete)?;
        if !put.is_empty() || !delete.is_empty() {
            self.doc.commit();
        }
        Ok(())
    }

    fn put_notes(&mut self, put: &[(String, String)], delete: &[String]) -> Result<(), Error> {
        for (key, value) in put {
            debug_assert!(key.contains(':'), "a note key has a kind: {key:?}");
            self.doc.put(ROOT, key.as_str(), value.as_str())?;
        }
        for key in delete {
            if self.doc.get(ROOT, key.as_str())?.is_some() {
                self.doc.delete(ROOT, key.as_str())?;
            }
        }
        Ok(())
    }

    /// Writes blocks, the block order and `notes` in one change (adoption).
    pub(crate) fn write_blocks(
        &mut self,
        put: &[(String, String, String)],
        delete: &[String],
        order: &[String],
        notes: &[(String, String)],
    ) -> Result<(), Error> {
        self.put_notes(notes, &[])?;
        for (id, key, text) in put {
            self.doc.put(&self.blocks, id.as_str(), encode(key, text))?;
        }
        for id in delete {
            if self.doc.get(&self.blocks, id.as_str())?.is_some() {
                self.doc.delete(&self.blocks, id.as_str())?;
            }
        }
        self.set_order(order)?;
        self.doc.commit();
        Ok(())
    }

    fn order_ids(&self) -> Vec<String> {
        self.doc
            .list_range(&self.order, ..)
            .filter_map(|item| as_str(&Value::from(item.value)))
            .collect()
    }

    fn winner(&self, id: &str) -> Option<String> {
        match self.doc.get(&self.blocks, id) {
            Ok(Some((value, _))) => as_str(&value),
            _ => None,
        }
    }

    /// The blocks in `order`, each id once, skipping ids without a block.
    fn current(&self) -> Vec<Current> {
        let mut seen = HashSet::new();
        self.order_ids()
            .into_iter()
            .filter(|id| seen.insert(id.clone()))
            .filter_map(|id| {
                let value = self.winner(&id)?;
                let (key, text) = decode(&value);
                Some(Current {
                    key: key.to_string(),
                    text: text.to_string(),
                    id,
                })
            })
            .collect()
    }

    /// How this document's text is cut into blocks.
    pub fn kind(&self) -> DocKind {
        self.kind
    }

    /// The song file: the blocks joined in order.
    pub fn text(&self) -> String {
        let blocks: Vec<Block> = self
            .current()
            .into_iter()
            .map(|c| Block {
                kind: BlockKind::Trivia,
                text: c.text,
            })
            .collect();
        join(&blocks)
    }

    /// Block ids in order (each once), for tests and diagnostics.
    pub fn block_ids(&self) -> Vec<String> {
        self.current().into_iter().map(|c| c.id).collect()
    }

    /// Takes an editor edit from `base` (the text the editor last had in sync
    /// with this document) to `new`, keeping what others changed since:
    /// blocks the editor did not touch keep their current text, blocks it
    /// changed take the editor's (it wins where both changed). With nothing
    /// changed by others this is [`Self::import_text`] of `new`.
    pub fn import_edit(&mut self, base: &str, new: &str) -> Result<(), Error> {
        let current = self.text();
        if current == base {
            return self.import_text(new);
        }
        let merged = merge3(self.kind, base, new, &current);
        self.import_text(&merged)
    }

    /// Takes the editor's whole text as the new state of the song (see the
    /// module docs). Commits one change if anything differs.
    pub fn import_text(&mut self, text: &str) -> Result<(), Error> {
        let old = self.current();
        let new: Vec<(String, Block)> = self
            .kind
            .split(text)
            .into_iter()
            .map(|b| (kind_key(&b.kind), b))
            .collect();
        let mut ids: Vec<Option<String>> = vec![None; new.len()];

        // 1. Align by kind key.
        let pairs = lcs(
            &old.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(),
            &new.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
        );
        let mut used_old = vec![false; old.len()];
        for &(i, j) in &pairs {
            ids[j] = Some(old[i].id.clone());
            used_old[i] = true;
        }
        // 2. Moves: the same kind key elsewhere is the same block.
        for (j, (key, _)) in new.iter().enumerate() {
            if ids[j].is_none()
                && let Some(i) = (0..old.len()).find(|&i| !used_old[i] && old[i].key == *key)
            {
                ids[j] = Some(old[i].id.clone());
                used_old[i] = true;
            }
        }
        // 3. Renames inside each gap between aligned pairs.
        let mut bounds = vec![(0usize, 0usize)];
        bounds.extend(pairs.iter().map(|&(i, j)| (i + 1, j + 1)));
        let mut ends: Vec<(usize, usize)> = pairs.clone();
        ends.push((old.len(), new.len()));
        for (&(oi, nj), &(oe, ne)) in bounds.iter().zip(&ends) {
            for j in nj..ne {
                let (key, block) = &new[j];
                if !renamable(key) {
                    continue;
                }
                let found = (oi..oe).find(|&i| {
                    !used_old[i]
                        && category(&old[i].key) == category(key)
                        && body(&old[i].text) == body(&block.text)
                });
                if let Some(i) = found {
                    ids[j] = Some(old[i].id.clone());
                    used_old[i] = true;
                }
            }
        }
        // 4. New ids: `<key>#<n>`, the first not taken in `blocks` or here.
        let mut taken: HashSet<String> = self.doc.keys(&self.blocks).collect();
        taken.extend(ids.iter().flatten().cloned());
        for (j, (key, _)) in new.iter().enumerate() {
            if ids[j].is_none() {
                let id = (0..)
                    .map(|n| format!("{key}#{n}"))
                    .find(|id| !taken.contains(id))
                    .expect("an unused id");
                taken.insert(id.clone());
                ids[j] = Some(id);
            }
        }
        let ids: Vec<String> = ids.into_iter().map(Option::unwrap).collect();

        // Write the blocks that differ, drop the ones that went away.
        let olds: HashMap<&str, &Current> = old.iter().map(|c| (c.id.as_str(), c)).collect();
        for (id, (key, block)) in ids.iter().zip(&new) {
            let same = olds
                .get(id.as_str())
                .is_some_and(|c| c.key == *key && c.text == block.text);
            if !same {
                self.doc
                    .put(&self.blocks, id.as_str(), encode(key, &block.text))?;
            }
        }
        let keep: HashSet<&str> = ids.iter().map(String::as_str).collect();
        for c in &old {
            if !keep.contains(c.id.as_str()) {
                self.doc.delete(&self.blocks, c.id.as_str())?;
            }
        }
        self.set_order(&ids)?;
        self.doc.commit();
        Ok(())
    }

    /// Makes `order` equal to `want` with few list operations, so that
    /// concurrent edits elsewhere in the list survive the merge.
    fn set_order(&mut self, want: &[String]) -> Result<(), Error> {
        let wanted: HashSet<&str> = want.iter().map(String::as_str).collect();
        let mut list = self.order_ids();
        // Drop ids that are not wanted, and repeats (the first one stays).
        for i in (0..list.len()).rev() {
            let first = list[..i].iter().all(|x| *x != list[i]);
            if !wanted.contains(list[i].as_str()) || !first {
                self.doc.delete(&self.order, i)?;
                list.remove(i);
            }
        }
        for (k, id) in want.iter().enumerate() {
            if list.get(k) == Some(id) {
                continue;
            }
            if let Some(at) = list.iter().position(|x| x == id) {
                self.doc.delete(&self.order, at)?;
                list.remove(at);
            }
            self.doc.insert(&self.order, k, id.as_str())?;
            list.insert(k, id.clone());
        }
        Ok(())
    }

    /// Blocks with more than one concurrent text (案A/案B), in order.
    pub fn conflicts(&self) -> Vec<Conflict> {
        self.current()
            .into_iter()
            .filter_map(|c| {
                let candidates = self.candidates(&c.id);
                (candidates.len() > 1).then_some(Conflict {
                    id: c.id,
                    candidates: candidates.into_iter().map(|(_, text)| text).collect(),
                })
            })
            .collect()
    }

    /// Distinct `(kind key, text)` values of a block, winner first.
    fn candidates(&self, id: &str) -> Vec<(String, String)> {
        let mut all: Vec<(String, String)> = Vec::new();
        if let Some(w) = self.winner(id) {
            let (k, t) = decode(&w);
            all.push((k.into(), t.into()));
        }
        for (value, _) in self.doc.get_all(&self.blocks, id).unwrap_or_default() {
            if let Some(v) = as_str(&value) {
                let (k, t) = decode(&v);
                if !all.iter().any(|(_, text)| text == t) {
                    all.push((k.into(), t.into()));
                }
            }
        }
        all
    }

    /// Keeps candidate `choice` (an index into [`Conflict::candidates`]).
    pub fn resolve(&mut self, id: &str, choice: usize) -> Result<(), Error> {
        let candidates = self.candidates(id);
        let (key, text) = candidates
            .get(choice)
            .ok_or_else(|| Error::NoSuchCandidate(id.to_string(), choice))?;
        self.doc.put(&self.blocks, id, encode(key, text))?;
        self.doc.commit();
        Ok(())
    }

    /// Blocks that one writer removed while another edited them.
    pub fn orphans(&self) -> Vec<Orphan> {
        let listed: HashSet<String> = self.order_ids().into_iter().collect();
        let mut orphans: Vec<Orphan> = self
            .doc
            .keys(&self.blocks)
            .filter(|id| !listed.contains(id))
            .filter_map(|id| {
                let value = self.winner(&id)?;
                let text = decode(&value).1.to_string();
                Some(Orphan { id, text })
            })
            .collect();
        orphans.sort_by(|a, b| a.id.cmp(&b.id));
        orphans
    }

    /// Puts an orphan back at block position `index` (clamped).
    pub fn restore_orphan(&mut self, id: &str, index: usize) -> Result<(), Error> {
        let mut want = self.block_ids();
        want.retain(|x| x != id);
        want.insert(index.min(want.len()), id.to_string());
        self.set_order(&want)?;
        self.doc.commit();
        Ok(())
    }

    /// Drops an orphan for good.
    pub fn discard_orphan(&mut self, id: &str) -> Result<(), Error> {
        self.doc.delete(&self.blocks, id)?;
        self.doc.commit();
        Ok(())
    }
}

/// Longest common subsequence of two key sequences, as index pairs.
/// Block-level three-way merge of song texts: `mine` and `theirs` both
/// derived from `base`. Between blocks unchanged on both sides, a region only
/// one side changed takes that side; a region both changed takes `mine`.
pub(crate) fn merge3(kind: DocKind, base: &str, mine: &str, theirs: &str) -> String {
    let texts = |t: &str| -> Vec<String> { kind.split(t).into_iter().map(|b| b.text).collect() };
    let (b, m, t) = (texts(base), texts(mine), texts(theirs));
    fn refs(v: &[String]) -> Vec<&str> {
        v.iter().map(String::as_str).collect()
    }
    let (br, mr, tr) = (refs(&b), refs(&m), refs(&t));
    let in_mine: HashMap<usize, usize> = lcs(&br, &mr).into_iter().collect();
    let in_theirs: HashMap<usize, usize> = lcs(&br, &tr).into_iter().collect();
    // Base blocks kept by both sides, in order; then an end sentinel.
    let mut anchors: Vec<(usize, usize, usize)> = (0..b.len())
        .filter_map(|i| Some((i, *in_mine.get(&i)?, *in_theirs.get(&i)?)))
        .collect();
    anchors.push((b.len(), m.len(), t.len()));
    let (mut bi, mut mi, mut ti) = (0, 0, 0);
    let mut out: Vec<&str> = Vec::new();
    for (ab, am, at) in anchors {
        let (bc, mc, tc) = (&br[bi..ab], &mr[mi..am], &tr[ti..at]);
        let chunk = if mc == bc { tc } else { mc };
        out.extend_from_slice(chunk);
        if ab < b.len() {
            out.push(br[ab]);
        }
        (bi, mi, ti) = (ab + 1, am + 1, at + 1);
    }
    out.concat()
}

fn lcs(a: &[&str], b: &[&str]) -> Vec<(usize, usize)> {
    let (n, m) = (a.len(), b.len());
    let mut table = vec![vec![0u32; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            table[i][j] = if a[i] == b[j] {
                table[i + 1][j + 1] + 1
            } else {
                table[i + 1][j].max(table[i][j + 1])
            };
        }
    }
    let (mut i, mut j, mut pairs) = (0, 0, Vec::new());
    while i < n && j < m {
        if a[i] == b[j] {
            pairs.push((i, j));
            i += 1;
            j += 1;
        } else if table[i + 1][j] >= table[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    const SONG: &str = "{title: S}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n\
        {start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n{start_of_part: Vo}\n\\ts 4 4\n\
        \\section \"A\"\n:4 C4 C4 C4 C4 |\n\\section \"B\"\n:4 F4 F4 F4 F4 |\n{end_of_part}\n";

    fn song(text: &str) -> SongDoc {
        let mut s = SongDoc::new("w1").unwrap();
        s.import_text(text).unwrap();
        s
    }

    #[test]
    fn round_trip() {
        let s = song(SONG);
        assert_eq!(s.text(), SONG);
        assert!(s.conflicts().is_empty() && s.orphans().is_empty());
        assert_eq!(SongDoc::new("w1").unwrap().text(), "");
    }

    #[test]
    fn edits_keep_ids() {
        let mut s = song(SONG);
        let before = s.block_ids();
        let edited = SONG.replace("[F]b", "[F]b [G]c");
        s.import_text(&edited).unwrap();
        assert_eq!(s.text(), edited);
        assert_eq!(s.block_ids(), before);
    }

    #[test]
    fn rename_keeps_id() {
        let mut s = song(SONG);
        let before = s.block_ids();
        let renamed = SONG.replace("{start_of_chorus: B}", "{start_of_chorus: サビ}");
        s.import_text(&renamed).unwrap();
        assert_eq!(s.text(), renamed);
        assert_eq!(s.block_ids(), before);
    }

    #[test]
    fn add_move_remove() {
        let mut s = song(SONG);
        let ids = s.block_ids();
        // Swap the two chart sections, drop the title, add a bridge.
        let moved = "\n{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n\n\
            {start_of_verse: A}\n[C]a\n{end_of_verse}\n\n{sob: C}\nx\n{eob}\n";
        s.import_text(moved).unwrap();
        assert_eq!(s.text(), moved);
        let now = s.block_ids();
        assert!(now.contains(&ids[2]) && now.contains(&ids[4]));
        assert!(!now.contains(&ids[0]));
        assert!(now.contains(&"chart \"bridge\" \"C\"#0".to_string()));
        // Same id comes back when a removed kind is added again.
        s.import_text(SONG).unwrap();
        assert_eq!(s.text(), SONG);
    }

    #[test]
    fn no_change_no_commit() {
        let mut s = song(SONG);
        let heads = s.doc.get_heads();
        s.import_text(SONG).unwrap();
        assert_eq!(s.doc.get_heads(), heads);
    }

    #[test]
    fn writer_ids() {
        assert!(validate_writer("pc-01_A").is_ok());
        for bad in ["", "a/b", "日本", &"x".repeat(65)] {
            assert!(SongDoc::new(bad).is_err(), "{bad:?}");
        }
    }

    const BASE3: &str = "{title: t}\n\n{sov: A}\na\n{eov}\n\n{soc: B}\nb\n{eoc}\n";

    #[test]
    fn merge3_keeps_both_sides() {
        let mine = BASE3.replace("\na\n", "\na mine\n");
        let theirs = BASE3.replace("\nb\n", "\nb theirs\n");
        let merged = merge3(DocKind::Song, BASE3, &mine, &theirs);
        assert!(merged.contains("a mine") && merged.contains("b theirs"));
        // Both changed one block: mine wins.
        let theirs2 = BASE3.replace("\na\n", "\na theirs\n");
        assert!(merge3(DocKind::Song, BASE3, &mine, &theirs2).contains("a mine"));
        // Theirs added a block, mine edited another.
        let added = format!("{BASE3}\n{{sob: C}}\nc\n{{eob}}\n");
        let merged = merge3(DocKind::Song, BASE3, &mine, &added);
        assert!(merged.contains("a mine") && merged.ends_with("{sob: C}\nc\n{eob}\n"));
        // Theirs removed a block mine left alone.
        let removed = BASE3.replace("{soc: B}\nb\n{eoc}\n", "");
        assert!(!merge3(DocKind::Song, BASE3, &mine, &removed).contains("{soc: B}"));
        assert_eq!(merge3(DocKind::Song, BASE3, BASE3, BASE3), BASE3);
    }

    #[test]
    fn import_edit_does_not_revert_others() {
        let mut doc = SongDoc::new("w").unwrap();
        doc.import_text(BASE3).unwrap();
        // Someone else's change arrives in the document.
        doc.import_text(&BASE3.replace("\nb\n", "\nb other\n"))
            .unwrap();
        // The editor, still on BASE3, edits block A.
        doc.import_edit(BASE3, &BASE3.replace("\na\n", "\na mine\n"))
            .unwrap();
        let text = doc.text();
        assert!(
            text.contains("a mine") && text.contains("b other"),
            "{text}"
        );
    }

    #[test]
    fn lcs_pairs() {
        assert_eq!(lcs(&["a", "b", "c"], &["b", "x", "c"]), [(1, 0), (2, 2)]);
        assert!(lcs(&[], &["a"]).is_empty());
    }
}
