/**
 * Setlists on the web (docs/proposals-and-parents-design.md §5 「Web 版の
 * 画面」): a setlist is a parent project whose text is a `.bandset`
 * (`bandset.ts` reads it). It goes through the same machinery as a song —
 * draft, device sync, the mainline exported as a file on Drive — told apart
 * by its id: `set-<uuid>` (a song id is a bare uuid or `drive-<fileId>`), so
 * its file is `<name>.bandset` and its project is founded as a parent.
 *
 * The edits here change one line at a time and keep every other line as
 * written (meta, comments, unknown settings), like the reader keeps them.
 */
import { bandsetMeta, parseBandset, type SetNext } from './bandset';
import { keyFifths } from './transpose';
import type { SongEntry } from './syncTypes';

export const SET_ID_PREFIX = 'set-';
export const SET_FILE_EXT = '.bandset';
export const UNTITLED_SET = '無題のセットリスト';

export function isSetId(id: string): boolean {
  return id.startsWith(SET_ID_PREFIX);
}

export function newSetId(uuid: string = crypto.randomUUID()): string {
  return SET_ID_PREFIX + uuid;
}

export type SetKind = 'setlist' | 'album' | 'medley' | 'practice';

/** 用途: only a label on the name (decided 2026-12-09). */
export const SET_KINDS: readonly { value: SetKind; label: string }[] = [
  { value: 'setlist', label: 'セットリスト' },
  { value: 'album', label: 'アルバム' },
  { value: 'medley', label: 'メドレー' },
  { value: 'practice', label: '練習セット' },
];

export function setKindLabel(kind: string): string {
  return SET_KINDS.find((k) => k.value === kind)?.label ?? 'セットリスト';
}

export function newSetText(title = '新しいセットリスト'): string {
  return `{title: ${clean(title)}}\n{kind: setlist}\n`;
}

/** Whether a text is a `.bandset` rather than a song (for list summaries). */
export function looksLikeBandset(text: string): boolean {
  return (
    /^\s*\{\s*song\s*:/im.test(text) ||
    /^\s*\{\s*kind\s*:\s*(setlist|album|medley|practice)\s*\}/im.test(text)
  );
}

/** The list's title / 「セットリスト ・ 5 曲」 / every song title. */
export function setSummary(text: string): {
  title: string;
  summary: string;
  parts: string;
} {
  const set = parseBandset(text);
  const titles = set.songs.map((s) => s.title || '（曲名なし）');
  return {
    title: bandsetMeta(set, 'title').trim() || UNTITLED_SET,
    summary: `${setKindLabel(bandsetMeta(set, 'kind'))} ・ ${set.songs.length} 曲`,
    parts: titles.join('、'),
  };
}

/** A song's key from its list entry (「C ・ ♩=100 ・ 4/4」), if it has one. */
export function entryKey(entry: SongEntry | undefined): string | undefined {
  const first = entry?.summary.split(' ・ ')[0]?.trim();
  return first && keyFifths(first) !== null ? first : undefined;
}

/** 「♩=96」 of a song's list entry. */
export function entryTempo(entry: SongEntry | undefined): number | undefined {
  const m = /♩=(\d+(?:\.\d+)?)/.exec(entry?.summary ?? '');
  return m ? Number(m[1]) : undefined;
}

/** How a song leads into the next one, in words (absent = 止まって待つ). */
export function nextLabel(next: SetNext | undefined): string {
  switch (next?.kind) {
    case undefined:
      return '止まって待つ';
    case 'attacca':
      return 'すぐ続ける';
    case 'gap':
      return `${next.seconds} 秒あける`;
    case 'count':
      return `${next.beats} 拍数えてから`;
  }
}

/** A value as it may stand in a `{song: … | …}` field. */
function clean(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '｜')
    .replace(/\{/g, '｛')
    .replace(/\}/g, '｝')
    .trim();
}

type Lines = { bom: string; eol: string; lines: string[] };

function linesOf(text: string): Lines {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const body = text.slice(bom.length);
  return {
    bom,
    eol: body.includes('\r\n') ? '\r\n' : '\n',
    lines: body.split(/\r?\n/),
  };
}

function textOf({ bom, eol, lines }: Lines): string {
  return bom + lines.join(eol);
}

const DIRECTIVE = /^\s*\{\s*([A-Za-z][\w-]*)\s*(?::(.*?))?\s*\}\s*$/;

/** Field list of a song line, or null when the line is not a song. */
function songFields(line: string): string[] | null {
  const m = DIRECTIVE.exec(line);
  if (!m || m[1].toLowerCase() !== 'song' || m[2] === undefined) return null;
  const fields = m[2]
    .trim()
    .split('|')
    .map((f) => f.trim());
  return fields[0] === '' ? null : fields;
}

/** Line numbers of the song lines, in order (as `parseBandset` reads them). */
function songLines(l: Lines): number[] {
  const at: number[] = [];
  l.lines.forEach((line, i) => {
    if (songFields(line)) at.push(i);
  });
  return at;
}

