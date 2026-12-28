/**
 * Playing a setlist (#186; canvas 「セットリストの画面案（Web 版）」 boards 5,
 * 6, 8): what the viewer needs to know about the song it shows as the
 * `at`-th of a setlist — where it is, the songs before and after it that
 * can be played (missing ones are skipped), the list to jump to, the
 * setlist's transpose / tempo and what happens when it ends.
 */
import { bandsetMeta, type Bandset, type SetNext } from './bandset';
import { UNTITLED_SET, entryKey, setKindLabel } from './setlist';
import type { SongEntry } from './syncTypes';
import { displayKey, formatTranspose, transposeKey } from './transpose';

/** A song of the setlist by its place (1-based) and name. */
export interface SetStep {
  at: number;
  title: string;
}

/** One row of the 「曲へ飛ぶ」 list. */
export interface SetJumpItem extends SetStep {
  /** 「いま ・ F（−2）」, 「C」, 「見つかりません」. */
  detail: string;
  missing: boolean;
  current: boolean;
}

/**
 * When a song ends in auto mode: `go` = the next song starts at once (with
 * a count-in of `countIn` beats, 0 = none); `card` = the end card, with a
 * countdown of `seconds` or (null) waiting for 「今すぐ始める」.
 */
export type SetAfter =
  { kind: 'go'; countIn: number } | { kind: 'card'; seconds: number | null };

export interface SetPlayContext {
  /** The setlist's name. */
  name: string;
  /** 「セットリスト」「アルバム」…: the chips say whose setting it is. */
  kindLabel: string;
  at: number;
  total: number;
  prev: SetStep | null;
  next: SetStep | null;
  /** The next song's key as this setlist plays it: 「B♭ → A♭」, 「C」, ''. */
  nextKey: string;
  /** Missing songs between this one and `next`. */
  skipped: SetStep[];
  list: SetJumpItem[];
  /** This setlist's transpose of the song (absent = the viewer's own). */
  transpose?: number;
  /** This setlist's tempo of the song (absent = the song's). */
  tempo?: number;
  after: SetAfter;
}

/** What 「次の曲へ」 means at the end of auto-scroll. */
export function afterOf(next: SetNext | undefined): SetAfter {
  switch (next?.kind) {
    case 'attacca':
      return { kind: 'go', countIn: 0 };
    case 'count':
      return { kind: 'go', countIn: next.beats };
    case 'gap':
      return { kind: 'card', seconds: next.seconds };
    case undefined:
      return { kind: 'card', seconds: null };
  }
}

/** 「F（−2）」: a key as this setlist plays it. */
function playedKey(key: string | undefined, transpose: number): string {
  if (key === undefined) {
    return transpose === 0 ? '' : `移調 ${formatTranspose(transpose)}`;
  }
  if (transpose === 0) return displayKey(key);
  const to = transposeKey(key, transpose);
  return to === null
    ? `移調 ${formatTranspose(transpose)}`
    : `${displayKey(to)}（${formatTranspose(transpose)}）`;
}

/** 「B♭ → A♭」: the song's key and the one it is played in. */
function keyChange(key: string | undefined, transpose: number): string {
  if (key === undefined) return '';
  const to = transpose === 0 ? null : transposeKey(key, transpose);
  return to === null
    ? displayKey(key)
    : `${displayKey(key)} → ${displayKey(to)}`;
}

/**
 * The context of the `at`-th song (1-based), or null when the setlist has
 * no such song. `songs` = the songs on this device's list.
 */
export function setPlayContext(
  set: Bandset,
  songs: readonly SongEntry[],
  at: number,
): SetPlayContext | null {
  const entry = set.songs[at - 1];
  if (!entry) return null;
  const byId = new Map(songs.map((s) => [s.songId, s] as const));
  const steps = set.songs.map((s, i) => {
    const found = byId.get(s.song);
    return {
      at: i + 1,
      title: found?.title || s.title || '（曲名なし）',
      found,
      transpose: s.transpose ?? 0,
    };
  });
  const prev =
    steps
      .slice(0, at - 1)
      .reverse()
      .find((s) => s.found) ?? null;
  const later = steps.slice(at);
  const nextIdx = later.findIndex((s) => s.found);
  const next = nextIdx >= 0 ? later[nextIdx] : null;
  const skipped = (nextIdx >= 0 ? later.slice(0, nextIdx) : []).map(step);
  return {
    name: bandsetMeta(set, 'title').trim() || UNTITLED_SET,
    kindLabel: setKindLabel(bandsetMeta(set, 'kind')),
    at,
    total: set.songs.length,
    prev: prev && step(prev),
    next: next && step(next),
    nextKey: next ? keyChange(entryKey(next.found!), next.transpose) : '',
    skipped,
    list: steps.map((s) => {
      const key = s.found ? playedKey(entryKey(s.found), s.transpose) : '';
      const current = s.at === at;
      return {
        ...step(s),
        missing: !s.found,
        current,
        detail: !s.found
          ? '見つかりません'
          : current
            ? key
              ? `いま ・ ${key}`
              : 'いま'
            : key,
      };
    }),
    transpose: entry.transpose,
    tempo: entry.tempo,
    after: afterOf(entry.next),
  };
}

function step(s: SetStep): SetStep {
  return { at: s.at, title: s.title };
}

/** 「3 曲目「古い夜明け」は見つからないので飛ばします。」 ('' for none). */
export function skippedText(skipped: readonly SetStep[]): string {
  if (skipped.length === 0) return '';
  const names = skipped.map((s) => `${s.at} 曲目「${s.title}」`).join('、');
  return `${names}は見つからないので飛ばします。`;
}

/** 「移調 −2 ・ キー A♭（セットリスト）」. */
export function setTransposeChip(
  key: string | undefined,
  transpose: number,
  kindLabel: string,
): string {
  const to = key === undefined ? null : transposeKey(key, transpose);
  const keyPart = to === null ? '' : ` ・ キー ${displayKey(to)}`;
  return `移調 ${formatTranspose(transpose)}${keyPart}（${kindLabel}）`;
}

/**
 * What a move to another song of the setlist carries over: play mode
 * (fullscreen) and, at the end of auto-scroll, starting it again
 * (`countIn`: beats, 0 = none, null = the viewer's own setting).
 */
export interface SetCarry {
  playMode: boolean;
  autoStart?: { countIn: number | null };
}

/** A setlist as the viewer gets it: the context and how to move. */
export interface ViewerSet extends SetPlayContext {
  onGo: (at: number, carry: SetCarry) => void;
  /** No setlist bar: the frame around the viewer shows the songs (D8-5). */
  noBar?: boolean;
  /**
   * Play mode's fullscreen is this viewer's own, not the document's: the
   * viewer sits in the workspace or the pop-out (D8-5).
   */
  ownFullscreen?: boolean;
}
