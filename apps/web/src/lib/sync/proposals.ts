/**
 * 「本線に提案」 and the inbox (#173): pure helpers for the proposals
 * dialog. The data is the core's (`report::ProposalBlock`, #171).
 */

import { conflictPlace } from './conflictPlace';
import type {
  SyncConflict,
  SyncInboxEntry,
  SyncMyProposal,
  SyncProposalBlock,
  SyncResult,
} from './syncTypes';

/** A verdict as this device remembers having shown it. */
export const verdictKey = (v: SyncResult) => `${v.id}@${v.at}`;

/** The verdicts not shown yet (`seen`: `verdictKey`s). */
export function unseenResults(
  results: SyncResult[],
  seen: string[],
): SyncResult[] {
  const known = new Set(seen);
  return results.filter((v) => !known.has(verdictKey(v)));
}

/** Where a proposed block is, in the user's words. */
export function blockPlace(
  b: Pick<SyncProposalBlock, 'id' | 'place' | 'part' | 'label'>,
): string {
  return conflictPlace({ ...b, candidates: [] });
}

/** What the proposal does to the block. */
export function changeLabel(b: SyncProposalBlock): string {
  switch (b.kind) {
    case 'added':
      return '追加';
    case 'removed':
      return '削除';
    case 'changed':
      return '変更';
    case 'reordered':
      return '並べ替え';
  }
}

/**
 * The block as a 案A/案B pair for the comparison cards: the proposed text
 * first, the mainline's second. A side without text (a new block, a
 * removal) is empty, so all of the other side shows as changed.
 */
export function asPair(b: SyncProposalBlock): SyncConflict {
  return {
    id: b.id,
    place: b.place,
    part: b.part,
    label: b.label,
    candidates: [b.proposed ?? '', b.mainline ?? ''],
  };
}

export type MyProposalStatus =
  'unsent' | 'sent' | 'changedSinceSent' | 'declined';

/** The status chip of one of my blocks. */
export function myStatus(p: SyncMyProposal): MyProposalStatus {
  if (p.state === 'sent' && p.verdict?.decision === 'declined')
    return 'declined';
  return p.state;
}

export const MY_STATUS_LABEL: Record<MyProposalStatus, string> = {
  unsent: '未送信',
  sent: '送信済み（返事待ち）',
  changedSinceSent: '送ったあとに変更あり',
  declined: '見送られました',
};

/** `at` (ms) as 「12/08 22:14」. */
export function formatAt(at: number): string {
  if (!at) return '';
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Whether a writer is an AI draft's layer (`<device>.ai-<n>`, #218). */
export const isAiWriter = (writer: string) => /\.ai-[1-9]\d*$/.test(writer);

/** Who a layer is, until devices have names here. */
export const writerLabel = (writer: string) =>
  isAiWriter(writer)
    ? 'AI'
    : writer.startsWith('d')
      ? `デスクトップ（${writer}）`
      : `端末（${writer}）`;

/**
 * The heading of one layer's proposal: 「端末（w…）からの提案」, or for an AI
 * draft 「AI の下書き「サビ 案1」（claude-code）」.
 */
export function proposalTitle(entry: SyncInboxEntry): string {
  if (!isAiWriter(entry.writer))
    return `${writerLabel(entry.writer)}からの提案`;
  const title = entry.draft?.title ? `「${entry.draft.title}」` : '';
  const client = entry.draft?.client ? `（${entry.draft.client}）` : '';
  return `AI の下書き${title}${client}`;
}
