/**
 * The piano roll's geometry and rules (D11, #340, docs/midi-design.md §3;
 * canvas 「ICE デスクトップUI案」 › MidiPianoRoll), pure. Notes are in the
 * file's ticks; the picture begins with the clip's part of the file. What a
 * drag shows is held in the clip the way the core's `midi_edit.rs` does it,
 * so that nothing jumps when it is let go.
 */
import type { ArrangeBar } from './arrange';
import type { EditedNote, MidiEdit } from './engine/midiEdit';
import { TICKS_PER_QUARTER } from './engine/songParts';
import type { MessageKey } from './i18n/i18n';

/** A row's height. */
export const KEY_H = 13;
export const KEYS = 128;
export const ROLL_H = KEY_H * KEYS;
/** The lane of the strengths. */
export const STRENGTH_H = 90;
const STRENGTH_PAD = 6;
/** What a note put in begins with. */
export const NEW_VELOCITY = 100;

export const GRIDS: readonly { ticks: number; label: MessageKey }[] = [
  { ticks: 960, label: 'pianoRoll.grid.4' },
  { ticks: 480, label: 'pianoRoll.grid.8' },
  { ticks: 240, label: 'pianoRoll.grid.16' },
  { ticks: 120, label: 'pianoRoll.grid.32' },
  { ticks: 320, label: 'pianoRoll.grid.8t' },
  { ticks: 160, label: 'pianoRoll.grid.16t' },
];
export const DEFAULT_GRID = 240;

/** What 「クオンタイズ」 does; kept while the song is open. */
export interface QuantizeSettings {
  grid: number;
  strength: number;
  swing: number;
}
export const DEFAULT_QUANTIZE: QuantizeSettings = {
  grid: DEFAULT_GRID,
  strength: 100,
  swing: 50,
};

/** The part of the file the clip shows. */
export interface Range {
  from: number;
  end: number;
}

export const isBlackKey = (key: number) =>
  [1, 3, 6, 8, 10].includes(((key % 12) + 12) % 12);

const NAMES = 'C C♯ D D♯ E F F♯ G G♯ A A♯ B'.split(' ');
/** 60 = C4, as in the score. */
export const keyName = (key: number) =>
  `${NAMES[key % 12]}${Math.floor(key / 12) - 1}`;

export const yOfKey = (key: number) => (KEYS - 1 - key) * KEY_H;
export const keyOfY = (y: number) =>
  Math.max(0, Math.min(KEYS - 1, KEYS - 1 - Math.floor(y / KEY_H)));

/** Rows of notes: the keyboard's, or the drum grid's pads (`drumGrid.ts`). */
export interface RollRows {
  /** A row's height. */
  h: number;
  height: number;
  /** The column at the left. */
  side: number;
  /** The top of a key's row. */
  y(key: number): number;
  /** The key a row stands for. */
  keyAt(y: number): number;
  /** How wide a note is drawn, `length` its length in px. */
  width(length: number): number;
  /** Its ends can be taken hold of. */
  ends: boolean;
  /** How far `notes` can go together. */
  shift(
    notes: readonly EditedNote[],
    ticks: number,
    keys: number,
    range: Range,
  ): { ticks: number; keys: number };
  /** The key `keys` rows up. */
  moved(key: number, keys: number): number;
}

/** The notes that begin in the clip. */
export function shownNotes(
  notes: readonly EditedNote[],
  { from, end }: Range,
): EditedNote[] {
  return notes.filter(([, at]) => at >= from && at < end);
}

/**
 * The grid line at or before `tick` (the song's). Lines are counted from
 * each bar, as when quantizing.
 */
export function gridStart(
  bars: readonly ArrangeBar[],
  tick: number,
  grid: number,
): number {
  let start = 0;
  for (const b of bars) {
    if (b.tick > tick) break;
    start = b.tick;
  }
  return start + Math.floor((tick - start) / grid) * grid;
}

/** Pixels a tick so that `ticks` fill `width`, never under 24 px a quarter. */
export function fitScale(width: number, ticks: number): number {
  return Math.max(24 / TICKS_PER_QUARTER, width / Math.max(1, ticks));
}

