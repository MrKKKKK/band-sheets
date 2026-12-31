/**
 * The drum grid's rows and rules (D11, #340, docs/midi-design.md §3; canvas
 * 「ICE デスクトップUI案」 › MidiDrumGrid), pure: the piano roll with a row
 * for each place of each pad in place of the keys.
 */
import type { ArrangeBar } from './arrange';
import type { EditedNote, MidiEdit, TrackKit } from './engine/midiEdit';
import type { MessageKey } from './i18n/i18n';
import { gridStart, shiftOf, type RollRows } from './pianoRoll';
import { PAD_NAMES, ZONE_NAMES, ZONES } from './visualizer/kit';
import type { Pad, Zone } from './visualizer/visualizer';

export const ROW_H = 24;
/** The names' column. */
export const NAMES_PX = 166;
/** A hit's mark, from its place on. */
export const HIT_PX = 12;
/** How long a hit put in is: a drum rings out by itself. */
export const HIT_TICKS = 120;

export interface DrumRow {
  id: string;
  /** None: a note the kit does not know, or ignores. */
  pad?: Pad;
  zone?: Zone;
  ignored?: boolean;
  /** Its notes. */
  keys: readonly number[];
  /** The one put in. */
  key: number;
}

/** Where the keys begin. */
export const DEFAULT_CURSOR_ROW = 'kick.head';

/** From the top. */
const PADS: readonly Pad[] = [
  'china',
  'splash',
  'ride',
  'crash2',
  'crash1',
  'hiHat',
  'tom3',
  'tom2',
  'tom1',
  'snare',
  'kick',
];

/**
 * Every place the kit has, then the notes of `notes` that are none of its
 * pads.
 */
export function drumRows(
  kit: TrackKit,
  notes: readonly EditedNote[],
): DrumRow[] {
  const played = new Map<number, number>();
  for (const [, , , key] of notes) played.set(key, (played.get(key) ?? 0) + 1);
  const opening = new Map(kit.openings);
  const rows = PADS.flatMap((pad) =>
    [...ZONES[pad]].reverse().flatMap((zone): DrumRow[] => {
      const keys = kit.notes
        .filter((n) => n.pad === pad && (n.zone ?? ZONES[pad][0]) === zone)
        .map((n) => n.note);
      if (keys.length === 0) return [];
      // Closed; else the one this clip has most.
      const key = [...keys].sort(
        (a, b) =>
          (opening.get(a) ?? 0) - (opening.get(b) ?? 0) ||
          (played.get(b) ?? 0) - (played.get(a) ?? 0) ||
          b - a,
      )[0];
      return [{ id: `${pad}.${zone}`, pad, zone, keys, key }];
    }),
  );
  const known = new Set(rows.flatMap((r) => r.keys));
  const ignored = new Set(kit.notes.filter((n) => !n.pad).map((n) => n.note));
  const others = [...played.keys()]
    .filter((key) => !known.has(key))
    .sort((a, b) => b - a)
    .map((key) => ({
      id: `note${key}`,
      ignored: ignored.has(key),
      keys: [key],
      key,
    }));
  return [...rows, ...others];
}

export type RowWords = { key: MessageKey; values: Record<string, MessageKey> };

/** What a row with a pad is called: `values` are to be translated first. */
export function rowName({ pad, zone }: DrumRow): RowWords | null {
  if (!pad || !zone) return null;
  const values = { pad: PAD_NAMES[pad], zone: ZONE_NAMES[zone] };
  return {
    key: zone === ZONES[pad][0] ? 'drumGrid.row.pad' : 'drumGrid.row.zone',
    values,
  };
}

export type HitShape = 'dot' | 'rim' | 'cup' | 'unknown';
export function hitShape({ pad, zone }: DrumRow): HitShape {
  if (!pad) return 'unknown';
  if (zone === 'rim' || zone === 'sideStick') return 'rim';
  return zone === 'cup' ? 'cup' : 'dot';
}

