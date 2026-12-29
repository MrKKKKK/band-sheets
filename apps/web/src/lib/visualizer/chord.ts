/**
 * The chord named over the piano roll (#342): of the keys that sound (down,
 * or held by the damper), gathered for a moment, so that neither an arpeggio
 * nor fingers that do not land at once make the name flicker.
 */
import { chordName, type NamedChord } from '../engine/chordName';
import type { Note } from './roll';

/** The keys stay as they are for so long: they are read. */
export const GATHER_MS = 150;
/** Changing all the time, they are read all the same … */
export const LATEST_MS = 400;
/** … but not while the fingers of one chord land. */
const LANDED_MS = 40;
/** A chord let go before it was read is shown for so long. */
export const SHORT_MS = 400;

export interface Naming {
  /** The keys that sounded and those that were down, seen last. */
  all: string;
  held: string;
  /** When the newest key was pressed. */
  pressed: number;
  /** Since when they are so (ms of the app's clock). */
  last: number;
  /** The first change not read yet; null = all read. */
  first: number | null;
  /** When it was read last. */
  read: number;
  chord: NamedChord | null;
  /** A chord that no longer sounds goes then. */
  until: number | null;
  /** Something sounded when it was read, though it has no name. */
  sounding: boolean;
}

export function newNaming(): Naming {
  return {
    all: '',
    held: '',
    pressed: -Infinity,
    last: 0,
    first: null,
    read: -Infinity,
    chord: null,
    until: null,
    sounding: false,
  };
}

/** Reads what sounds at `time` once it has settled. */
export function nameChord(
  naming: Naming,
  notes: readonly Note[],
  time: number,
  endOf: (note: Note, time: number) => number,
): void {
  const list = (some: readonly Note[]) =>
    [...new Set(some.map((note) => note.key))].sort((a, b) => a - b);
  const sounding = notes.filter(
    (note) => note.end === null && endOf(note, time) >= time,
  );
  const all = list(sounding);
  const held = list(sounding.filter((note) => note.off === null));
  // A named chord goes on when only the damper holds it any more.
  const pressed = notes.at(-1)?.at ?? -Infinity;
  const changed =
    pressed !== naming.pressed ||
    all.join() !== naming.all ||
    (naming.chord === null && held.join() !== naming.held);
  naming.all = all.join();
  naming.held = held.join();
  naming.pressed = pressed;
  if (changed) {
    naming.last = time;
    naming.first ??= time;
  }
  if (naming.first === null) {
    if (naming.until !== null && time >= naming.until) {
      naming.chord = null;
      naming.until = null;
    }
    return;
  }
  const rest = time - naming.last;
  if (rest < GATHER_MS && (rest < LANDED_MS || time - naming.first < LATEST_MS))
    return;
  // Pressed since the last time, also when let go again.
  const fresh = list(notes.filter((note) => note.at > naming.read));
  naming.first = null;
  naming.read = time;
  naming.sounding = all.length > 0;
  // Another chord while the damper still holds the last one: the keys down,
  // or those pressed for a moment.
  naming.chord =
    chordName(all) ??
    chordName(held) ??
    (fresh.every((key) => all.includes(key)) || all.length === 0
      ? chordName(fresh)
      : null);
  naming.until = naming.chord && all.length === 0 ? time + SHORT_MS : null;
}