const SCALE_MIN = 8 / TICKS_PER_QUARTER;
const SCALE_MAX = 480 / TICKS_PER_QUARTER;
export function scaleStep(scale: number, dir: 1 | -1): number {
  return Math.max(SCALE_MIN, Math.min(SCALE_MAX, scale * 1.25 ** dir));
}

/** How far `notes` can go together: until the first is at an end. */
export function shiftOf(
  notes: readonly EditedNote[],
  ticks: number,
  keys: number,
  { from, end }: Range,
): { ticks: number; keys: number } {
  if (notes.length === 0) return { ticks: 0, keys: 0 };
  let [first, last, low, high] = [Infinity, 0, KEYS, 0];
  for (const [, at, , key] of notes) {
    first = Math.min(first, at);
    last = Math.max(last, at);
    low = Math.min(low, key);
    high = Math.max(high, key);
  }
  const within = (v: number, min: number, max: number) =>
    // `+ 0`: never −0.
    Math.max(min, Math.min(max, v)) + 0;
  return {
    ticks: within(
      ticks,
      Math.min(0, from - first),
      Math.max(0, end - 1 - last),
    ),
    keys: within(keys, -low, KEYS - 1 - high),
  };
}

/** A note with its beginning and its end moved: a tick stays at least. */
export function stretchOf(
  [id, at, len, key, velocity]: EditedNote,
  start: number,
  end: number,
  range: Range,
): EditedNote {
  const to = Math.max(at + 1, at + len + end);
  const last = Math.min(Math.max(range.end - 1, at), to - 1);
  const from = Math.min(last, Math.max(Math.min(range.from, at), at + start));
  return [id, from, to - from, key, velocity];
}

/** A note is drawn, and hit, at least this wide. */
export const NOTE_MIN_PX = 4;
/** How near an edge (px) stretches the note in place of moving it. */
const EDGE_PX = 5;

export const PIANO: RollRows = {
  h: KEY_H,
  height: ROLL_H,
  side: 56,
  y: yOfKey,
  keyAt: keyOfY,
  width: (length) => Math.max(NOTE_MIN_PX, length),
  ends: true,
  shift: shiftOf,
  moved: (key, keys) => key + keys,
};

