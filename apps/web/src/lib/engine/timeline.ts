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
import type { ClipEdge, ClipEdges } from '../clipEdit';
import type { Song } from '../song';
import {
  blobNameOk,
  formatAt,
  formatBarBeat,
  isClipTrack,
  MIDI_KIND,
  MIDI_NAME,
  setClipField,
  type BarBeat,
  type ClipAt,
  type FadeCurve,
  type TimelineClip,
} from '../timeline';
import type { BarInfo } from '../viewerSections';
import type { EngineCommands } from './engine';
import { TICKS_PER_QUARTER, type EngineSong } from './songParts';

/** Why a clip does not play. */
export type ClipProblem =
  /** Not the first clip with its id. */
  | 'duplicate'
  /** Its blob's name is not a hash name (never opened). */
  | 'blobName'
  /** Neither `bar` nor `at` gives a place. */
  | 'noPlace'
  /** No `in` or no `len`: which frames to play is not known (D6-2). */
  | 'noRange'
  /** Its track is missing, or neither an `audio` nor a `midi` track. */
  | 'notAudio';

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
  /** On a MIDI track (D11): a `.mid`, its `in` / `len` in ticks. */
  midi?: true;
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

/**
 * The beat `tick` is in, as bar.beat (the inverse of `tickOf`, rounded down
 * to the beat's start; bars past the end go on at the last bar's size).
 */
