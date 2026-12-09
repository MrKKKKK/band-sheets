import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { bandsetMeta, parseBandset } from './bandset';

const FIXTURES = path.join(
  import.meta.dirname,
  '../../../../crates/core/tests/fixtures',
);
const fixture = (name: string) =>
  readFileSync(path.join(FIXTURES, name), 'utf8');

describe('parseBandset', () => {
  test('a setlist', () => {
    const set = parseBandset(fixture('setlist.bandset'));
    expect(bandsetMeta(set, 'title')).toBe('2027 春ライブ');
    expect(bandsetMeta(set, 'kind')).toBe('setlist');
    expect(bandsetMeta(set, 'venue')).toBe('');
    expect(set.other).toEqual(['# 1部', '# アンコール']);
    const [first, second, third] = set.songs;
    expect(first).toMatchObject({
      song: 'a1b2c3',
      title: '夜明けの歌',
      base: 'latest',
      transpose: -2,
      tempo: 96,
      next: { kind: 'attacca' },
    });
    expect(second.base).toHaveLength(2);
    expect(second.next).toEqual({ kind: 'gap', seconds: 8 });
    expect(third).toMatchObject({
      song: 'a1b2c3',
      transpose: 0,
      next: { kind: 'count', beats: 4 },
      memo: 'ゆっくり入る',
    });
  });

  test('values that do not read are left out, the line is kept', () => {
    const set = parseBandset(fixture('parent-edge.bandset'));
    expect(bandsetMeta(set, 'title')).toBe('端のケース');
    expect(bandsetMeta(set, 'kind')).toBe('medley');
    const [upper, packed, again] = set.songs;
    expect(upper).toEqual({
      song: 's-1',
      title: '大文字',
      base: 'latest',
      transpose: 3,
      memo: 'a: b',
      line: '{SONG:  s-1 |  大文字  | tempo: fast | transpose: +3 | next: gap | memo: a: b }',
    });
    expect(packed).toMatchObject({
      song: 's_2',
      title: '詰めた',
      base: 'latest',
      next: { kind: 'count', beats: 2 },
    });
    expect(again).toMatchObject({ song: 's-1', title: '二回目' });
  });

  test('settings: first of each key, ranges, pinned heads', () => {
    const head = 'a'.repeat(64);
    const [song] = parseBandset(
      `{song: x | X | transpose: 13 | transpose: 2 | tempo: 0 | base: ${head}, ${head} | next: gap 1.5}\n`,
    ).songs;
    // The first transpose is out of range, so none is taken.
    expect(song.transpose).toBeUndefined();
    expect(song.tempo).toBeUndefined();
    expect(song.base).toEqual([head, head]);
    expect(song.next).toEqual({ kind: 'gap', seconds: 1.5 });
    const [short] = parseBandset('{song: y | Y | base: abc}').songs;
    expect(short.base).toBe('latest');
    expect(parseBandset('{song: z}').songs[0].title).toBe('');
  });
});
