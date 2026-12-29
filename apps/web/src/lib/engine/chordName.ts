/**
 * Names the chord of the keys that sound (#342), the way back from
 * `chordTones`: the chords it can name are written as that reader reads
 * them, so what a name means is said in one place. Nothing is guessed: keys
 * that make no chord it knows have no name.
 */
import { parseKey } from '../keys';
import { respellChord } from '../transpose';
import { chordTones } from './chordTones';

/** Of two that fit the same keys equally well, the earlier one. */
const TYPES = [
  '',
  'm',
  '7',
  '△7',
  'm7',
  'm7-5',
  'dim7',
  'sus4',
  'sus2',
  'dim',
  'aug',
  'm△7',
  '7sus4',
  '6',
  'm6',
  'add9',
  'madd9',
  '9',
  '△9',
  'm9',
  '69',
  '9sus4',
  '7(b9)',
  '7(#9)',
  '7-5',
  '7+5',
  '△7+5',
  '7(13)',
  '7(b13)',
  '7(#11)',
  '△7(13)',
  '△7(#11)',
  'm7(11)',
  '13',
  '7(b9,13)',
  '7(b9,b13)',
  '9(#11)',
  '△9(#11)',
  '△9(13)',
  '11',
  'm11',
  'm13',
];
/** What may stand on a bass of its own (`F/G`). */
const UPPER = new Set(['', 'm', '7', '△7', 'm7']);
/** What is named by itself with another of its notes in the bass. */
const INVERTED = new Set([
  ...UPPER,
  'm7-5',
  'dim',
  'dim7',
  'aug',
  'm△7',
  'sus4',
  'sus2',
]);
const ROOTS = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Pitch classes as bits. */
const bit = (pc: number) => 1 << (((pc % 12) + 12) % 12);
const count = (set: number) => {
  let n = 0;
  for (let s = set; s; s &= s - 1) n++;
  return n;
};
/** The set as seen from `root`. */
const from = (set: number, root: number) =>
  ((set >> root) | (set << (12 - root))) & 0xfff;

const EXACT = new Map<number, string>();
const NO_FIFTH = new Map<number, string>();
const ORDER = new Map(TYPES.map((type, i) => [type, i]));
for (const type of TYPES) {
  const tones = chordTones(`C${type}`);
  if (!tones) throw new Error(`chordTones does not read C${type}`);
  const set = tones.intervals.reduce((s, i) => s | bit(i), 0);
  if (!EXACT.has(set)) EXACT.set(set, type);
  // A triad without its fifth is two notes only; an added ninth without it
  // is any three steps of a scale (C D E).
  const short = set & ~bit(7);
  if (
    short !== set &&
    count(short) >= 3 &&
    !type.endsWith('add9') &&
    !NO_FIFTH.has(short)
  )
    NO_FIFTH.set(short, type);
}

export interface NamedChord {
  /** As `chordTones` reads it (`C#m7/G#`), spelled for no key. */
  symbol: string;
  /** Pitch class of the root, 0 = C. */
  root: number;
  /** The lowest key (MIDI). */
  bass: number;
}

interface Found {
  root: number;
  type: string;
}

/** The chord on `set` with its root in the bass. */
function onBass(
  set: number,
  bass: number,
  types: Map<number, string>,
): Found | null {
  const type = types.get(from(set, bass));
  return type === undefined ? null : { root: bass, type };
}

/** The chord on `set`, whichever of its notes is the root. */
function anyRoot(set: number, types: Map<number, string>): Found | null {
  let best: Found | null = null;
  for (let root = 0; root < 12; root++) {
    if (!(set & bit(root))) continue;
    const type = types.get(from(set, root));
    if (type === undefined) continue;
    if (!best || ORDER.get(type)! < ORDER.get(best.type)!)
      best = { root, type };
  }
  return best;
}

/**
 * `F` over G: a chord on a bass that is not one of its notes, `apart`
 * semitones above its root.
 */
function over(
  set: number,
  bass: number,
  apart: (semitones: number) => boolean,
): Found | null {
  const found = anyRoot(set & ~bit(bass), EXACT);
  return found && UPPER.has(found.type) && apart((bass - found.root + 12) % 12)
    ? found
    : null;
}

function find(set: number, bass: number): Found | null {
  const root = onBass(set, bass, EXACT);
  if (root) return root;
  const inverted = anyRoot(set, EXACT);
  if (inverted && INVERTED.has(inverted.type)) return inverted;
  return (
    // `F/G`, not `Fadd9/G`; but `C7(#9)/E`, not `Cm7/E`.
    over(set, bass, (up) => up === 2 || up === 5) ??
    onBass(set, bass, NO_FIFTH) ??
    inverted ??
    // The other third in the bass is no chord.
    over(set, bass, (up) => up !== 3 && up !== 4) ??
    anyRoot(set, NO_FIFTH)
  );
}

/** The chord `keys` (MIDI, any order) make, or null. */
export function chordName(keys: readonly number[]): NamedChord | null {
  if (keys.length === 0) return null;
  const lowest = Math.min(...keys);
  const bass = lowest % 12;
  const set = keys.reduce((s, key) => s | bit(key), 0);
  const notes = count(set);
  if (notes === 2 && set === (bit(bass) | bit(bass + 7)))
    return { symbol: `${ROOTS[bass]}5`, root: bass, bass: lowest };
  if (notes < 3) return null;
  const found = find(set, bass);
  if (!found) return null;
  const slash = found.root === bass ? '' : `/${ROOTS[bass]}`;
  return {
    symbol: `${ROOTS[found.root]}${found.type}${slash}`,
    root: found.root,
    bass: lowest,
  };
}

/** How it is shown: spelled for the song's key, with ♯ and ♭. */
export function showChord(symbol: string, key: string | null): string {
  const spelled =
    key !== null && parseKey(key) ? respellChord(symbol, key) : symbol;
  return spelled.replace(/#/g, '♯').replace(/b/g, '♭');
}

/** Semitones above the tonic → degree of the major scale and accidental. */
const MAJOR_DEGREES = 'Ⅰ ♯Ⅰ Ⅱ ♭Ⅲ Ⅲ Ⅳ ♯Ⅳ Ⅴ ♭Ⅵ Ⅵ ♭Ⅶ Ⅶ'.split(' ');
const MINOR_DEGREES = 'Ⅰ ♭Ⅱ Ⅱ ♭Ⅲ Ⅲ Ⅳ ♭Ⅴ Ⅴ ♭Ⅵ Ⅵ ♭Ⅶ Ⅶ'.split(' ');

/** The root's degree in `key` (`♭Ⅵ`), or null without a usable key. */
export function degreeOf(root: number, key: string | null): string | null {
  const parsed = key === null ? null : parseKey(key);
  const tonic = parsed && chordTones(parsed.tonic + parsed.accidental)?.root;
  if (!parsed || tonic === null || tonic === undefined) return null;
  const degrees = parsed.minor ? MINOR_DEGREES : MAJOR_DEGREES;
  return degrees[(root - tonic + 12) % 12];
}
