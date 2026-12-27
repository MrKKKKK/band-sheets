//! What the editor is told about a project, as the JSON the web app's
//! Worker (crates/core-wasm) and the desktop app's commands (apps/desktop)
//! both send (issue #156): the TS side reads one shape
//! (apps/web/src/lib/sync/syncTypes.ts).

use serde::Serialize;

use crate::blocks::BlockKind;
use crate::order;
use crate::project::{ChangeKind, DraftInfo, MainlineWriter, Project, SendState, Verdict};
use crate::song_doc::{Conflict, SongDoc};
use crate::store::ProjectStore;
use crate::syntax::section_header_label;
use crate::{DocKind, Error};

/// `SyncStatus`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub device: String,
    pub is_mainline: bool,
    pub has_newer_mainline: bool,
    pub needs_save: bool,
    pub layers: Vec<String>,
    pub mainline_writers: Vec<MainlineWriter>,
    /// A rough sketch (#175), not on the song list yet.
    pub is_sketch: bool,
}

impl Status {
    pub fn of<S: ProjectStore>(project: &mut Project<S>) -> Self {
        Self {
            device: project.device().to_string(),
            is_mainline: project.is_mainline(),
            has_newer_mainline: project.has_newer_mainline(),
            needs_save: project.needs_save(),
            layers: project.layers(),
            mainline_writers: project.mainline_writers(),
            is_sketch: project.is_sketch(),
        }
    }
}

/// One song in the desktop's song list (issue #156 C): this device's
/// standing and what needs a look.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SongSummary {
    /// 「本線を書ける」 (else 「提案だけ送れる」).
    pub is_mainline: bool,
    /// Blocks with 案A/案B in my view.
    pub conflicts: usize,
    /// Layers with blocks waiting in the inbox (sent, not decided yet:
    /// #171), counted on a mainline device only.
    pub proposals: usize,
    /// 「新しい本線あり」: my pinned base is behind the mainline.
    pub has_newer_mainline: bool,
    pub mainline_writers: Vec<MainlineWriter>,
    /// A rough sketch (#175): shown apart from the songs.
    pub sketch: bool,
}

impl SongSummary {
    pub fn of<S: ProjectStore>(project: &mut Project<S>) -> Self {
        let is_mainline = project.is_mainline();
        let proposals = if is_mainline {
            project.inbox().map_or(0, |inbox| inbox.len())
        } else {
            0
        };
        Self {
            is_mainline,
            conflicts: project.view().conflicts().len(),
            proposals,
            has_newer_mainline: project.has_newer_mainline(),
            mainline_writers: project.mainline_writers(),
            sketch: project.is_sketch(),
        }
    }
}

/// `SyncConflict`: a block with 案A/案B, with where it is in the song (the
/// first candidate's kind) for the editor's notice.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewConflict {
    pub id: String,
    /// `meta` / `chart` / `section` / `part` / `end` / `trivia`; in a
    /// parent project `meta` (label: the name) / `song` (label: the song
    /// id) / `line` / `trivia`.
    pub place: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub candidates: Vec<String>,
}

/// Where a block's text is in the song: `(place, part, label)`.
fn place_of(doc: DocKind, text: Option<&str>) -> (&'static str, Option<String>, Option<String>) {
    let kind = text
        .and_then(|t| doc.split(t).into_iter().next())
        .map(|b| b.kind)
        .unwrap_or(BlockKind::Trivia);
    match kind {
        BlockKind::Trivia => ("trivia", None, None),
        BlockKind::Meta { .. } => ("meta", None, None),
        BlockKind::Chart { label, .. } => ("chart", None, Some(label)),
        BlockKind::PartPreamble { part } => ("part", Some(part), None),
        BlockKind::PartSection { part, label } => ("section", Some(part), Some(label)),
        BlockKind::PartEnd { part } => ("end", Some(part), None),
        BlockKind::Track { id } => ("track", None, Some(id)),
        BlockKind::Clip { id } => ("clip", None, Some(id)),
        BlockKind::Mix { channel } => ("mix", None, Some(channel)),
        BlockKind::Insert { id } => ("insert", None, Some(id)),
        BlockKind::SetMeta { name } => ("meta", None, Some(name)),
        BlockKind::SetSong { song } => ("song", None, Some(song)),
        BlockKind::SetLine => ("line", None, None),
    }
}

impl ViewConflict {
    /// `c` of a document of `kind`.
    pub fn of(c: &Conflict, kind: DocKind) -> Self {
        let (place, part, label) = place_of(kind, c.candidates.first().map(String::as_str));
        Self {
            id: c.id.clone(),
            place,
            part,
            label,
            candidates: c.candidates.clone(),
        }
    }

    /// `doc`'s 案A/案B blocks, in song order.
    pub fn all(doc: &SongDoc) -> Vec<Self> {
        doc.conflicts()
            .iter()
            .map(|c| Self::of(c, doc.kind()))
            .collect()
    }
}

/// `SyncProposalBlock` (#173): a block a layer changes against the latest
/// mainline, with both texts and where it is, for the inbox screen.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalBlock {
    pub id: String,
    pub kind: ChangeKind,
    pub place: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The mainline's text (`None`: the block is new).
    pub mainline: Option<String>,
    /// The proposed text (`None`: a removal).
    pub proposed: Option<String>,
    /// An order item (`kind` `reordered`, `place` `order`): the group's
    /// blocks both have, by name, in the mainline's order and in the
    /// proposed one. `mainline` / `proposed` hold the same names, one a
    /// line.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mainline_order: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed_order: Option<Vec<String>>,
}

/// `SyncInboxEntry`: one layer's blocks waiting for a decision.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxView {
    pub writer: String,
    pub blocks: Vec<ProposalBlock>,
    /// An AI draft's title and client (#218: writer `<device>.ai-<n>`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft: Option<DraftInfo>,
}

