import { describe, expect, it } from 'vitest';
import { bassKey, chordKeys, chordTones } from './chordTones';

const iv = (s: string) => chordTones(s)?.intervals;

describe('chordTones', () => {
  it('reads roots and triads', () => {
    expect(chordTones('C')).toEqual({ root: 0, bass: 0, intervals: [0, 4, 7] });
    expect(chordTones('F#m')?.root).toBe(6);
    expect(iv('F#m')).toEqual([0, 3, 7]);
    expect(chordTones('B♭')?.root).toBe(10);
    expect(chordTones('Bb')?.root).toBe(10);
    expect(iv('Cdim')).toEqual([0, 3, 6]);
    expect(iv('Caug')).toEqual([0, 4, 8]);
    expect(iv('C+')).toEqual([0, 4, 8]);
    expect(iv('Csus4')).toEqual([0, 5, 7]);
    expect(iv('Csus2')).toEqual([0, 2, 7]);
    expect(iv('C5')).toEqual([0, 7]);
  });

  it('reads sevenths, sixths and tensions', () => {
    expect(iv('C7')).toEqual([0, 4, 7, 10]);
    expect(iv('CM7')).toEqual([0, 4, 7, 11]);
    expect(iv('Cmaj7')).toEqual([0, 4, 7, 11]);
    expect(iv('Cm7')).toEqual([0, 3, 7, 10]);
    expect(iv('Cm7-5')).toEqual([0, 3, 6, 10]);
    expect(iv('Cm7b5')).toEqual([0, 3, 6, 10]);
    expect(iv('Cdim7')).toEqual([0, 3, 6, 9]);
    expect(iv('CmM7')).toEqual([0, 3, 7, 11]);
    expect(iv('Cm(maj7)')).toEqual([0, 3, 7, 11]);
    expect(iv('CmM7(9)')).toEqual([0, 3, 7, 11, 14]);
    expect(iv('C6')).toEqual([0, 4, 7, 9]);
    expect(iv('Cm6')).toEqual([0, 3, 7, 9]);
    expect(iv('C9')).toEqual([0, 4, 7, 10, 14]);
    expect(iv('Cadd9')).toEqual([0, 4, 7, 14]);
    expect(iv('C7sus4')).toEqual([0, 5, 7, 10]);
    expect(iv('C7(9,13)')).toEqual([0, 4, 7, 10, 14, 21]);
    expect(iv('C7(b9)')).toEqual([0, 4, 7, 10, 13]);
  });

  it('reads a slash bass', () => {
    expect(chordTones('C/E')).toEqual({
      root: 0,
      bass: 4,
      intervals: [0, 4, 7],
    });
    expect(chordTones('Am7/G')?.bass).toBe(7);
  });

  it('leaves what it does not know silent', () => {
    for (const s of ['N.C.', '', 'H', 'Cxyz', 'C7(q)', '|', '-']) {
      expect(chordTones(s), s).toBeNull();
    }
  });

  it('places the keys', () => {
    expect(chordKeys(chordTones('C')!)).toEqual([48, 52, 55]);
    expect(chordKeys(chordTones('Am')!)).toEqual([57, 60, 64]);
    expect(bassKey(chordTones('C')!)).toBe(36);
    expect(bassKey(chordTones('E')!)).toBe(28);
    expect(bassKey(chordTones('D#')!)).toBe(39);
    expect(bassKey(chordTones('C/G')!)).toBe(31);
  });
});
