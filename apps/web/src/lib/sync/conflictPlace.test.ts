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

  it('names an insert line by its id (D7-3)', () => {
    expect(conflictPlace(c({ place: 'insert', label: 'i1' }))).toBe(
      'インサート i1',
    );
  });

  it("names a mix line's channel (D7-1)", () => {
    const mix = (label: string) => conflictPlace(c({ place: 'mix', label }));
    expect(mix('master')).toBe('MIX（マスター）');
    expect(mix('track:rv')).toBe('MIX（トラック rv）');
    expect(mix('chart:chords')).toBe('MIX（コード譜のコード）');
    expect(mix('chart:bass')).toBe('MIX（コード譜のベース）');
    expect(mix('part:ギター%7C2')).toBe('MIX（パート ギター|2）');
  });
});

describe('an order item (#269)', () => {
  it('names the order it changes', () => {
    const order = (label: string, part?: string) =>
      conflictPlace(c({ place: 'order', label, part }));
    expect(order('form')).toBe('曲の構成（セクションの順番）');
    expect(order('parts')).toBe('パートの並び');
    expect(order('part', 'Vo')).toBe('パート Vo のセクションの順番');
    expect(order('part', '')).toBe('パートのセクションの順番');
    expect(order('tracks')).toBe('トラックの並び');
    expect(order('inserts', 'master')).toBe('インサートの順番（マスター）');
    expect(order('inserts', 'track:a1')).toBe(
      'インサートの順番（トラック a1）',
    );
    expect(order('songs')).toBe('セットリストの曲順');
  });
});
