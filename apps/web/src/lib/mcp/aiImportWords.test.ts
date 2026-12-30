import { describe, expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import type { AiImportAsk, AiImportState } from './aiImport';
import {
  countWords,
  fileGroups,
  leftWords,
  placeWords,
  resultWords,
  shortFolder,
  trackWords,
} from './aiImportWords';

const t = createTranslate('ja');

const asking = (
  ask: Partial<AiImportAsk>,
  trackName: string | null = null,
): Extract<AiImportState, { phase: 'asking' }> => ({
  phase: 'asking',
  ask: {
    id: 1,
    client: 'ai',
    song: 's1',
    songTitle: '曲',
    files: [{ name: 'a.wav', folder: 'C:\\' }],
    section: null,
    occurrence: 1,
    bar: 1,
    beat: 1,
    track: null,
    title: '歌',
    allowed: false,
    ...ask,
  },
  place: { bar: 33, beat: ask.beat ?? 1 },
  trackName,
  until: 0,
});

describe('the words of the card', () => {
  it('tells the place from the section and from the song', () => {
    const words = (ask: Partial<AiImportAsk>) => placeWords(asking(ask), t);
    expect(words({})).toBe('曲の 33 小節目');
    expect(words({ beat: 3 })).toBe('曲の 33 小節目の 3 拍目');
    expect(words({ section: 'サビ' })).toBe(
      '「サビ」の 1 小節目（曲の 33 小節目）',
    );
    expect(words({ section: 'サビ', occurrence: 2, bar: 2, beat: 3 })).toBe(
      '「サビ」（2 回目）の 2 小節目の 3 拍目（曲の 33 小節目）',
    );
  });

  it('tells the track', () => {
    const files = [1, 2].map((n) => ({ name: `${n}.wav`, folder: 'C:\\' }));
    expect(trackWords(asking({}), t)).toBe('新しいトラック');
    expect(trackWords(asking({ files }), t)).toBe(
      '新しいトラック 2 本（頭をそろえる）',
    );
    expect(trackWords(asking({}, '歌'), t)).toBe('音声トラック「歌」');
  });

  it('groups the files by folder, and shows the first ones', () => {
    const files = ['a1', 'b1', 'a2', 'c1', 'a3'].map((s) => ({
      folder: s[0],
      name: s,
    }));
    expect(fileGroups(files)).toEqual([
      { folder: 'a', names: ['a1', 'a2', 'a3'] },
      { folder: 'b', names: ['b1'] },
      { folder: 'c', names: ['c1'] },
    ]);
    expect(fileGroups(files, 2)).toEqual([
      { folder: 'a', names: ['a1', 'a2'] },
    ]);
  });

  it('takes the middle out of a long folder', () => {
    const short = 'C:\\Users\\me\\Music';
    expect(shortFolder(short)).toBe(short);
    const long = `D:\\受け取り\\${'とても長い名前の'.repeat(6)}\\夜の坂道_stems_v2`;
    const out = shortFolder(long);
    expect(out).toMatch(/^D:\\受け取り.*…/);
    expect(out).toMatch(/夜の坂道_stems_v2$/);
    expect(out.length).toBeLessThan(long.length);
  });

  it('counts down and counts files', () => {
    expect([leftWords(581_000), leftWords(400), leftWords(-5)]).toEqual([
      '9:41',
      '0:01',
      '0:00',
    ]);
    expect([countWords(9, t), countWords(24, t)]).toEqual(['9 つ', '24 個']);
  });

  it('says why a file was left out', () => {
    const file = { name: 'a.wav', message: '', damage: null };
    expect(resultWords({ ...file, reason: null }, t)).toBe('入りました');
    expect(resultWords({ ...file, reason: 'empty' }, t)).toBe('中身が空です。');
    expect(
      resultWords({ ...file, reason: 'damaged', damage: { cutAt: 133 } }, t),
    ).toBe(
      '2:13 で途切れています。その先はありません。壊れたファイルは入れません。',
    );
  });
});
