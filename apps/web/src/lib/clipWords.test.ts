import { describe, expect, it } from 'vitest';
import { offBeat, placeText, signedDb } from './clipWords';
import { songToEngine } from './engine/songParts';
import { createTranslate } from './i18n/i18n';
import { parseSong } from './parseSong';

const song = songToEngine(
  parseSong('{time: 6/8}\n{start_of_verse: A}\n[C]a [G]b\n{end_of_verse}\n'),
);
const t = createTranslate('ja');

describe('clipWords (D14)', () => {
  it('says how far off the beat, in beats of the bar', () => {
    // 6/8: a beat is 480 ticks.
    expect(offBeat(song, 480)).toBeUndefined();
    expect(offBeat(song, 480 + 240)).toBe('0.5');
    // Never as if on a beat.
    expect(offBeat(song, 481)).toBe('0.01');
    expect(offBeat(song, 479)).toBe('0.99');
    expect(placeText(song, 480, t)).toBe('1 小節 2 拍目');
    expect(placeText(song, 479.6, t)).toBe('1 小節 2 拍目');
    expect(placeText(song, 2880 + 120, t)).toBe(
      '2 小節 1 拍目から 0.25 拍後ろ',
    );
  });

  it('writes decibels with their sign', () => {
    expect(signedDb(6.3)).toBe('+6.3');
    expect(signedDb(-2)).toBe('−2.0');
    expect(signedDb(-0.04)).toBe('0.0');
  });
});
