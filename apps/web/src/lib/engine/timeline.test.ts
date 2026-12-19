import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from './songParts';
import {
  atOfPlace,
  followSection,
  keepPlace,
  placeOfAt,
  resolveClips,
  tickOf,
} from './timeline';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;

/** A (2 bars), サビ (3 bars), A (2 bars), then the clips. */
function song(clips: string[], time = '4/4') {
  return parseSong(
    [
      `{time: ${time}}`,
      '{start_of_verse: A}',
      '[C]a [G]b',
      '{end_of_verse}',
      '{start_of_chorus: サビ}',
      '[F]x [C]y [G]z',
      '{end_of_chorus}',
      '{start_of_verse: A}',
      '[C]a [G]b',
      '{end_of_verse}',
      ...clips,
    ].join('\n'),
  );
}

const clip = (id: string, rest: string, blob = BLOB) =>
  `{x_clip: ${id} | t1 | ${blob} | ${rest}}`;

describe('places', () => {
  const s = songToEngine(song([]));

  it('counts the viewer sections', () => {
    expect(s.sections.map((x) => [x.label, x.firstBar, x.bars])).toEqual([
      ['A', 1, 2],
      ['サビ', 3, 3],
      ['A', 6, 2],
    ]);
    expect(s.barSizes).toHaveLength(7);
  });

  it('turns bar.beat into ticks, also past the end', () => {
    expect(tickOf(s, { bar: 1, beat: 1 })).toBe(0);
    expect(tickOf(s, { bar: 3, beat: 2 })).toBe(2 * BAR + Q);
    expect(tickOf(s, { bar: 9, beat: 1 })).toBe(8 * BAR);
  });

  it('uses the beat of the time signature', () => {
    const six = songToEngine(song([], '6/8'));
    expect(tickOf(six, { bar: 2, beat: 4 })).toBe(6 * 480 + 3 * 480);
  });

  it('finds at and back', () => {
    expect(placeOfAt(s, { label: 'A', n: 2, bar: 2, beat: 3 })).toEqual({
      bar: 7,
      beat: 3,
    });
    expect(placeOfAt(s, { label: 'A', n: 3, bar: 1, beat: 1 })).toBeUndefined();
    expect(
      placeOfAt(s, { label: 'サビ', n: 1, bar: 4, beat: 1 }),
    ).toBeUndefined();
    expect(placeOfAt(s, { label: 'B', n: 1, bar: 1, beat: 1 })).toBeUndefined();
    expect(atOfPlace(s, { bar: 6, beat: 2 })).toEqual({
      label: 'A',
      n: 2,
      bar: 1,
      beat: 2,
    });
    expect(atOfPlace(s, { bar: 8, beat: 1 })).toBeUndefined();
  });
});

describe('sections without a label and changing time signatures', () => {
  it('counts sections without a label as #n of the label ""', () => {
    const doc = parseSong(
      [
        '[C]a [G]b',
        '',
        '{start_of_verse: A}',
        '[C]a',
        '{end_of_verse}',
        '',
        '[F]x [C]y [G]z',
        clip('loose', 'at: #2 3.1 | bar: 6.1'),
        clip('short', 'at: #2 4.1 | bar: 7.1'),
      ].join('\n'),
    );
    const engine = songToEngine(doc);
    expect(engine.sections.map((x) => [x.label, x.firstBar, x.bars])).toEqual([
      ['', 1, 2],
      ['A', 3, 1],
      ['', 4, 3],
    ]);
    const [loose, short] = resolveClips(doc, engine);
    expect([loose.tick, loose.check, loose.canFollow]).toEqual([
      5 * BAR,
      false,
      true,
    ]);
    // The section is shorter than `at` says: only 「この位置のままにする」.
    expect([short.tick, short.check, short.canFollow]).toEqual([
      6 * BAR,
      true,
      false,
    ]);
  });

  it('adds up bars of different sizes', () => {
    const engine = {
      ...songToEngine(song([])),
      barSizes: [
        { num: 4, den: 4 },
        { num: 3, den: 4 },
        { num: 6, den: 8 },
      ],
    };
    expect(tickOf(engine, { bar: 3, beat: 2 })).toBe(BAR + 3 * Q + Q / 2);
    // Past the end: the last bar's size.
    expect(tickOf(engine, { bar: 5, beat: 1 })).toBe(
      BAR + 3 * Q + 2 * 6 * (Q / 2),
    );
  });
});

describe('resolveClips', () => {
  it('places clips and marks what needs a look', () => {
    const doc = song([
      clip('ok', 'at: サビ#1 2.1 | bar: 4.1'),
      clip('moved', 'at: A#2 1.1 | bar: 9.1'),
      clip('gone', 'at: B#1 1.1 | bar: 2.1'),
      clip('bar-only', 'bar: 2.3'),
      clip('at-only', 'at: A#1 2.1'),
      clip('nowhere', 'gain: -3'),
      clip('bad-blob', 'bar: 1.1', '../x.wav'),
      clip('ok', 'bar: 1.1'),
    ]);
    const places = resolveClips(doc, songToEngine(doc));
    const view = places.map((p) => [
      p.clip.id,
      p.tick,
      p.check,
      p.canFollow,
      p.problem,
    ]);
    expect(view).toEqual([
      ['ok', 3 * BAR, false, true, undefined],
      ['moved', 8 * BAR, true, true, undefined],
      ['gone', BAR, true, false, undefined],
      ['bar-only', BAR + 2 * Q, false, false, undefined],
      ['at-only', BAR, false, true, undefined],
      ['nowhere', undefined, false, false, 'noPlace'],
      ['bad-blob', 0, false, false, 'blobName'],
      ['ok', 0, false, false, 'duplicate'],
    ]);
  });

  it('gives nothing for a song without clips', () => {
    const doc = song([]);
    expect(resolveClips(doc, songToEngine(doc))).toEqual([]);
  });

  it('writes the two choices as one line each', () => {
    const doc = song([
      clip('moved', 'at: A#2 1.1 | bar: 9.1 | gain: -3'),
      clip('past', 'at: A#1 1.1 | bar: 12.1'),
      clip('gone', 'at: B#1 1.1 | bar: 2.1'),
    ]);
    const engine = songToEngine(doc);
    const [moved, past, gone] = resolveClips(doc, engine);
    expect(followSection(moved)).toBe(
      clip('moved', 'at: A#2 1.1 | bar: 6.1 | gain: -3'),
    );
    // Past the song's end there is no section: `at` is taken off.
    expect(keepPlace(moved, engine)).toBe(clip('moved', 'bar: 9.1 | gain: -3'));
    expect(keepPlace(past, engine)).toBe(clip('past', 'bar: 12.1'));
    expect(followSection(gone)).toBeUndefined();
    expect(keepPlace(gone, engine)).toBe(
      clip('gone', 'at: A#1 2.1 | bar: 2.1'),
    );
  });
});