/** The note under a point (the topmost: the last), and which part of it. */
export function noteAt(
  notes: readonly EditedNote[],
  x: number,
  y: number,
  scale: number,
  from: number,
  rows: RollRows = PIANO,
): { note: EditedNote; part: 'start' | 'body' | 'end' } | null {
  const hit = notes.findLast(([, at, len, key]) => {
    const left = (at - from) * scale;
    const top = rows.y(key);
    return (
      y >= top &&
      y < top + rows.h &&
      x >= left &&
      x <= left + rows.width(len * scale)
    );
  });
  if (!hit) return null;
  if (!rows.ends) return { note: hit, part: 'body' };
  const left = (hit[1] - from) * scale;
  const width = rows.width(hit[2] * scale);
  // A short note keeps a middle to be moved by.
  const edge = Math.min(EDGE_PX, width / 4);
  return {
    note: hit,
    part: x > left + width - edge ? 'end' : x < left + edge ? 'start' : 'body',
  };
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The notes a frame drawn from corner to corner touches. */
export function notesInBox(
  notes: readonly EditedNote[],
  box: Box,
  scale: number,
  from: number,
  rows: RollRows = PIANO,
): number[] {
  const [left, right] = [Math.min(box.x0, box.x1), Math.max(box.x0, box.x1)];
  const [top, bottom] = [Math.min(box.y0, box.y1), Math.max(box.y0, box.y1)];
  return notes
    .filter(([, at, len, key]) => {
      const x = (at - from) * scale;
      const y = rows.y(key);
      return (
        x <= right &&
        x + rows.width(len * scale) >= left &&
        y <= bottom &&
        y + rows.h >= top
      );
    })
    .map(([id]) => id);
}

/** The note after (before) the chosen ones; null = there is none. */
export function neighbour(
  notes: readonly EditedNote[],
  chosen: ReadonlySet<number>,
  dir: 1 | -1,
): EditedNote | null {
  const places = notes.flatMap(([id], i) => (chosen.has(id) ? [i] : []));
  if (places.length === 0) return notes.at(dir > 0 ? 0 : -1) ?? null;
  const next = dir > 0 ? places.at(-1)! + 1 : places[0] - 1;
  return notes[next] ?? null;
}

export const strengthHeight = (velocity: number) =>
  (velocity / 127) * (STRENGTH_H - STRENGTH_PAD * 2);

/** The strength a point in the lane (`y` from its top) means. */
export function strengthOfY(y: number): number {
  const room = STRENGTH_H - STRENGTH_PAD * 2;
  const v = Math.round(((STRENGTH_H - STRENGTH_PAD - y) / room) * 127);
  return Math.max(1, Math.min(127, v));
}

/** How far a bar can be from the pointer to be drawn anew (px). */
const BAR_PX = 5;

/**
 * The strengths a stroke of the pointer from one point to the next draws, on
 * the line between them.
 */
export function drawnStrengths(
  notes: readonly EditedNote[],
  from: { x: number; y: number },
  to: { x: number; y: number },
  scale: number,
  start: number,
): [id: number, velocity: number][] {
  const [left, right] = [Math.min(from.x, to.x), Math.max(from.x, to.x)];
  return notes.flatMap(([id, at]) => {
    const x = (at - start) * scale;
    if (x < left - BAR_PX || x > right + BAR_PX) return [];
    const part =
      to.x === from.x
        ? 1
        : Math.max(0, Math.min(1, (x - from.x) / (to.x - from.x)));
    return [[id, strengthOfY(from.y + (to.y - from.y) * part)]];
  });
}

/** What a key does in the roll, with the grid it goes by. */
export type RollKey =
  | { do: 'edit'; edit: MidiEdit }
  | { do: 'next' | 'previous' | 'all' | 'close' | 'quantize' };

type Key = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'
>;

export function rollKey(
  e: Key,
  ids: readonly number[],
  grid: number,
): RollKey | null {
  if (e.altKey) return null;
  const chosen = [...ids];
  const some = chosen.length > 0;
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === 'z')
      return { do: 'edit', edit: { op: e.shiftKey ? 'redo' : 'undo' } };
    if (e.shiftKey) return null;
    if (key === 'y') return { do: 'edit', edit: { op: 'redo' } };
    if (key === 'a') return { do: 'all' };
    if (key === 'd' && some)
      // Its end is not known here: the caller gives the distance.
      return {
        do: 'edit',
        edit: { op: 'duplicate', ids: chosen, ticks: 0, keys: 0 },
      };
    return null;
  }
  if (e.key === 'Tab') return { do: e.shiftKey ? 'previous' : 'next' };
  if (e.key === 'Escape') return { do: 'close' };
  if (e.key.toLowerCase() === 'q' && !e.shiftKey) return { do: 'quantize' };
  if (!some) return null;
  const move = (ticks: number, keys: number): RollKey => ({
    do: 'edit',
    edit: { op: 'move', ids: chosen, ticks, keys },
  });
  const stretch = (end: number): RollKey => ({
    do: 'edit',
    edit: { op: 'stretch', ids: chosen, start: 0, end },
  });
  const leap = e.shiftKey ? 12 : 1;
  switch (e.key) {
    case 'ArrowUp':
      return move(0, leap);
    case 'ArrowDown':
      return move(0, -leap);
    case 'ArrowLeft':
      return e.shiftKey ? stretch(-grid) : move(-grid, 0);
    case 'ArrowRight':
      return e.shiftKey ? stretch(grid) : move(grid, 0);
    case 'Delete':
    case 'Backspace':
      return { do: 'edit', edit: { op: 'remove', ids: chosen } };
    default:
      return null;
  }
}

/** How far on a copy goes: right behind the chosen notes, on a grid line. */
export function copyDistance(
  notes: readonly EditedNote[],
  grid: number,
): number {
  const first = Math.min(...notes.map(([, at]) => at));
  const end = Math.max(...notes.map(([, at, len]) => at + len));
  return Math.max(grid, Math.ceil((end - first) / grid) * grid);
}
