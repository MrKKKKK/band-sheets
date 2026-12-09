import { describe, expect, test } from 'vitest';
import { parseBandset } from './bandset';
import {
  addSetSong,
  entryKey,
  isSetId,
  looksLikeBandset,
  moveSetSong,
  nextLabel,
  entryTempo,
  newSetId,
  newSetText,
  removeSetSong,
  setBandsetMeta,
  setSummary,
  songLine,
  updateSetSong,
} from './setlist';

const SET = [
  '{title: 春ライブ}',
  '{kind: setlist}',
  '',
  '# 1部',
  '{song: a | 夜明け | transpose: -2 | x-own: keep}',
  '{song: b | 帰り道}',
  '# アンコール',
  '{song: c | 星}',
  '',
].join('\n');

const ids = (text: string) => parseBandset(text).songs.map((s) => s.song);

describe('ids', () => {
  test('a set id is set-<uuid>; songs are never one', () => {
    expect(newSetId('1234')).toBe('set-1234');
    expect(isSetId('set-1234')).toBe(true);
    expect(isSetId(crypto.randomUUID())).toBe(false);
    expect(isSetId('drive-abc')).toBe(false);
  });
});

describe('summary', () => {
  test('kind, count and every title', () => {
    expect(setSummary(SET)).toEqual({
      title: '春ライブ',
      summary: 'セットリスト ・ 3 曲',
      parts: '夜明け、帰り道、星',
    });
    expect(setSummary(newSetText())).toMatchObject({
      title: '新しいセットリスト',
      summary: 'セットリスト ・ 0 曲',
    });
    expect(setSummary('{kind: album}\n').title).toBe('無題のセットリスト');
  });

  test('tells a set from a song', () => {
    expect(looksLikeBandset(SET)).toBe(true);
    expect(looksLikeBandset(newSetText())).toBe(true);
    expect(looksLikeBandset('{title: 曲}\n{key: C}\n[C]あ\n')).toBe(false);
  });

  test("a song's key from its list entry", () => {
    const e = (summary: string) => ({
      songId: 's',
      title: '',
      summary,
      parts: '',
    });
    expect(entryKey(e('B♭ ・ ♩=100'))).toBeUndefined();
    expect(entryKey(e('Bb ・ ♩=100'))).toBe('Bb');
    expect(entryKey(e('Am'))).toBe('Am');
    expect(entryKey(e('♩=100 ・ 4/4'))).toBeUndefined();
    expect(entryKey(undefined)).toBeUndefined();
  });
});

describe('words', () => {
  test('the lead into the next song', () => {
    expect(nextLabel(undefined)).toBe('止まって待つ');
    expect(nextLabel({ kind: 'attacca' })).toBe('すぐ続ける');
    expect(nextLabel({ kind: 'gap', seconds: 8 })).toBe('8 秒あける');
    expect(nextLabel({ kind: 'count', beats: 4 })).toBe('4 拍数えてから');
  });
  test("a song's tempo from its list entry", () => {
    const e = {
      songId: 's',
      title: '',
      summary: 'C ・ ♩=96 ・ 4/4',
      parts: '',
    };
    expect(entryTempo(e)).toBe(96);
    expect(entryTempo({ ...e, summary: 'C' })).toBeUndefined();
  });
});

describe('edits keep every other line', () => {
  test('add after the last song, or after the meta of an empty set', () => {
    const added = addSetSong(SET, 'd', '新曲');
    expect(ids(added)).toEqual(['a', 'b', 'c', 'd']);
    expect(added.split('\n')[8]).toBe('{song: d | 新曲}');
    expect(added.endsWith('\n')).toBe(true);
    expect(addSetSong(newSetText(), 'a', 'x')).toBe(
      '{title: 新しいセットリスト}\n{kind: setlist}\n\n{song: a | x}\n',
    );
    expect(addSetSong('', 'a', 'x')).toBe('{song: a | x}\n');
  });

  test('remove and move only touch song lines', () => {
    expect(ids(removeSetSong(SET, 1))).toEqual(['a', 'c']);
    const moved = moveSetSong(SET, 2, 0);
    expect(ids(moved)).toEqual(['c', 'a', 'b']);
    // The comments stay where they were.
    expect(moved.split('\n')[3]).toBe('# 1部');
    expect(moved.split('\n')[6]).toBe('# アンコール');
    expect(moveSetSong(SET, 0, 5)).toBe(SET);
  });

  test('update sets, replaces and removes settings, unknown fields stay', () => {
    let t = updateSetSong(SET, 0, { transpose: 3, tempo: 120 });
    expect(t.split('\n')[4]).toBe(
      '{song: a | 夜明け | transpose: 3 | x-own: keep | tempo: 120}',
    );
    t = updateSetSong(t, 0, {
      transpose: 0,
      next: { kind: 'gap', seconds: 8 },
      memo: 'ゆっくり | {入る}',
    });
    const song = parseBandset(t).songs[0];
    expect(song).toMatchObject({
      tempo: 120,
      next: { kind: 'gap', seconds: 8 },
      memo: 'ゆっくり ｜ ｛入る｝',
    });
    expect(song.transpose).toBeUndefined();
    expect(song.line).toContain('x-own: keep');
    t = updateSetSong(t, 0, {
      tempo: undefined,
      next: { kind: 'count', beats: 4 },
    });
    expect(parseBandset(t).songs[0]).toMatchObject({
      next: { kind: 'count', beats: 4 },
    });
    expect(parseBandset(t).songs[0].tempo).toBeUndefined();
    expect(updateSetSong(SET, 9, { tempo: 90 })).toBe(SET);
  });

  test('a repeated key goes with the first, so it never shows up later', () => {
    const line = '{song: a | x | transpose: -1 | memo: m | transpose: 2}';
    const t = updateSetSong(line, 0, { transpose: 0 });
    expect(t).toBe('{song: a | x | memo: m}');
    expect(parseBandset(t).songs[0].transpose).toBeUndefined();
    expect(updateSetSong(line, 0, { transpose: 3 })).toBe(
      '{song: a | x | transpose: 3 | memo: m}',
    );
  });

  test('CRLF and a BOM are kept', () => {
    const crlf = '﻿' + SET.replace(/\n/g, '\r\n');
    const t = addSetSong(updateSetSong(crlf, 1, { transpose: -1 }), 'd', 'x');
    expect(t.startsWith('﻿')).toBe(true);
    expect(t.replace(/\r\n/g, '')).not.toContain('\n');
    expect(ids(t)).toEqual(['a', 'b', 'c', 'd']);
  });

  test('meta: replace the first, or add before the songs', () => {
    expect(setBandsetMeta(SET, 'title', '秋ライブ').split('\n')[0]).toBe(
      '{title: 秋ライブ}',
    );
    expect(setBandsetMeta(SET, 'kind', 'album').split('\n')[1]).toBe(
      '{kind: album}',
    );
    const t = setBandsetMeta('{title: x}\n{song: a | y}\n', 'kind', 'medley');
    expect(t).toBe('{title: x}\n{kind: medley}\n{song: a | y}\n');
  });

  test('a new line reads back', () => {
    const line = songLine('a', 'x', {
      transpose: -2,
      tempo: 96,
      next: { kind: 'attacca' },
      memo: 'm',
    });
    expect(parseBandset(line).songs[0]).toMatchObject({
      song: 'a',
      title: 'x',
      transpose: -2,
      tempo: 96,
      next: { kind: 'attacca' },
      memo: 'm',
    });
  });
});
