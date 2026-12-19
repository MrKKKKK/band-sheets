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

  it("names a setlist's places (#178)", () => {
    expect(conflictPlace(c({ place: 'meta', label: 'title' }))).toBe(
      'セットリストの名前・用途',
    );
    expect(conflictPlace(c({ place: 'song', label: 's1' }))).toBe(
      'セットリストの曲の行',
    );
    expect(conflictPlace(c({ place: 'line' }))).toBe('その他の行');
  });

  it("names a timeline's places (#242)", () => {
    expect(conflictPlace(c({ place: 'track', label: 't1' }))).toBe(
      'トラック t1',
    );
    expect(conflictPlace(c({ place: 'clip', label: 'c1' }))).toBe(
      '音声クリップ c1',
    );
  });
});
