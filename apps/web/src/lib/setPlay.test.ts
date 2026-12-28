import { describe, expect, test } from 'vitest';
import { parseBandset } from './bandset';
import {
  afterOf,
  setPlayContext,
  setTransposeChip,
  skippedText,
} from './setPlay';
import type { SongEntry } from './syncTypes';

const song = (songId: string, title: string, summary = ''): SongEntry => ({
  songId,
  title,
  summary,
  parts: '',
});

const SONGS = [
  song('a', '夜明けのうた', 'Bb ・ ♩=96'),
  song('b', '帰り道', 'Bb ・ ♩=96'),
  song('d', 'きらきら星', 'C'),
];

const TEXT = [
  '{title: 2027 春ライブ}',
  '{kind: setlist}',
  '{song: a | 夜明けのうた | base: latest | next: attacca}',
  '{song: b | 帰り道 | base: latest | transpose: -2 | tempo: 90 | next: gap 8s}',
  '{song: c | 古い夜明け | base: latest}',
  '{song: d | きらきら星 | base: latest | next: count 4}',
  '',
].join('\n');

describe('setPlayContext', () => {
  const set = parseBandset(TEXT);

  test('the song, its neighbours and the missing ones in between', () => {
    const c = setPlayContext(set, SONGS, 2)!;
    expect(c.name).toBe('2027 春ライブ');
    expect(c.kindLabel).toBe('セットリスト');
    expect(c.at).toBe(2);
    expect(c.total).toBe(4);
    expect(c.prev).toEqual({ at: 1, title: '夜明けのうた' });
    expect(c.next).toEqual({ at: 4, title: 'きらきら星' });
    expect(c.nextKey).toBe('C');
    expect(c.skipped).toEqual([{ at: 3, title: '古い夜明け' }]);
    expect(c.transpose).toBe(-2);
    expect(c.tempo).toBe(90);
    expect(c.after).toEqual({ kind: 'card', seconds: 8 });
  });

  test('the first and the last song', () => {
    const first = setPlayContext(set, SONGS, 1)!;
    expect(first.prev).toBeNull();
    expect(first.next).toEqual({ at: 2, title: '帰り道' });
    expect(first.nextKey).toBe('B♭ → A♭');
    expect(first.skipped).toEqual([]);
    expect(first.transpose).toBeUndefined();
    const last = setPlayContext(set, SONGS, 4)!;
    expect(last.prev).toEqual({ at: 2, title: '帰り道' });
    expect(last.next).toBeNull();
    expect(last.nextKey).toBe('');
    expect(last.skipped).toEqual([]);
  });

  test('the jump list says how each song is played', () => {
    const c = setPlayContext(set, SONGS, 2)!;
    expect(c.list.map((i) => [i.at, i.title, i.detail])).toEqual([
      [1, '夜明けのうた', 'B♭'],
      [2, '帰り道', 'いま ・ A♭（−2）'],
      [3, '古い夜明け', '見つかりません'],
      [4, 'きらきら星', 'C'],
    ]);
    expect(c.list.map((i) => i.current)).toEqual([false, true, false, false]);
    expect(c.list.map((i) => i.missing)).toEqual([false, false, true, false]);
  });

  test('no such song', () => {
    expect(setPlayContext(set, SONGS, 5)).toBeNull();
  });
});

describe('words', () => {
  test('what happens at the end', () => {
    expect(afterOf({ kind: 'attacca' })).toEqual({ kind: 'go', countIn: 0 });
    expect(afterOf({ kind: 'count', beats: 4 })).toEqual({
      kind: 'go',
      countIn: 4,
    });
    expect(afterOf({ kind: 'gap', seconds: 8 })).toEqual({
      kind: 'card',
      seconds: 8,
    });
    expect(afterOf(undefined)).toEqual({ kind: 'card', seconds: null });
  });

  test('the skipped songs', () => {
    expect(skippedText([])).toBe('');
    expect(
      skippedText([
        { at: 3, title: '古い夜明け' },
        { at: 4, title: '雨' },
      ]),
    ).toBe('3 曲目「古い夜明け」、4 曲目「雨」は見つからないので飛ばします。');
  });

  test('the transpose chip', () => {
    expect(setTransposeChip('Bb', -2, 'セットリスト')).toBe(
      '移調 −2 ・ キー A♭（セットリスト）',
    );
    expect(setTransposeChip(undefined, 3, 'アルバム')).toBe(
      '移調 +3（アルバム）',
    );
  });
});
