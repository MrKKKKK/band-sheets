/**
 * A chord symbol as notes, for the engine's chord part (D5-2, #231). Reads
 * the common forms written in charts: a root (`C`, `F#`, `Bb`, `B♭`), a
 * quality (`m`, `dim`, `aug`, `sus2`, `sus4`, `5`, `6`, `7`, `M7` / `maj7`,
 * `m7-5` / `m7b5` / `ø`, `dim7`, `add9`, `9`, `11`, `13`), tensions in
 * parentheses (`C7(9,13)`, `C7(b9)`) and a slash bass (`C/E`). What it does
 * not read is null (the chord is then silent, never guessed).
 */

/** Pitch classes of the letters. */
const LETTER: Record<string, number> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

export interface ChordTones {
  /** Pitch class of the root, 0 = C. */
  root: number;
  /** Pitch class of the bass (the slash note, else the root). */
  bass: number;
  /** Semitones above the root, ascending, starting with 0. */
  intervals: number[];
}

function pitchClass(letter: string, accidental: string): number | null {
  const base = LETTER[letter];
  if (base === undefined) return null;
  const shift =
    accidental === '#' || accidental === '♯'
      ? 1
      : accidental === 'b' || accidental === '♭'
        ? -1
        : 0;
  return (base + shift + 12) % 12;
}

const ROOT = /^([A-G])([#b♯♭]?)/;

/** Tension names → semitones above the root. */
const TENSIONS: Record<string, number> = {
  b9: 13,
  '9': 14,
  '#9': 15,
  '11': 17,
  '#11': 18,
  b13: 20,
  '13': 21,
  '-9': 13,
  '+9': 15,
  '+11': 18,
  '-13': 20,
  '6': 9,
};

/** Reads `symbol`, or null when it is not a chord this reader knows. */
export function chordTones(symbol: string): ChordTones | null {
  const text = symbol
    .trim()
    .replace(/^\((.*)\)$/, '$1')
    .replace(/♯/g, '#')
    .replace(/♭/g, 'b');
  const head = ROOT.exec(text);
  if (!head) return null;
  const root = pitchClass(head[1], head[2]);
  if (root === null) return null;
  let rest = text.slice(head[0].length);

  let bass = root;
  const slash = /\/([A-G])([#b]?)$/.exec(rest);
  if (slash) {
    const b = pitchClass(slash[1], slash[2]);
    if (b === null) return null;
    bass = b;
    rest = rest.slice(0, slash.index);
  }

  const tensions: number[] = [];
  const paren = /\(([^)]*)\)$/.exec(rest);
  // `Cm(maj7)` is a quality written in parentheses, not a tension.
  if (paren && /^(maj7|M7|△7)$/.test(paren[1])) {
    rest = rest.slice(0, paren.index) + paren[1];
  } else if (paren) {
    for (const t of paren[1].split(/[,\s]+/).filter(Boolean)) {
      const v = TENSIONS[t];
      if (v === undefined) return null;
      tensions.push(v);
    }
    rest = rest.slice(0, paren.index);
  }

  const q = rest;
  let third: number | null = 4;
  let fifth = 7;
  let seventh: number | null = null;
  const extra: number[] = [];

  // The quality, longest names first.
  let pos = 0;
  const read = (re: RegExp): boolean => {
    const m = re.exec(q.slice(pos));
    if (!m) return false;
    pos += m[0].length;
    return true;
  };
  if (read(/^(m7-5|m7b5|ø7?|φ)/)) {
    third = 3;
    fifth = 6;
    seventh = 10;
  } else if (read(/^(dim7|°7|o7)/)) {
    third = 3;
    fifth = 6;
    seventh = 9;
  } else if (read(/^(dim|°|o)(?![a-z])/)) {
    third = 3;
    fifth = 6;
  } else if (read(/^(aug|\+)(?![0-9])/)) {
    fifth = 8;
  } else if (read(/^(mM7|mmaj7|m△7)/)) {
    third = 3;
    seventh = 11;
  } else if (read(/^(m|min|-)(?!aj)/)) {
    third = 3;
  }
  if (read(/^(maj7|M7|△7|△(?!9)|Maj7)/)) seventh = 11;
  else if (read(/^(maj9|M9|△9)/)) {
    seventh = 11;
    extra.push(14);
  } else if (read(/^13/)) {
    seventh ??= 10;
    extra.push(14, 21);
  } else if (read(/^11/)) {
    seventh ??= 10;
    extra.push(14, 17);
  } else if (read(/^9/)) {
    seventh ??= 10;
    extra.push(14);
  } else if (read(/^7/)) seventh ??= 10;
  else if (read(/^69/)) extra.push(9, 14);
  else if (read(/^6/)) extra.push(9);
  else if (read(/^5/)) third = null;
  if (read(/^sus2/)) third = 2;
  else if (read(/^sus4|^sus/)) third = 5;
  if (read(/^add9|^add2/)) extra.push(14);
  if (read(/^add11|^add4/)) extra.push(17);
  if (read(/^(-5|b5)/)) fifth = 6;
  else if (read(/^(\+5|#5)/)) fifth = 8;
  if (pos !== q.length) return null;

  const set = new Set<number>([0, fifth]);
  if (third !== null) set.add(third);
  if (seventh !== null) set.add(seventh);
  for (const v of [...extra, ...tensions]) set.add(v);
  return { root, bass, intervals: [...set].sort((a, b) => a - b) };
}

/**
 * MIDI keys to play `tones`: the root between C3 (48) and B3 (59), the rest
 * stacked above it.
 */
export function chordKeys(tones: ChordTones): number[] {
  const root = 48 + tones.root;
  return tones.intervals.map((i) => root + i);
}

/** The bass note's MIDI key, between E1 (28) and D#2 (39). */
export function bassKey(tones: ChordTones): number {
  return 28 + ((tones.bass - 4 + 12) % 12);
}
