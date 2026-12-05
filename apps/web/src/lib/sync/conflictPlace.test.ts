import { describe, expect, it } from 'vitest';
import { conflictPlace } from './conflictPlace';

const c = (o: object) => ({ id: 'x', candidates: [], ...o }) as never;

describe('conflictPlace', () => {
  it('names where the block is', () => {
    expect(conflictPlace(c({ place: 'meta' }))).toBe('曲の情報');
    expect(conflictPlace(c({ place: 'chart', label: 'サビ' }))).toBe('サビ');
    expect(conflictPlace(c({ place: 'chart', label: '' }))).toBe(
      '名前のないセクション',
    );
    expect(conflictPlace(c({ place: 'section', part: 'Vo', label: 'A' }))).toBe(
      'A（Vo）',
    );
    expect(conflictPlace(c({ place: 'part', part: 'Dr' }))).toBe('パート Dr');
    expect(conflictPlace(c({ place: 'trivia' }))).toBe('その他の行');
  });
});