/** The rows as the roll draws and hits them. */
export function drumGeometry(rows: readonly DrumRow[]): RollRows {
  const places = new Map(rows.flatMap((r, i) => r.keys.map((k) => [k, i])));
  const within = (i: number) => Math.max(0, Math.min(rows.length - 1, i));
  const rowOf = (key: number) => places.get(key) ?? 0;
  return {
    h: ROW_H,
    height: rows.length * ROW_H,
    side: NAMES_PX,
    y: (key) => rowOf(key) * ROW_H,
    keyAt: (y) => rows[within(Math.floor(y / ROW_H))]?.key ?? 0,
    width: () => HIT_PX,
    ends: false,
    shift: (notes, ticks, keys, range) => {
      if (notes.length === 0) return { ticks: 0, keys: 0 };
      const at = notes.map((n) => rowOf(n[3]));
      const up = Math.min(Math.min(...at), keys);
      return {
        ticks: shiftOf(notes, ticks, 0, range).ticks,
        // `+ 0`: never −0.
        keys: Math.max(Math.max(...at) - (rows.length - 1), up) + 0,
      };
    },
    moved: (key, keys) =>
      keys === 0 ? key : (rows[within(rowOf(key) - keys)]?.key ?? key),
  };
}

/** The place `dir` lines on: a bar has lines of its own. */
export function gridStep(
  bars: readonly ArrangeBar[],
  tick: number,
  grid: number,
  dir: 1 | -1,
): number {
  if (dir < 0) return gridStart(bars, tick - 1, grid);
  const next = gridStart(bars, tick, grid) + grid;
  const bar = bars.find((b) => b.tick > tick);
  return bar ? Math.min(next, bar.tick) : next;
}

/** The hits nearer to the line at `tick` than to its neighbours. */
export function hitsAt(
  notes: readonly EditedNote[],
  row: DrumRow,
  { before, tick, after }: { before: number; tick: number; after: number },
): EditedNote[] {
  return notes.filter(
    ([, at, , key]) =>
      row.keys.includes(key) &&
      at >= (before + tick) / 2 &&
      at < (tick + after) / 2,
  );
}

/** The strengths of the keys 1–4. */
export const STRENGTHS = [32, 64, 96, 127];

/** The next opening of a hit; null = it is as far as it goes. */
export function nextOpening(
  kit: TrackKit,
  key: number,
  open: number,
  dir: 1 | -1,
): number | null {
  // A kit with a note for each opening has only those.
  const own = kit.openings.some(([note]) => note === key)
    ? kit.openings.map(([, value]) => value)
    : [0, 0.5, 1];
  const next = own
    .filter((v) => (v - open) * dir > 0.02)
    .sort((a, b) => (a - b) * dir)[0];
  return next ?? null;
}

export const openingWords = (open: number): MessageKey =>
  open < 0.25
    ? 'drumGrid.opening.closed'
    : open > 0.75
      ? 'drumGrid.opening.open'
      : 'drumGrid.opening.half';

/** What a key does in the grid before the roll's own keys. */
export type GridKey =
  | { do: 'cursor'; ticks: -1 | 0 | 1; rows: -1 | 0 | 1 }
  | { do: 'toggle' | 'deselect' | 'nothing' }
  | { do: 'strength'; velocity: number }
  | { do: 'opening'; dir: 1 | -1 };

type Key = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'
>;

export function gridKey(e: Key, some: boolean): GridKey | null {
  if (e.ctrlKey || e.metaKey) return null;
  const up = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
  const on = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (e.altKey) return up === 0 ? null : { do: 'opening', dir: up };
  // No octaves and no lengths here.
  if (e.shiftKey) return up || on ? { do: 'nothing' } : null;
  if (e.key === 'Enter') return { do: 'toggle' };
  if (e.key === 'Escape' && some) return { do: 'deselect' };
  const velocity = STRENGTHS[['1', '2', '3', '4'].indexOf(e.key)];
  if (velocity) return { do: 'strength', velocity };
  if (some || (!up && !on)) return null;
  return { do: 'cursor', ticks: on, rows: up };
}

/** The edit that moves hits by `ticks` and `keys` rows up. */
export function moveHits(
  geometry: RollRows,
  notes: readonly EditedNote[],
  ids: readonly number[],
  ticks: number,
  keys: number,
): MidiEdit {
  if (keys === 0) return { op: 'move', ids: [...ids], ticks, keys: 0 };
  const values = notes
    .filter(([id]) => ids.includes(id))
    .map(([id, , , key]): [number, number] => [id, geometry.moved(key, keys)]);
  return { op: 'keys', values, ticks };
}
