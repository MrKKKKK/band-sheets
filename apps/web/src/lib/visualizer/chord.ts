/**
 * The chord named over the piano roll (#342): of the keys that sound (down,
 * or held by the damper), gathered for a moment, so that neither an arpeggio
 * nor fingers that do not land at once make the name flicker.
 */
import { chordName, type NamedChord } from '../engine/chordName';
import type { Note } from './roll';

/** The keys stay as they are for so long: they are read. */
export const GATHER_MS = 150;
/** Changing all the time, they are read all the same. */
export const LATEST_MS = 400;

export interface Naming {
  /** The keys seen last, and since when (ms of the app's clock). */
  seen: string;
  last: number;
  /** The first change not read yet; null = all read. */
  first: number | null;
  chord: NamedChord | null;
  /** Something sounded when it was read, though it has no name. */
  sounding: boolean;
}

export function newNaming(): Naming {
  return { seen: '/', last: 0, first: null, chord: null, sounding: false };
}

/** Reads what sounds at `time` once it has settled. */
export function nameChord(
  naming: Naming,
  notes: readonly Note[],
  time: number,
  endOf: (note: Note, time: number) => number,
): void {
  const down = new Set<number>();
  const sounding = new Set<number>();
  for (const note of notes) {
    if (note.end !== null || endOf(note, time) < time) continue;
    sounding.add(note.key);
    if (note.off === null) down.add(note.key);
  }
  const list = (keys: Set<number>) => [...keys].sort((a, b) => a - b);
  const all = list(sounding);
  const held = list(down);
  const seen = `${all.join()}/${held.join()}`;
  if (seen !== naming.seen) {
    naming.seen = seen;
    naming.last = time;
    naming.first ??= time;
  }
  if (naming.first === null) return;
  if (time - naming.last < GATHER_MS && time - naming.first < LATEST_MS) return;
  naming.first = null;
  naming.sounding = all.length > 0;
  // Another chord while the damper still holds the last one: the keys down.
  naming.chord =
    chordName(all) ?? (held.length < all.length ? chordName(held) : null);
}
