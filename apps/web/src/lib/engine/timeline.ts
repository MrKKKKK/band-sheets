/**
 * Where a song's audio clips are now (D6-1, #242; docs/timeline-design.md
 * §4). The text keeps two places per clip: `at` (a section's label, which
 * time it is, bar.beat inside it) and `bar` (bar.beat from the song's
 * start, as it was when the clip was put). Bars are counted here, on the
 * web side, from the same sections the viewer and the engine use
 * (`songToEngine`), so bar N is bar N everywhere.
 *
 * A clip never moves by itself when the form changes: it plays at `bar`
 * and is marked 「要確認」 when `at` no longer gives the same place, or no
 * place at all (its section is gone or now shorter). The person then picks
 * 「セクションに合わせてずらす」 (`followSection`: `bar` from `at`) or
 * 「この位置のままにする」 (`keepPlace`: `at` from `bar`), each one line edit.
 */
import type { Song } from '../song';
import {
  blobNameOk,
  formatAt,
  formatBarBeat,
  setClipField,
  type BarBeat,
  type ClipAt,
  type TimelineClip,
} from '../timeline';
import type { BarInfo } from '../viewerSections';
import { TICKS_PER_QUARTER, type EngineSong } from './songParts';

/** Why a clip does not play. */
export type ClipProblem =
  /** Not the first clip with its id. */
  | 'duplicate'
  /** Its blob's name is not a hash name (never opened). */
  | 'blobName'
  /** Neither `bar` nor `at` gives a place. */
  | 'noPlace';

export interface ClipPlace {
  clip: TimelineClip;
  /** Where it plays, in engine ticks (absent: it has no place). */
  tick?: number;
  /** Where `at` puts it now (absent: no `at`, or its section is gone / shorter). */
  atBar?: BarBeat;
  /** 「要確認」: `at` and `bar` disagree, or `at` no longer reads. */
  check: boolean;
  /** 「セクションに合わせてずらす」 is possible (`at` gives a place). */
  canFollow: boolean;
  problem?: ClipProblem;
}

const WHOLE = TICKS_PER_QUARTER * 4;

function barTicks(bar: BarInfo): number {
  return Math.round((bar.num * WHOLE) / bar.den);
}

function beatTicks(bar: BarInfo): number {
  return Math.round(WHOLE / bar.den);
}

/** A bar's time signature; past the song's end, the last bar's (else 4/4). */
function sizeOf(song: EngineSong, bar: number): BarInfo {
  return song.barSizes[bar - 1] ?? song.barSizes.at(-1) ?? { num: 4, den: 4 };
}

/** The tick bar.beat starts at (bars past the end go on at the last bar's size). */
export function tickOf(song: EngineSong, place: BarBeat): number {
  let tick = 0;
  for (let b = 1; b < place.bar; b++) tick += barTicks(sizeOf(song, b));
  return tick + (place.beat - 1) * beatTicks(sizeOf(song, place.bar));
}

/** The song's bar.beat of `at`, or undefined when its section is gone or shorter. */
export function placeOfAt(song: EngineSong, at: ClipAt): BarBeat | undefined {
  let n = 0;
  for (const section of song.sections) {
    if (section.label !== at.label) continue;
    n += 1;
    if (n !== at.n) continue;
    if (at.bar > section.bars) return undefined;
    return { bar: section.firstBar + at.bar - 1, beat: at.beat };
  }
  return undefined;
}

/** `at` for a song bar.beat: the section it is in (undefined past the song's end). */
export function atOfPlace(
  song: EngineSong,
  place: BarBeat,
): ClipAt | undefined {
  const count = new Map<string, number>();
  for (const section of song.sections) {
    const n = (count.get(section.label) ?? 0) + 1;
    count.set(section.label, n);
    const last = section.firstBar + section.bars - 1;
    if (place.bar >= section.firstBar && place.bar <= last) {
      return {
        label: section.label,
        n,
        bar: place.bar - section.firstBar + 1,
        beat: place.beat,
      };
    }
  }
  return undefined;
}

function same(a: BarBeat, b: BarBeat): boolean {
  return a.bar === b.bar && a.beat === b.beat;
}

/** Every clip of the song with where it is now. */
export function resolveClips(song: Song, engine: EngineSong): ClipPlace[] {
  return (song.timeline?.clips ?? []).map((clip) => {
    const atBar = clip.at && placeOfAt(engine, clip.at);
    const place = clip.bar ?? atBar;
    const check =
      clip.at !== undefined &&
      clip.bar !== undefined &&
      (atBar === undefined || !same(atBar, clip.bar));
    const problem: ClipProblem | undefined = clip.duplicate
      ? 'duplicate'
      : !blobNameOk(clip.blob)
        ? 'blobName'
        : place === undefined
          ? 'noPlace'
          : undefined;
    return {
      clip,
      ...(place ? { tick: tickOf(engine, place) } : {}),
      ...(atBar ? { atBar } : {}),
      check,
      canFollow: atBar !== undefined,
      ...(problem ? { problem } : {}),
    };
  });
}

/** 「セクションに合わせてずらす」: the clip's line with `bar` from `at`. */
export function followSection(place: ClipPlace): string | undefined {
  if (!place.atBar) return undefined;
  return setClipField(place.clip, 'bar', formatBarBeat(place.atBar));
}

/**
 * 「この位置のままにする」: the clip's line with `at` from `bar` (taken off
 * when `bar` is past the song's end).
 */
export function keepPlace(
  place: ClipPlace,
  engine: EngineSong,
): string | undefined {
  const bar = place.clip.bar;
  if (!bar) return undefined;
  const at = atOfPlace(engine, bar);
  return setClipField(place.clip, 'at', at && formatAt(at));
}
