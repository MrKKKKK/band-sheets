import { describe, expect, it } from 'vitest';
import type { EditedNote } from './engine/midiEdit';
import {
  copyDistance,
  drawnStrengths,
  fitScale,
  gridStart,
  KEY_H,
  keyName,
  keyOfY,
  neighbour,
  noteAt,
  notesInBox,
  rollKey,
  scaleStep,
  shiftOf,
  shownNotes,
  STRENGTH_H,
  strengthHeight,
  strengthOfY,
  stretchOf,
  yOfKey,
} from './pianoRoll';

const RANGE = { from: 0, end: 3840 };
const NOTES: EditedNote[] = [
  [1, 0, 480, 60, 100],
  [2, 480, 480, 64, 80],
  [3, 960, 240, 127, 1],
];
/** 0.1 px a tick. */
const S = 0.1;
const key = (k: string, more: Partial<KeyboardEvent> = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...more,
});

describe('the piano roll (D11)', () => {
  it('names the keys and finds their rows', () => {
    expect([60, 61, 0, 127].map(keyName)).toEqual(['C4', 'C♯4', 'C-1', 'G9']);
    for (const k of [0, 60, 127]) {
      expect(keyOfY(yOfKey(k))).toBe(k);
      expect(keyOfY(yOfKey(k) + KEY_H - 1)).toBe(k);
    }
    expect([keyOfY(-50), keyOfY(1e6)]).toEqual([127, 0]);
  });

  it('shows the notes that begin in the clip', () => {
    expect(shownNotes(NOTES, { from: 480, end: 960 })).toEqual([NOTES[1]]);
  });

  it('counts the grid from each bar', () => {
    const bar = (tick: number, ticks: number, n: number) => ({
      bar: n,
      tick,
      ticks,
      beatTicks: 480,
    });
    // 7/8 (3360 ticks), then 4/4: quarters begin again at the bar.
    const bars = [bar(0, 3360, 1), bar(3360, 3840, 2)];
    expect(gridStart(bars, 3359, 960)).toBe(2880);
    expect(gridStart(bars, 3360 + 959, 960)).toBe(3360);
    expect(gridStart(bars, 3360 + 960, 960)).toBe(4320);
  });

  it('fits the clip into the width, within reason', () => {
    expect(fitScale(3840, 3840)).toBe(1);
    expect(fitScale(10, 384000)).toBe(24 / 960);
    expect(scaleStep(480 / 960, 1)).toBe(480 / 960);
    expect(scaleStep(8 / 960, -1)).toBe(8 / 960);
    expect(scaleStep(0.1, 1)).toBeCloseTo(0.125);
  });

  it('stops the notes together at the ends', () => {
    expect(shiftOf(NOTES, -240, 1, RANGE)).toEqual({ ticks: 0, keys: 0 });
    expect(shiftOf(NOTES, 9999, -99, RANGE)).toEqual({
      ticks: 3839 - 960,
      keys: -60,
    });
    expect(shiftOf([], 5, 5, RANGE)).toEqual({ ticks: 0, keys: 0 });
  });

  it('keeps a stretched note a tick long and inside', () => {
    expect(stretchOf(NOTES[0], 0, -9999, RANGE)).toEqual([1, 0, 1, 60, 100]);
    expect(stretchOf(NOTES[1], -9999, 0, RANGE)).toEqual([2, 0, 960, 64, 80]);
    expect(stretchOf(NOTES[1], 9999, 0, RANGE)).toEqual([2, 959, 1, 64, 80]);
  });

  it('finds the note under the pointer and the part of it', () => {
    const at = (x: number, k: number) =>
      noteAt(NOTES, x, yOfKey(k) + 5, S, 0)?.part;
    expect([at(2, 60), at(24, 60), at(46, 60)]).toEqual([
      'start',
      'body',
      'end',
    ]);
    expect([at(24, 61), at(60, 60)]).toEqual([undefined, undefined]);
    const box = { x0: 60, y0: yOfKey(64) + 5, x1: 30, y1: yOfKey(60) + 5 };
    expect(notesInBox(NOTES, box, S, 0)).toEqual([1, 2]);
  });

  it('goes from note to note, and past the last one', () => {
    const from = (ids: number[], dir: 1 | -1) =>
      neighbour(NOTES, new Set(ids), dir)?.[0];
    expect([from([], 1), from([], -1)]).toEqual([1, 3]);
    expect([from([1], 1), from([1, 2], 1), from([3], 1)]).toEqual([
      2,
      3,
      undefined,
    ]);
    expect(from([2], -1)).toBe(1);
  });

  it('draws the strengths along the stroke', () => {
    expect(strengthOfY(STRENGTH_H - 6 - strengthHeight(80))).toBe(80);
    expect([strengthOfY(-20), strengthOfY(500)]).toEqual([127, 1]);
    const y = (v: number) => STRENGTH_H - 6 - strengthHeight(v);
    expect(
      drawnStrengths(NOTES, { x: 0, y: y(40) }, { x: 96, y: y(120) }, S, 0),
    ).toEqual([
      [1, 40],
      [2, 80],
      [3, 120],
    ]);
    // Without moving: the bars under the pointer only.
    const p = { x: 49, y: y(64) };
    expect(drawnStrengths(NOTES, p, p, S, 0)).toEqual([[2, 64]]);
  });

  it('reads the keys', () => {
    const edit = (e: ReturnType<typeof key>, ids = [2]) => {
      const what = rollKey(e, ids, 240);
      return what?.do === 'edit' ? what.edit : what?.do;
    };
    const move = { op: 'move', ids: [2], ticks: 0, keys: 0 };
    expect(edit(key('ArrowUp'))).toEqual({ ...move, keys: 1 });
    expect(edit(key('ArrowDown', { shiftKey: true }))).toEqual({
      ...move,
      keys: -12,
    });
    expect(edit(key('ArrowLeft'))).toEqual({ ...move, ticks: -240 });
    expect(edit(key('ArrowRight', { shiftKey: true }))).toEqual({
      op: 'stretch',
      ids: [2],
      start: 0,
      end: 240,
    });
    expect(edit(key('Delete'))).toEqual({ op: 'remove', ids: [2] });
    const ctrl = { ctrlKey: true };
    expect(edit(key('z', ctrl))).toEqual({ op: 'undo' });
    expect(edit(key('Z', { ...ctrl, shiftKey: true }))).toEqual({ op: 'redo' });
    expect(edit(key('y', ctrl))).toEqual({ op: 'redo' });
    expect(edit(key('a', ctrl))).toBe('all');
    expect(edit(key('Tab', { shiftKey: true }))).toBe('previous');
    expect(edit(key('Escape'))).toBe('close');
    expect(edit(key('q'), [])).toBe('quantize');
    expect(edit(key('q', ctrl))).toBeUndefined();
    // Ctrl+S and the like stay the app's; nothing chosen, nothing to move.
    expect(edit(key('s', ctrl))).toBeUndefined();
    expect(edit(key('ArrowUp'), [])).toBeUndefined();
    expect(edit(key('ArrowUp', { altKey: true }))).toBeUndefined();
  });

  it('puts a copy right behind, on a line', () => {
    expect(copyDistance([NOTES[0]], 240)).toBe(480);
    expect(copyDistance(NOTES, 960)).toBe(1920);
    expect(copyDistance([[1, 0, 10, 60, 1]], 240)).toBe(240);
  });
});
