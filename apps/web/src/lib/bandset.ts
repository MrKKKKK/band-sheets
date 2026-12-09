/**
 * `.bandset`: a parent project's text (setlist, album, medley: #178,
 * docs/proposals-and-parents-design.md §5). ChordPro-like, one line per
 * entry:
 *
 * ```text
 * {title: 2027 春ライブ}
 * {kind: setlist}
 *
 * {song: a1b2c3 | 夜明けの歌 | base: latest | transpose: -2 | tempo: 96 | next: attacca}
 * {song: d4e5f6 | 帰り道 | base: <heads, comma-separated> | next: gap 8s}
 * ```
 *
 * The Rust core cuts the same text into blocks (`split_parent` in
 * crates/core/src/blocks.rs, one line per block) by the rules here; the
 * shared fixtures (`crates/core/tests/fixtures/*.bandset`) are checked
 * from both sides (bandsetFixtures.test.ts). Change both together.
 *
 * - `{song: <id> | …}` with a non-empty id (first `|` field, trimmed) is a
 *   song; the second field is its title (a display copy), the rest are
 *   `<key>: <value>` settings (first of each key wins, unknown ones and
 *   values that do not read are ignored, the line is kept as written).
 * - Another directive with a non-empty value is meta, the first of its
 *   name (lowercased).
 * - Any other non-blank line is kept in `other` and otherwise ignored.
 *
 * Transpose and tempo are settings of the parent only: the song's own
 * mainline is never rewritten (decided 2026-12-09).
 */
import { parseDirective } from './parseSong';

/** How a song leads into the next one. */
export type SetNext =
  | { kind: 'attacca' }
  | { kind: 'gap'; seconds: number }
  | { kind: 'count'; beats: number };

export interface SetSong {
  /** The song's id (its project). */
  song: string;
  /** Display copy of the song's title ('' when not written). */
  title: string;
  /** 'latest' follows the song's mainline; heads pin a version. */
  base: 'latest' | string[];
  /** Semitones, -12…12. */
  transpose?: number;
  /** BPM; absent = the song's own. */
  tempo?: number;
  next?: SetNext;
  memo?: string;
  /** The line as written, without its line terminator. */
  line: string;
}

export interface Bandset {
  /** `[name, value]` in file order, first of each name. */
  meta: [string, string][];
  songs: SetSong[];
  /** Lines the reader ignores (comments, repeats, unknown text). */
  other: string[];
}

const HEAD = /^[0-9a-f]{64}$/;

function readNext(value: string): SetNext | undefined {
  if (value === 'attacca') return { kind: 'attacca' };
  const gap = /^gap\s+(\d+(?:\.\d+)?)s?$/.exec(value);
  if (gap) return { kind: 'gap', seconds: Number(gap[1]) };
  const count = /^count\s+(\d+)$/.exec(value);
  if (count) return { kind: 'count', beats: Number(count[1]) };
  return undefined;
}

function readSong(value: string, line: string): SetSong | undefined {
  const fields = value.split('|').map((f) => f.trim());
  const song = fields[0];
  if (song === '') return undefined;
  const entry: SetSong = { song, title: fields[1] ?? '', base: 'latest', line };
  const seen = new Set<string>();
  for (const field of fields.slice(2)) {
    const colon = field.indexOf(':');
    if (colon < 0) continue;
    const key = field.slice(0, colon).trim().toLowerCase();
    const v = field.slice(colon + 1).trim();
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === 'base') {
      const heads = v.split(',').map((h) => h.trim());
      if (v !== 'latest' && heads.every((h) => HEAD.test(h))) {
        entry.base = heads;
      }
    } else if (key === 'transpose' && /^[+-]?\d{1,2}$/.test(v)) {
      const n = Number(v);
      if (n >= -12 && n <= 12) entry.transpose = n;
    } else if (key === 'tempo' && /^\d{1,3}(?:\.\d+)?$/.test(v)) {
      const n = Number(v);
      if (n > 0) entry.tempo = n;
    } else if (key === 'next') {
      const next = readNext(v);
      if (next) entry.next = next;
    } else if (key === 'memo' && v !== '') {
      entry.memo = v;
    }
  }
  return entry;
}

export function parseBandset(text: string): Bandset {
  const set: Bandset = { meta: [], songs: [], other: [] };
  const seen = new Set<string>();
  const body = text.startsWith('﻿') ? text.slice(1) : text;
  for (const line of body.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const d = parseDirective(line);
    if (d?.value !== undefined && d.name === 'song') {
      const song = readSong(d.value, line);
      if (song) set.songs.push(song);
      else set.other.push(line);
    } else if (d?.value && !seen.has(d.name)) {
      seen.add(d.name);
      set.meta.push([d.name, d.value]);
    } else {
      set.other.push(line);
    }
  }
  return set;
}

/** The value of meta `name` ('' when absent). */
export function bandsetMeta(set: Bandset, name: string): string {
  return set.meta.find(([n]) => n === name)?.[1] ?? '';
}
