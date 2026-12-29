/**
 * What the piano roll shows (#315): the notes with when they were pressed,
 * let go and fell silent. Changed in place by `press`, like the stage.
 */
import {
  appTime,
  followClock,
  KEEP_MS,
  MAX_KEPT,
  unitsIn,
  type Clock,
  type Size,
} from './flow';
import { nameChord, newNaming, type Naming } from './chord';
import type { PlayedEvent } from './visualizer';

/** From here the damper holds the notes. */
const HOLDS = 0.5;
/** A string has died away by then, though the damper is still down. */
const RING_MS = 20_000;

export interface Note {
  key: number;
  velocity: number;
  /** ms of the app's clock, as the others. */
  at: number;
  /** Let go; null = still down. */
  off: number | null;
  /** Silent; null = down, or the damper holds it. */
  end: number | null;
}

export interface Roll {
  /** Oldest first. */
  notes: Note[];
  clock: Clock | null;
  /** The damper, 0 (up) – 1; null = the instrument has not told it. */
  depth: number | null;
  /** The lowest and the highest key played. */
  range: [number, number] | null;
  /** The chord they make. */
  naming: Naming;
}

export function newRoll(): Roll {
  return {
    notes: [],
    clock: null,
    depth: null,
    range: null,
    naming: newNaming(),
  };
}

export function press(roll: Roll, event: PlayedEvent, now: number): void {
  const at = event.at / 1000;
  roll.clock = followClock(roll.clock, at, now);
  const { notes } = roll;
  switch (event.type) {
    case 'noteOn': {
      const { key, velocity } = event;
      // The same string: what it still sounded is over.
      for (const note of notes)
        if (note.key === key && note.end === null) {
          note.end = endOf(note, at);
          note.off ??= at;
        }
      notes.push({ key, velocity, at, off: null, end: null });
      const [low, high] = roll.range ?? [key, key];
      roll.range = [Math.min(low, key), Math.max(high, key)];
      // One that still sounds stays, however old (not beyond MAX_KEPT).
      const over = (note: Note) => endOf(note, at) < at - KEEP_MS;
      if (notes.length > MAX_KEPT || notes.some(over))
        roll.notes = notes.filter((note) => !over(note)).slice(-MAX_KEPT);
      return;
    }
    case 'noteOff':
      for (const note of notes)
        if (note.key === event.key && note.off === null) {
          note.off = at;
          if ((roll.depth ?? 0) < HOLDS) note.end = at;
        }
      return;
    case 'sustain':
      roll.depth = event.depth;
      if (event.depth < HOLDS)
        for (const note of notes)
          if (note.off !== null && note.end === null)
            note.end = endOf(note, at);
      return;
    default:
      return;
  }
}

/** When a note fell silent, or `time` (the app's clock) while it sounds. */
export function endOf(note: Note, time: number): number {
  if (note.end !== null) return note.end;
  return note.off === null ? time : Math.min(time, note.off + RING_MS);
}

/** Names the chord that sounds now; called for every frame. */
export function readChord(roll: Roll, now: number): void {
  nameChord(roll.naming, roll.notes, appTime(roll.clock, now), endOf);
}

/** Something still flows: another frame is needed. */
export function rolling(
  roll: Roll,
  now: number,
  o: Size & { flow: number },
): boolean {
  if (o.width <= 0 || o.height <= 0) return false;
  const time = appTime(roll.clock, now);
  const way = (unitsIn(o).h / o.flow) * 1000;
  return roll.notes.some((note) => time - endOf(note, time) < way);
}
