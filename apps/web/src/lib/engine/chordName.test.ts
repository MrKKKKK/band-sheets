import { describe, expect, it } from 'vitest';
import { chordName, degreeOf, showChord } from './chordName';
import { chordKeys, chordTones } from './chordTones';

const name = (...keys: number[]) => chordName(keys)?.symbol ?? null;
const [C, Db, D, Eb, E, F, Gb, G, , A, Bb, B] = Array.from(
  { length: 12 },
  (_, i) => 60 + i,
);
const low = (key: number) => key - 24;

describe('chordName', () => {
  it('names the triads and the sevenths', () => {
    expect(name(C, E, G)).toBe('C');
    expect(name(A, C + 12, E + 12)).toBe('Am');
    expect(name(C, E, G, B)).toBe('C△7');
    expect(name(C, Eb, G, B)).toBe('Cm△7');
    expect(name(D, F, A, C + 12)).toBe('Dm7');
    expect(name(B, D + 12, F + 12, A + 12)).toBe('Bm7-5');
    expect(name(C, F, G)).toBe('Csus4');
    expect(name(C, D, G)).toBe('Csus2');
    expect(name(G, C + 12, D + 12)).toBe('Gsus4');
    // The same key in several octaves, in any order.
    expect(name(G, C, E + 12, E, low(C))).toBe('C');
  });

  it('writes another bass after a slash', () => {
    expect(name(E, G, C + 12)).toBe('C/E');
    expect(name(low(Bb), C, E, G)).toBe('C7/Bb');
    expect(chordName([E, G, C + 12])).toEqual({
      symbol: 'C/E',
      root: 0,
      bass: E,
    });
    // One that is not in the chord.
    expect(name(low(G), F, A, C + 12)).toBe('F/G');
    expect(name(low(D), F, G, Bb)).toBe('Gm7/D');
  });

  it('keeps a chord with tensions over one of its own notes', () => {
    expect(name(low(E), G, Bb, C + 12, Eb + 12)).toBe('C7(#9)/E');
    expect(name(low(Bb), C, E, G, A)).toBe('C7(13)/Bb');
    // Both thirds.
    expect(name(low(Eb), C, E, G)).toBeNull();
    expect(name(low(E), C, Eb, G)).toBeNull();
  });

  it('lets the bass choose between two names', () => {
    expect(name(C, E, G, A)).toBe('C6');
    expect(name(low(A), C, E, G)).toBe('Am7');
    expect(name(low(E), C, G, A)).toBe('Am7/E');
    expect(name(C, Eb, G, A)).toBe('Cm6');
    expect(name(low(A), C, Eb, G)).toBe('Am7-5');
    for (const [bass, root] of [
      [C, 'C'],
      [Eb, 'Eb'],
      [Gb, 'F#'],
      [A, 'A'],
    ] as const)
      expect(name(low(bass), C, Eb, Gb, A)).toBe(`${root}dim7`);
  });

  it('reads chords without their fifth', () => {
    expect(name(C, E, Bb)).toBe('C7');
    expect(name(C, Eb, Bb)).toBe('Cm7');
    expect(name(C, E, B)).toBe('C△7');
    expect(name(low(C), E, Bb, D + 12)).toBe('C9');
    expect(name(low(C), E, Bb, Db + 12)).toBe('C7(b9)');
    expect(name(low(C), E, A, Bb)).toBe('C7(13)');
    expect(name(low(C), E, A, B)).toBe('C△7(13)');
    expect(name(low(C), Eb, F, Bb)).toBe('Cm7(11)');
    // A whole chord comes first.
    expect(name(C, E, A)).toBe('Am/C');
  });

  it('names no two notes but a power chord', () => {
    expect(name(C, G)).toBe('C5');
    expect(name(C, G, C + 12)).toBe('C5');
    expect(name(C, E)).toBeNull();
    // C7 or F#7: the root is missing.
    expect(name(E, Bb)).toBeNull();
    expect(name(G, C + 12)).toBeNull();
    expect(name(C)).toBeNull();
    expect(name()).toBeNull();
  });

  it('does not guess', () => {
    expect(name(C, Db, D)).toBeNull();
    expect(name(C, D, E)).toBeNull();
    expect(name(D, E, F)).toBeNull();
    expect(name(D, E, C + 12)).toBeNull();
    expect(name(C, D, E, F, G, A, B)).toBeNull();
    expect(name(C, E, F, Gb, B)).toBeNull();
  });

  it('comes back to a name of the same keys for every chord written', () => {
    const qualities =
      ' m dim aug sus2 sus4 6 m6 7 M7 maj7 m7 mM7 m7-5 m7b5 dim7 7sus4 69 add9 madd9 9 m9 M9 △9 11 m11 13 m13 7(b9) 7(#9) 7(#11) 7(b13) 7(13) M7(#11) M7(13) 7(9,13) 7+5 7-5 M7(9) m7(9) 6(9)'.split(
        ' ',
      );
    const pcs = (keys: number[]) =>
      [...new Set(keys.map((k) => k % 12))].sort((a, b) => a - b);
    for (const root of ['C', 'F#', 'Bb'])
      for (const q of qualities) {
        const tones = chordTones(root + q)!;
        const keys = chordKeys(tones);
        const found = chordName(keys);
        expect(found, root + q).not.toBeNull();
        const back = chordTones(found!.symbol)!;
        expect(pcs(chordKeys(back)), root + q).toEqual(pcs(keys));
        expect([back.root, back.bass], root + q).toEqual([
          tones.root,
          tones.root,
        ]);
        // Its own name stays as it is.
        expect(chordName(chordKeys(back))!.symbol).toBe(found!.symbol);
      }
  });
});

describe('showChord', () => {
  it('spells for the key, or as usual without one', () => {
    expect(showChord('C#m7/Ab', null)).toBe('C♯m7/A♭');
    expect(showChord('C#m7/Ab', 'E')).toBe('C♯m7/G♯');
    expect(showChord('C#△7', 'Ab')).toBe('D♭△7');
    expect(showChord('C7(b9)', 'F')).toBe('C7(♭9)');
    expect(showChord('Ebdim', '?')).toBe('E♭dim');
  });
});

describe('degreeOf', () => {
  it('counts from the tonic', () => {
    expect(degreeOf(0, 'C')).toBe('Ⅰ');
    expect(degreeOf(9, 'C')).toBe('Ⅵ');
    expect(degreeOf(8, 'C')).toBe('♭Ⅵ');
    expect(degreeOf(10, 'Bb')).toBe('Ⅰ');
    expect(degreeOf(7, 'Am')).toBe('♭Ⅶ');
    expect(degreeOf(0, null)).toBeNull();
    expect(degreeOf(0, 'H')).toBeNull();
  });
});
