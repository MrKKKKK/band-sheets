//! What the editor is told about a project, as the JSON the web app's
//! Worker (crates/core-wasm) and the desktop app's commands (apps/desktop)
//! both send (issue #156): the TS side reads one shape
//! (apps/web/src/lib/sync/syncTypes.ts).

use serde::Serialize;

use crate::blocks::{BlockKind, split};
use crate::project::{MainlineWriter, Project};
use crate::song_doc::{Conflict, SongDoc};
use crate::store::ProjectStore;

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
    /// Layers with changes the mainline does not have (the inbox), counted
    /// on a mainline device only.
    pub proposals: usize,
    /// 「新しい本線あり」: my pinned base is behind the mainline.
    pub has_newer_mainline: bool,
    pub mainline_writers: Vec<MainlineWriter>,
}

impl SongSummary {
    pub fn of<S: ProjectStore>(project: &mut Project<S>) -> Self {
        let is_mainline = project.is_mainline();
        let mine = project.device().to_string();
        let proposals = if is_mainline {
            project
                .layers()
                .into_iter()
                .filter(|w| *w != mine)
                .filter(|w| {
                    project
                        .proposal_changes(w)
                        .is_ok_and(|changes| !changes.is_empty())
                })
                .count()
        } else {
            0
        };
        Self {
            is_mainline,
            conflicts: project.view().conflicts().len(),
            proposals,
            has_newer_mainline: project.has_newer_mainline(),
            mainline_writers: project.mainline_writers(),
        }
    }
}

/// `SyncConflict`: a block with 案A/案B, with where it is in the song (the
/// first candidate's kind) for the editor's notice.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewConflict {
    pub id: String,
    /// `meta` / `chart` / `section` / `part` / `end` / `trivia`.
    pub place: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub candidates: Vec<String>,
}

impl ViewConflict {
    pub fn of(c: &Conflict) -> Self {
        let kind = c
            .candidates
            .first()
            .and_then(|t| split(t).into_iter().next())
            .map(|b| b.kind)
            .unwrap_or(BlockKind::Trivia);
        let (place, part, label) = match kind {
            BlockKind::Trivia => ("trivia", None, None),
            BlockKind::Meta { .. } => ("meta", None, None),
            BlockKind::Chart { label, .. } => ("chart", None, Some(label)),
            BlockKind::PartPreamble { part } => ("part", Some(part), None),
            BlockKind::PartSection { part, label } => ("section", Some(part), Some(label)),
            BlockKind::PartEnd { part } => ("end", Some(part), None),
        };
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
        doc.conflicts().iter().map(Self::of).collect()
    }
}
