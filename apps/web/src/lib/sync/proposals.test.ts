import { describe, expect, it } from 'vitest';
import {
  asPair,
  blockPlace,
  changeLabel,
  formatAt,
  isAiWriter,
  myStatus,
  proposalTitle,
  unseenResults,
  verdictKey,
  writerLabel,
} from './proposals';
import type { SyncMyProposal, SyncResult } from './syncTypes';

const verdict = (id: string, at: number): SyncResult => ({
  id,
  place: 'chart',
  decision: 'declined',
  message: null,
  by: 'p',
  at,
});

const block: SyncMyProposal = {
  id: 'b1',
  kind: 'changed',
  place: 'section',
  part: 'Dr',
  label: 'サビ',
  mainline: 'old',
  proposed: 'new',
  state: 'sent',
};

describe('proposals helpers', () => {
  it('finds the verdicts not shown yet (a new verdict on the same block counts)', () => {
    const seen = [verdictKey(verdict('a', 1))];
    expect(
      unseenResults([verdict('a', 1), verdict('a', 2), verdict('b', 1)], seen),
    ).toEqual([verdict('a', 2), verdict('b', 1)]);
  });

  it('says where a block is and what the proposal does', () => {
    expect(blockPlace(block)).toBe('サビ（Dr）');
    expect(changeLabel(block)).toBe('変更');
    expect(changeLabel({ ...block, kind: 'removed' })).toBe('削除');
  });

  it('pairs both texts for the cards, proposal first', () => {
    expect(asPair(block).candidates).toEqual(['new', 'old']);
    expect(
      asPair({ ...block, kind: 'added', mainline: null }).candidates,
    ).toEqual(['new', '']);
  });

  it('shows a declined block as declined', () => {
    expect(myStatus(block)).toBe('sent');
    expect(myStatus({ ...block, verdict: verdict('b1', 1) })).toBe('declined');
    expect(myStatus({ ...block, state: 'changedSinceSent' })).toBe(
      'changedSinceSent',
    );
  });

  it('formats a time', () => {
    expect(formatAt(0)).toBe('');
    expect(formatAt(new Date(2026, 11, 8, 22, 4).getTime())).toBe(
      '12/08 22:04',
    );
  });
});

describe('AI drafts (#218)', () => {
  it('names an AI draft by its title and client', () => {
    expect(isAiWriter('dabc.ai-2')).toBe(true);
    expect(isAiWriter('dabc')).toBe(false);
    expect(isAiWriter('dabc.ai-0')).toBe(false);
    expect(writerLabel('dabc.ai-2')).toBe('AI');
    expect(
      proposalTitle({
        writer: 'dabc.ai-2',
        blocks: [],
        draft: { title: 'サビ 案1', client: 'claude-code', at: 1 },
      }),
    ).toBe('AI の下書き「サビ 案1」（claude-code）');
    expect(proposalTitle({ writer: 'dabc.ai-1', blocks: [] })).toBe(
      'AI の下書き',
    );
    expect(proposalTitle({ writer: 'wabc', blocks: [] })).toBe(
      '端末（wabc）からの提案',
    );
  });
});
