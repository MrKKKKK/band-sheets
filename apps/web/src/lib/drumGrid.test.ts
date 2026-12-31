import { describe, expect, it } from 'vitest';
import {
  drumGeometry,
  drumRows,
  gridKey,
  gridStep,
  hitsAt,
  moveHits,
  nextOpening,
} from './drumGrid';
import { fakeTrackKit } from './engine/fakeMidiEdit';
import type { EditedNote } from './engine/midiEdit';

const hit = (id: number, at: number, key: number): EditedNote => [
  id,
  at,
  100,
  key,
  100,
];
const NOTES = [hit(0, 0, 36), hit(1, 0, 46), hit(2, 240, 31), hit(3, 480, 99)];
const rows = drumRows(fakeTrackKit('gm, 31=-, 35=kick'), NOTES);
const geo = drumGeometry(rows);
const RANGE = { from: 0, end: 3840 };
const key = (k: string, more: object = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...more,
});

describe('drumRows', () => {
  it('has a row for each place, then the notes of no pad', () => {
    expect(rows.map((r) => r.id)).toEqual([
      'china.bow',
      'splash.bow',
      'ride.cup',
      'ride.bow',
      'crash2.bow',
      'crash1.bow',
      'hiHat.foot',
      'hiHat.bow',
      'tom3.head',
      'tom2.head',
      'tom1.head',
      'snare.sideStick',
      'snare.rim',
      'snare.head',
      'kick.head',
      'note99',
      'note31',
    ]);
    expect(rows.at(-1)).toMatchObject({ ignored: true });
    expect(rows.at(-2)).toMatchObject({ ignored: false });
  });

  it('puts in the closed hi-hat, and the kick the clip has most', () => {
    const of = (id: string) => rows.find((r) => r.id === id)!;
    expect(of('hiHat.bow')).toMatchObject({ keys: [42, 46], key: 42 });
    expect(of('kick.head').key).toBe(36);
    const other = drumRows(fakeTrackKit('gm, 35=kick'), [hit(0, 0, 35)]);
    expect(other.find((r) => r.id === 'kick.head')!.key).toBe(35);
  });
});

describe('drumGeometry', () => {
  it('moves hits by rows, all of them as far as the first can', () => {
    const those = [NOTES[0], NOTES[1]];
    // The kick has two rows under it.
    expect(geo.shift(those, 0, -5, RANGE)).toEqual({ ticks: 0, keys: -2 });
    expect(geo.shift(those, -240, 50, RANGE)).toEqual({ ticks: 0, keys: 7 });
    expect(geo.keyAt(geo.y(36) + 5)).toBe(36);
    expect(moveHits(geo, NOTES, [0, 1], 240, 1)).toEqual({
      op: 'keys',
      values: [
        [0, 38],
        [1, 44],
      ],
      ticks: 240,
    });
    // An open hi-hat moved in time stays one.
    expect(moveHits(geo, NOTES, [1], 240, 0)).toEqual({
      op: 'move',
      ids: [1],
      ticks: 240,
      keys: 0,
    });
  });
});

describe('the place of the keys', () => {
  it('goes from line to line, each bar with lines of its own', () => {
    const bars = [
      { bar: 1, tick: 0, ticks: 3360, beatTicks: 480 },
      { bar: 2, tick: 3360, ticks: 3360, beatTicks: 480 },
    ];
    expect(gridStep(bars, 2880, 960, 1)).toBe(3360);
    expect(gridStep(bars, 3360, 960, -1)).toBe(2880);
    expect(gridStep(bars, 100, 240, 1)).toBe(240);
    expect(gridStep(bars, 100, 240, -1)).toBe(0);
  });

  it('takes the hits nearest to the line', () => {
    const kick = rows.find((r) => r.id === 'kick.head')!;
    const those = [hit(0, 119, 36), hit(1, 121, 36), hit(2, 250, 38)];
    const at = { before: 0, tick: 240, after: 480 };
    expect(hitsAt(those, kick, at).map(([id]) => id)).toEqual([1]);
  });

  it('reads the keys', () => {
    expect(gridKey(key('ArrowUp'), false)).toEqual({
      do: 'cursor',
      ticks: 0,
      rows: 1,
    });
    // The chosen hits move in its place.
    expect(gridKey(key('ArrowUp'), true)).toBeNull();
    expect(gridKey(key('Escape'), true)).toEqual({ do: 'deselect' });
    expect(gridKey(key('Escape'), false)).toBeNull();
    expect(gridKey(key('4'), false)).toEqual({ do: 'strength', velocity: 127 });
    expect(gridKey(key('ArrowDown', { altKey: true }), true)).toEqual({
      do: 'opening',
      dir: -1,
    });
    expect(gridKey(key('ArrowUp', { shiftKey: true }), true)).toEqual({
      do: 'nothing',
    });
    expect(gridKey(key('z', { ctrlKey: true }), true)).toBeNull();
  });
});

describe('nextOpening', () => {
  it('goes by halves, or by the notes a kit has', () => {
    const ad5 = fakeTrackKit('ad5');
    expect(nextOpening(ad5, 46, 0, 1)).toBe(0.5);
    expect(nextOpening(ad5, 46, 0.51, 1)).toBe(1);
    expect(nextOpening(ad5, 46, 0.7, -1)).toBe(0.5);
    expect(nextOpening(ad5, 46, 1, 1)).toBeNull();
    const gm = fakeTrackKit('gm');
    expect(nextOpening(gm, 42, 0, 1)).toBe(1);
    expect(nextOpening(gm, 46, 1, -1)).toBe(0);
  });
});