/** Sets the first `{name: …}` line, or adds one after the first meta lines. */
export function setBandsetMeta(
  text: string,
  name: string,
  value: string,
): string {
  const l = linesOf(text);
  const line = `{${name}: ${clean(value)}}`;
  const i = l.lines.findIndex((s) => {
    const m = DIRECTIVE.exec(s);
    return m !== null && m[1].toLowerCase() === name && !songFields(s);
  });
  if (i >= 0) {
    l.lines[i] = line;
  } else {
    // After the leading directives (title / kind …), before the songs.
    let at = 0;
    while (
      at < l.lines.length &&
      DIRECTIVE.test(l.lines[at]) &&
      !songFields(l.lines[at])
    ) {
      at++;
    }
    l.lines.splice(at, 0, line);
  }
  return textOf(l);
}

export type SetSongPatch = {
  title?: string;
  /** 0 / undefined removes it. */
  transpose?: number;
  tempo?: number;
  next?: SetNext;
  memo?: string;
};

const PATCH_KEYS = ['transpose', 'tempo', 'next', 'memo'] as const;

function nextText(next: SetNext): string {
  switch (next.kind) {
    case 'attacca':
      return 'attacca';
    case 'gap':
      return `gap ${next.seconds}s`;
    case 'count':
      return `count ${next.beats}`;
  }
}

function valueOf(
  key: (typeof PATCH_KEYS)[number],
  p: SetSongPatch,
): string | null {
  switch (key) {
    case 'transpose':
      return p.transpose ? String(p.transpose) : null;
    case 'tempo':
      return p.tempo ? String(p.tempo) : null;
    case 'next':
      return p.next ? nextText(p.next) : null;
    case 'memo': {
      const memo = clean(p.memo ?? '');
      return memo === '' ? null : memo;
    }
  }
}

/** A new song line. */
export function songLine(
  song: string,
  title: string,
  p: SetSongPatch = {},
): string {
  const fields = [clean(song), clean(title)];
  for (const key of PATCH_KEYS) {
    const v = valueOf(key, p);
    if (v !== null) fields.push(`${key}: ${v}`);
  }
  return `{song: ${fields.join(' | ')}}`;
}

/**
 * Changes the settings named in `patch` on the `index`-th song (a key
 * present with `undefined` removes it); other fields stay as written.
 */
export function updateSetSong(
  text: string,
  index: number,
  patch: SetSongPatch,
): string {
  const l = linesOf(text);
  const at = songLines(l)[index];
  if (at === undefined) return text;
  const fields = songFields(l.lines[at])!;
  if ('title' in patch) fields[1] = clean(patch.title ?? '');
  while (fields.length < 2) fields.push('');
  const keyOf = (f: string) => f.slice(0, f.indexOf(':')).trim().toLowerCase();
  for (const key of PATCH_KEYS) {
    if (!(key in patch)) continue;
    const v = valueOf(key, patch);
    const isKey = (f: string, n: number) =>
      n >= 2 && f.includes(':') && keyOf(f) === key;
    const i = fields.findIndex(isKey);
    // A hand-written line may repeat a key: only the first counts, so the
    // later ones go, or they would show once the first is removed.
    for (let n = fields.length - 1; n > i && i >= 0; n--) {
      if (isKey(fields[n], n)) fields.splice(n, 1);
    }
    if (v === null) {
      if (i >= 0) fields.splice(i, 1);
    } else if (i >= 0) {
      fields[i] = `${key}: ${v}`;
    } else {
      fields.push(`${key}: ${v}`);
    }
  }
  l.lines[at] = `{song: ${fields.join(' | ')}}`;
  return textOf(l);
}

/** Adds a song after the last song line (or at the end). */
export function addSetSong(text: string, song: string, title: string): string {
  const l = linesOf(text);
  const at = songLines(l);
  const line = songLine(song, title);
  if (at.length > 0) {
    l.lines.splice(at[at.length - 1] + 1, 0, line);
  } else {
    // Before the trailing empty line a final newline leaves.
    let end = l.lines.length;
    while (end > 0 && l.lines[end - 1].trim() === '') end--;
    if (end > 0) l.lines.splice(end, 0, '', line);
    else l.lines.splice(0, 0, line);
    if (l.lines[l.lines.length - 1] !== '') l.lines.push('');
  }
  return textOf(l);
}

export function removeSetSong(text: string, index: number): string {
  const l = linesOf(text);
  const at = songLines(l)[index];
  if (at === undefined) return text;
  l.lines.splice(at, 1);
  return textOf(l);
}

/** Moves the `from`-th song to be the `to`-th; the other lines stay put. */
export function moveSetSong(text: string, from: number, to: number): string {
  const l = linesOf(text);
  const at = songLines(l);
  if (from === to || at[from] === undefined || at[to] === undefined)
    return text;
  const songs = at.map((i) => l.lines[i]);
  const [moved] = songs.splice(from, 1);
  songs.splice(to, 0, moved);
  at.forEach((i, n) => {
    l.lines[i] = songs[n];
  });
  return textOf(l);
}