/// `SyncMyProposal`: one block of my layer, sent or not, with the verdict.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MyProposalView {
    #[serde(flatten)]
    pub block: ProposalBlock,
    pub state: SendState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<Verdict>,
}

/// Where an order item is: `("order", part or channel, group)`, the group
/// being `form` / `parts` / `part` / `tracks` / `inserts` / `songs`. A
/// part's name is read from the first of `docs` that has it.
fn order_place(
    docs: &[&SongDoc],
    id: &str,
) -> Option<(&'static str, Option<String>, Option<String>)> {
    let group = order::group_of_item(id)?;
    let (name, rest) = group.split_once(':').unwrap_or((group, ""));
    let part = match name {
        "part" => docs
            .iter()
            .find_map(|d| text_of(d, rest).and_then(|t| place_of(d.kind(), Some(&t)).1)),
        "inserts" => Some(rest.to_string()),
        _ => None,
    };
    Some(("order", part, Some(name.to_string())))
}

fn text_of(doc: &SongDoc, id: &str) -> Option<String> {
    doc.entries()
        .into_iter()
        .find(|(m, _, _)| m == id)
        .map(|(_, _, text)| text)
}

/// A block's name in an order item: its label, else its part, else its id.
/// A part's section is read by its `\\section` line (on its own, the
/// splitter would take it for an unnamed chart section).
fn name_of(doc: &SongDoc, id: &str) -> String {
    let text = text_of(doc, id);
    let is_section = doc
        .entries()
        .iter()
        .any(|(m, key, _)| m == id && key.starts_with("section "));
    if is_section {
        let label = text
            .as_deref()
            .and_then(|t| t.lines().find_map(section_header_label));
        return label
            .filter(|l| !l.is_empty())
            .unwrap_or_else(|| id.to_string());
    }
    let (_, part, label) = place_of(doc.kind(), text.as_deref());
    label
        .filter(|l| !l.is_empty())
        .or(part.filter(|p| !p.is_empty()))
        .unwrap_or_else(|| id.to_string())
}

fn order_block<S: ProjectStore>(project: &Project<S>, id: &str, proposed: &str) -> ProposalBlock {
    let main = project.mainline();
    let (place, part, label) = order_place(&[main], id).unwrap_or(("order", None, None));
    let proposed_seq = order::item_seq(proposed);
    let main_seq = order::group_of_item(id)
        .and_then(|g| order::sequences(&main.entries()).remove(g))
        .unwrap_or_default();
    let (_, main_seq) = order::common(&proposed_seq, &main_seq);
    let names = |seq: &[String]| -> Vec<String> { seq.iter().map(|i| name_of(main, i)).collect() };
    let (mainline_order, proposed_order) = (names(&main_seq), names(&proposed_seq));
    ProposalBlock {
        id: id.to_string(),
        kind: ChangeKind::Reordered,
        place,
        part,
        label,
        mainline: Some(mainline_order.join("\n")),
        proposed: Some(proposed_order.join("\n")),
        mainline_order: Some(mainline_order),
        proposed_order: Some(proposed_order),
    }
}

fn block_of<S: ProjectStore>(
    project: &Project<S>,
    id: &str,
    kind: ChangeKind,
    proposed: Option<String>,
) -> ProposalBlock {
    if kind == ChangeKind::Reordered {
        return order_block(project, id, proposed.as_deref().unwrap_or_default());
    }
    let mainline = project
        .mainline()
        .entries()
        .into_iter()
        .find(|(m, _, _)| m == id)
        .map(|(_, _, text)| text);
    let (place, part, label) =
        place_of(project.kind(), proposed.as_deref().or(mainline.as_deref()));
    ProposalBlock {
        id: id.to_string(),
        kind,
        place,
        part,
        label,
        mainline,
        proposed,
        mainline_order: None,
        proposed_order: None,
    }
}

/// The inbox with both texts of each block.
pub fn inbox<S: ProjectStore>(project: &mut Project<S>) -> Result<Vec<InboxView>, Error> {
    let inbox = project.inbox()?;
    Ok(inbox
        .into_iter()
        .map(|entry| InboxView {
            blocks: entry
                .changes
                .into_iter()
                .map(|c| block_of(project, &c.id, c.kind, c.text))
                .collect(),
            draft: project.draft_info(&entry.writer),
            writer: entry.writer,
        })
        .collect())
}

/// My layer's blocks with both texts, their state and verdict.
pub fn my_proposals<S: ProjectStore>(
    project: &mut Project<S>,
) -> Result<Vec<MyProposalView>, Error> {
    let mine = project.my_proposals()?;
    Ok(mine
        .into_iter()
        .map(|p| MyProposalView {
            block: block_of(project, &p.change.id, p.change.kind, p.change.text),
            state: p.state,
            verdict: p.verdict,
        })
        .collect())
}

/// `SyncResult`: a verdict on a block I sent, with where the block is.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultView {
    #[serde(flatten)]
    pub verdict: Verdict,
    pub place: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// The verdicts on what I sent, each with its block's place (from my view,
/// else the mainline: an adopted block is no longer one of my proposals).
pub fn my_results<S: ProjectStore>(project: &mut Project<S>) -> Vec<ResultView> {
    let results = project.my_results();
    results
        .into_iter()
        .map(|verdict| {
            let text = text_of(project.view(), &verdict.id)
                .or_else(|| text_of(project.mainline(), &verdict.id));
            let (place, part, label) =
                order_place(&[project.mainline(), project.view()], &verdict.id)
                    .unwrap_or_else(|| place_of(project.kind(), text.as_deref()));
            ResultView {
                verdict,
                place,
                part,
                label,
            }
        })
        .collect()
}