export function placeOfTick(song: EngineSong, tick: number): BarBeat {
  let bar = 1;
  let start = 0;
  for (;;) {
    const length = barTicks(sizeOf(song, bar));
    if (tick < start + length) break;
    start += length;
    bar += 1;
  }
  const beat = Math.floor((tick - start) / beatTicks(sizeOf(song, bar))) + 1;
  return { bar, beat };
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
  const tracks = song.timeline?.tracks ?? [];
  return (song.timeline?.clips ?? []).map((clip) => {
    const track = tracks.find((t) => t.id === clip.track && !t.duplicate);
    const plays = track !== undefined && isClipTrack(track);
    const midi = track?.kind === MIDI_KIND;
    const nameOk = plays
      ? midi
        ? MIDI_NAME.test(clip.blob)
        : blobNameOk(clip.blob)
      : MIDI_NAME.test(clip.blob) || blobNameOk(clip.blob);
    const atBar = clip.at && placeOfAt(engine, clip.at);
    const place = clip.bar ?? atBar;
    const check =
      clip.at !== undefined &&
      clip.bar !== undefined &&
      (atBar === undefined || !same(atBar, clip.bar));
    const problem: ClipProblem | undefined = clip.duplicate
      ? 'duplicate'
      : !nameOk
        ? 'blobName'
        : place === undefined
          ? 'noPlace'
          : clip.in === undefined || clip.len === undefined || clip.len < 1
            ? 'noRange'
            : !plays
              ? 'notAudio'
              : undefined;
    return {
      clip,
      ...(place ? { tick: tickOf(engine, place) + (clip.tick ?? 0) } : {}),
      ...(atBar ? { atBar } : {}),
      check,
      canFollow: atBar !== undefined,
      ...(midi ? { midi: true as const } : {}),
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

/**
 * What the engine does at one end of a clip (D14): a fade (frames of the
 * file), `join` = the clip goes on in the next one, null = a cut.
 */
export type EngineEdge = { fade: number; curve: FadeCurve } | 'join' | null;

/** A clip as the engine plays it (`clip.set`, D6-2; docs/recording-design.md §2). */
export interface EngineClip {
  id: string;
  /** Its track's id (M / S in the arrange view silence a track's clips). */
  track: string;
  /** The blob's name: the desktop turns it into the file's path. */
  blob: string;
  /** Frames of the file: the first one played, and how many. */
  in: number;
  len: number;
  tick: number;
  /** dB (the clip line's; 0 when it has none). */
  gain: number;
  mute: boolean;
  /** Played backwards (D14). */
  reverse?: true;
  /** What happens where it is heard to begin and to end (absent = a cut). */
  start?: EngineEdge;
  end?: EngineEdge;
}

/** 「フェードなし」 is a cut too: the engine keeps it from clicking. */
function engineEdge(edge: ClipEdge | undefined): EngineEdge {
  if (!edge || edge.kind === 'plain') return null;
  if (edge.kind === 'join') return 'join';
  return edge.frames > 0 ? { fade: edge.frames, curve: edge.curve } : null;
}

/**
 * The audio clips the engine gets: the ones that play (no `problem`; the
 * MIDI ones are in `engineMidi`). One its line
 * mutes (an older take) stays out, so it takes none of the engine's room
 * for clips, and is loaded when it is turned on (#303, §2); a track's M / S
 * mutes a loaded clip (`loadClips`). `edges` = what happens at their ends
 * (`songEdges`, by clip id).
 */
export function engineClips(
  places: readonly ClipPlace[],
  edges: ReadonlyMap<string, ClipEdges> = new Map(),
): EngineClip[] {
  const out: EngineClip[] = [];
  for (const p of places) {
    const { clip, tick } = p;
    if (p.midi || p.problem || tick === undefined || clip.mute) continue;
    if (clip.in === undefined || clip.len === undefined) continue;
    out.push({
      id: clip.id,
      track: clip.track,
      blob: clip.blob,
      in: clip.in,
      len: clip.len,
      tick,
      gain: clip.gain ?? 0,
      mute: false,
      ...(clip.reverse ? { reverse: true as const } : {}),
      start: engineEdge(edges.get(clip.id)?.start),
      end: engineEdge(edges.get(clip.id)?.end),
    });
  }
  return out;
}

/**
 * What the engine was sent of each clip, by id (`clipParams` as JSON; after
 * `FAILED` when it could not take it).
 */
export type SentClips = ReadonlyMap<string, string>;

const FAILED = '!';

export interface ClipsLoaded {
  sent: Map<string, string>;
  /** Clips whose blob has not come into the sync folder yet. */
  waiting: string[];
  /** Clips the engine could not read, with why. */
  failed: { id: string; error: string }[];
}

/**
 * `clip.set`'s params. `silent` mutes the clip without changing its line:
 * every clip at a practice speed (clips are not stretched,
 * recording-design.md §9 3), a track's clips when its M / S say so (D6-3).
 */
export function clipParams(
  project: string,
  clip: EngineClip,
  silent: boolean,
): Record<string, unknown> {
  return {
    project,
    id: clip.id,
    blob: clip.blob,
    in: clip.in,
    len: clip.len,
    tick: clip.tick,
    gain: clip.gain,
    mute: clip.mute || silent,
    ...(clip.reverse ? { reverse: true } : {}),
    // Always said: what is not given stays in the engine.
    start: clip.start ?? null,
    end: clip.end ?? null,
    // Its track's channel (D7-1: the track's fader, pan and sends).
    track: clip.track,
  };
}

/**
 * Removes the clips the song no longer has (`clip.remove`) and answers
 * `sent` without them. Done before the channels are sent (D7-1): a clip
 * gone from a track frees the track's slot for a new one. It also frees room
 * for clips, so the ones that failed count as not sent then (#303: muting
 * a clip makes room for another).
 */
export async function removeGoneClips(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  clips: readonly EngineClip[],
  sent: SentClips,
): Promise<Map<string, string>> {
  const ids = new Set(clips.map((c) => c.id));
  const kept = new Map<string, string>();
  for (const [id, key] of sent) {
    if (ids.has(id)) kept.set(id, key);
    else await engine.call('clip.remove', { project, id });
  }
  if (kept.size < sent.size)
    for (const [id, key] of kept) if (key.startsWith(FAILED)) kept.delete(id);
  return kept;
}

/**
 * Sends the clips that changed since `sent` (`clip.set`) and removes the
 * ones gone (`clip.remove`). A clip the desktop answers `{waiting: true}`
 * for is not counted as sent, so the next call sends it again; a clip the
 * engine could not take is (it is sent again once its line changes or
 * another clip goes).
 */
export async function loadClips(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  clips: readonly EngineClip[],
  sent: SentClips,
  silent: boolean,
  silentTracks: ReadonlySet<string> = new Set(),
): Promise<ClipsLoaded> {
  const next = new Map<string, string>();
  const waiting: string[] = [];
  const failed: ClipsLoaded['failed'] = [];
  sent = await removeGoneClips(engine, project, clips, sent);
  for (const clip of clips) {
    const params = clipParams(
      project,
      clip,
      silent || silentTracks.has(clip.track),
    );
    const key = JSON.stringify(params);
    const was = sent.get(clip.id);
    if (was === key || was === FAILED + key) {
      next.set(clip.id, was);
      continue;
    }
    try {
      const answer = await engine.call('clip.set', params);
      if ((answer as { waiting?: boolean } | null)?.waiting) {
        waiting.push(clip.id);
        // Still in the engine as it was before, if it was.
        if (was !== undefined) next.set(clip.id, was);
        continue;
      }
    } catch (e) {
      failed.push({ id: clip.id, error: String(e) });
      next.set(clip.id, FAILED + key);
      continue;
    }
    next.set(clip.id, key);
  }
  return { sent: next, waiting, failed };
}
