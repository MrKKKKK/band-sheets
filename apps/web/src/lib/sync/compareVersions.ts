/**
 * Issue #149: what the picker shows for one candidate of a conflicting
 * block, with what differs from the other candidate marked. Pure.
 */

import { META_ALIASES, parseChordLine, parseDirective } from '../parseSong';
import type { SongMeta } from '../song';
import type { SyncConflict } from './syncTypes';

export interface CompareSegment {
  chord?: string;
  lyrics: string;
  chordChanged: boolean;
  lyricsChanged: boolean;
}

/** One line of a block: chords over lyrics, or kept as text. */
export type CompareLine =
  | { kind: 'chords'; segments: CompareSegment[]; changed: boolean }
  | { kind: 'text'; text: string; changed: boolean };

export interface CompareRow {
  label: string;
  value: string;
  changed: boolean;
}

export type CompareView =
  | { kind: 'chart'; lines: CompareLine[] }
  | { kind: 'meta'; rows: CompareRow[] }
  | { kind: 'text'; lines: CompareLine[] };

const lines = (text: string): string[] => {
  const all = text.split('\n');
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  return all;
};

/**
 * For each line of `a`, the index of the line of `b` it is paired with:
 * equal lines by LCS, then the changed lines of a run in order with the
 * changed lines of `b` between the same equal lines; null when `b` has
 * none left there.
 */
export function pairLines(
  a: string[],
  b: string[],
): { other: number | null; same: boolean }[] {
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i][j] =
        a[i] === b[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: { other: number | null; same: boolean }[] = [];
  let i = 0;
  let j = 0;
  let runA: number[] = [];
  let runB: number[] = [];
  const closeRun = () => {
    runA.forEach((ai, k) => {
      out[ai] = { other: runB[k] ?? null, same: false };
    });
    runA = [];
    runB = [];
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      closeRun();
      out[i] = { other: j, same: true };
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      runB.push(j++);
    } else {
      runA.push(i++);
    }
  }
  closeRun();
  return out;
}

const isDirective = (line: string) => parseDirective(line) !== undefined;

function chordLine(
  line: string,
  other: string | null,
  changed: boolean,
): CompareLine {
  const segs = parseChordLine(line);
  const otherSegs = other === null ? [] : parseChordLine(other);
  return {
    kind: 'chords',
    changed,
    segments: segs.map((s, k) => {
      const o = otherSegs[k];
      return {
        chord: s.chord,
        lyrics: s.lyrics,
        chordChanged: changed && s.chord !== undefined && o?.chord !== s.chord,
        lyricsChanged: changed && s.lyrics !== '' && o?.lyrics !== s.lyrics,
      };
    }),
  };
}

function compareLines(text: string, other: string, chart: boolean) {
  const a = lines(text);
  const b = lines(other);
  const pairs = pairLines(a, b);
  const out: CompareLine[] = [];
  a.forEach((line, i) => {
    // A chart section's start / end lines say only which section it is.
    if (chart && isDirective(line) && pairs[i].same) return;
    const { other: j, same } = pairs[i];
    if (chart && !isDirective(line) && !line.trimStart().startsWith('#'))
      out.push(chordLine(line, j === null ? null : b[j], !same));
    else out.push({ kind: 'text', text: line, changed: !same });
  });
  return out;
}

const META_LABEL: Record<keyof SongMeta, string> = {
  title: '曲名',
  key: 'キー',
  tempo: 'テンポ',
  time: '拍子',
  palette: 'パレット',
};

function metaRows(text: string, other: string): CompareRow[] {
  const read = (t: string) =>
    lines(t).map((line) => {
      const d = parseDirective(line);
      const field = d ? META_ALIASES[d.name] : undefined;
      return field && d
        ? { label: META_LABEL[field], value: d.value ?? '' }
        : { label: '', value: line };
    });
  const mine = read(text);
  const theirs = read(other);
  return mine.map((r) => ({
    ...r,
    value: r.value === '' ? '（なし）' : r.value,
    changed: !theirs.some((t) => t.label === r.label && t.value === r.value),
  }));
}

/** Candidate `index` of `c`, marked where it differs from the shown one (or, for the shown one, from the other). */
export function compareView(c: SyncConflict, index: number): CompareView {
  const text = c.candidates[index] ?? '';
  const other = c.candidates[index === 0 ? 1 : 0] ?? '';
  switch (c.place) {
    case 'meta':
      // A setlist's meta line (#178) is one line: compared as text.
      if (c.label)
        return { kind: 'text', lines: compareLines(text, other, false) };
      return { kind: 'meta', rows: metaRows(text, other) };
    case 'chart':
      return { kind: 'chart', lines: compareLines(text, other, true) };
    default:
      return { kind: 'text', lines: compareLines(text, other, false) };
  }
}
