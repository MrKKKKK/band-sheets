/**
 * Editing a clip beyond moving and trimming it (D14, #335; docs/
 * clip-edit-design.md): split, duplicate, and what happens at a clip's two
 * ends when it plays (written fades, crossfades, seams). Pure; each edit
 * gives the lines of ONE text edit. Crossfades and seams are never written:
 * they are worked out from the lines each time (`clipEdges`), so every
 * device gets the same ones and they follow a clip that moves.
 */
import {
  framesToTicks,
  movedShape,
  shapeLine,
  ticksToFrames,
  type ArrangeClip,
} from './arrange';
import { textHash } from './drive/songSync';
import {
  atOfPlace,
  placeOfTick,
  tickOf,
  type ClipPlace,
} from './engine/timeline';
import type { EngineSong } from './engine/songParts';
import {
  clipPlaceFields,
  formatFade,
  setClipFields,
  TIMELINE_ID,
  type ClipFade,
  type FadeCurve,
  type TimelineClip,
} from './timeline';

/** Frames of rounding between places that are meant to be the same. */
const SLACK = 2;
/** Neither side of a split may be shorter. */
const SHORTEST_SEC = 0.01;
/** How long the engine swaps the two sides of a seam. */
const SEAM_SEC = 0.005;

/**
 * `id` with `tail` behind it, or, when that is too long for an id, its hash
 * with it: cut short it could be another clip's.
 */
export function clipIdOrHash(id: string, tail: string): string {
  const made = `${id}${tail}`;
  return TIMELINE_ID.test(made)
    ? made
    : `x${textHash(id)}${textHash(`${id}#`)}${tail}`;
}

/**
 * The id of a clip made from `id`: `<id>-s2` (split) / `<id>-c2` (copy), the
 * first number not taken. Never random: two people who split one clip at
 * once then meet on one id, and get one right side to choose instead of two
 * that both sound. Named after the clip it came from, so that two people
 * who split different clips never meet.
 */
export function madeId(
  id: string,
  how: 's' | 'c',
  taken: ReadonlySet<string>,
): string {
  for (let n = 2; ; n++) {
    const made = clipIdOrHash(id, `-${how}${n}`);
    if (!taken.has(made)) return made;
  }
}

/** `at` / `bar` / `tick` of a clip that starts at `tick`. */
export function placeFieldsAt(song: EngineSong, tick: number) {
  const place = placeOfTick(song, tick);
  return clipPlaceFields(
    atOfPlace(song, place),
    place,
    tick - tickOf(song, place),
  );
}

/** A fade of a clip that is now `len` long: no longer than it. */
function fadeWithin(fade: ClipFade | undefined, len: number) {
  return fade && formatFade({ ...fade, frames: Math.min(fade.frames, len) });
}

export interface SplitClip {
  /** The clip's own line, now only its first part. */
  left: string;
  /** The new line of the rest. */
  right: string;
  rightId: string;
}

/**
 * The clip cut in two at `tick` (a whole tick: both sides are counted from
 * it, so they meet); undefined when it is not inside the clip. The fade in
 * stays on the left, the fade out on the right; everything else is on both.
 */
export function splitClip(
  c: ArrangeClip,
  song: EngineSong,
  tick: number,
  taken: ReadonlySet<string>,
): SplitClip | undefined {
  const { clip } = c.place;
  const at = Math.round(tick);
  const start = clip.in ?? 0;
  const len = clip.len ?? 0;
  const first = c.midi
    ? at - c.tick
    : ticksToFrames(at - c.tick, c.rate, song.tempo);
  const shortest = Math.max(1, Math.ceil(c.rate * SHORTEST_SEC));
  if (first < shortest || len - first < shortest) return undefined;
  const rest = len - first;
  // Played backwards, what is heard first is the end of the range.
  const [leftIn, rightIn] =
    clip.reverse && !c.midi ? [start + rest, start] : [start, start + first];
  const rightId = madeId(clip.id, 's', taken);
  // Fades are an audio clip's; a MIDI line keeps what it says.
  const fades = (own: 'in' | 'out', frames: number) =>
    c.midi
      ? {}
      : {
          fadein: undefined,
          fadeout: undefined,
          ...(own === 'in'
            ? { fadein: fadeWithin(clip.fadeIn, frames) }
            : { fadeout: fadeWithin(clip.fadeOut, frames) }),
        };
  const left = setClipFields(clip, {
    ...(leftIn === start ? {} : { in: String(leftIn) }),
    len: String(first),
    ...fades('in', first),
  });
  const right = setClipFields(
    { ...clip, id: rightId },
    {
      ...placeFieldsAt(song, at),
      in: String(rightIn),
      len: String(rest),
      ...fades('out', rest),
    },
  );
  return { left, right, rightId };
}

/**
 * A copy of the clip right behind it: as many whole beats later as it is
 * long (a beat at least), as far off the beat as the clip itself.
 */
export function duplicateClip(
  c: ArrangeClip,
  song: EngineSong,
  taken: ReadonlySet<string>,
): { line: string; id: string; tick: number } {
  const { clip } = c.place;
  const place = placeOfTick(song, c.tick);
  const beat = tickOf(song, place);
  const slack = c.midi ? 0 : framesToTicks(SLACK, c.rate, song.tempo);
  const end = beat + c.ticks - slack;
  let to = tickOf(song, { bar: place.bar, beat: place.beat + 1 });
  if (end > to) {
    const last = placeOfTick(song, end);
    to = tickOf(song, last);
    if (to < end) to = tickOf(song, { bar: last.bar, beat: last.beat + 1 });
  }
  const tick = to + (c.tick - beat);
  const id = madeId(clip.id, 'c', taken);
  return {
    // The copy was not recorded with the others (`rec`, D17).
    line: setClipFields(
      { ...clip, id },
      { ...placeFieldsAt(song, tick), rec: undefined },
    ),
    id,
    tick,
  };
}

/** The clip's line put onto the nearest beat; undefined when it is on one. */
export function onBeatLine(
  c: ArrangeClip,
  song: EngineSong,
): string | undefined {
  return shapeLine(c, song, movedShape(c, song, c.tick, c.place.clip.track));
}

/** What happens at one end of a clip when it plays. */
export type ClipEdge =
  /** Nothing: the engine keeps the cut from clicking by itself. */
  | { kind: 'plain' }
  /** A fade its line writes (`frames` 0 = 「フェードなし」). */
  | { kind: 'written'; frames: number; curve: FadeCurve }
  /** Crossfaded with the clip `with`, which it overlaps. */
  | { kind: 'cross'; frames: number; curve: FadeCurve; with: string }
  /** It goes on in the clip `with`: one sound that was split. */
  | { kind: 'join'; with: string };

export interface ClipEdges {
  start: ClipEdge;
  end: ClipEdge;
}

/** Where two clips of a track sound at once. */
export interface ClipOverlap {
  /** The one that begins first, and the other. */
  first: string;
  second: string;
  /** Ticks. */
  from: number;
  to: number;
  /**
   * `cross` = the ends there fade unless their lines say otherwise;
   * `inside` = one lies within the other, `many` = a third clip sounds
   * there too: both as they are.
   */
  state: 'cross' | 'inside' | 'many';
}

/** An audio clip that sounds, as `clipEdges` reads it. */
export interface EdgeClip {
  clip: TimelineClip;
  tick: number;
  /** Its file's rate; unknown = only its written fades count. */
  rate?: number;
}

interface Span {
  clip: TimelineClip;
  in: number;
  len: number;
  rate: number;
  from: number;
  to: number;
  slack: number;
}

const written = (fade: ClipFade | undefined): ClipEdge =>
  fade ? { kind: 'written', ...fade } : { kind: 'plain' };

/** The file's frame heard `frames` after the clip's start. */
function heardAt(s: Span, frames: number): number {
  return s.clip.reverse ? s.in + s.len - frames : s.in + frames;
}

const near = (a: number, b: number, slack: number) => Math.abs(a - b) <= slack;

/** They play one sound on, side by side: `b` begins where `a` stops. */
function seam(a: Span, b: Span): boolean {
  const shortest = a.rate * SEAM_SEC;
  return (
    a.clip.blob === b.clip.blob &&
    Boolean(a.clip.reverse) === Boolean(b.clip.reverse) &&
    near(a.to, b.from, Math.max(a.slack, b.slack)) &&
    near(heardAt(a, a.len), heardAt(b, 0), SLACK) &&
    !a.clip.fadeOut &&
    !b.clip.fadeIn &&
    a.len >= shortest &&
    b.len >= shortest
  );
}

/** Two fades no longer together than the clip (`len` frames). */
function fitted({ start, end }: ClipEdges, len: number): ClipEdges {
  const framesOf = (e: ClipEdge) => ('frames' in e ? e.frames : 0);
  const sum = framesOf(start) + framesOf(end);
  if (sum <= len) return { start, end };
  const fit = (e: ClipEdge): ClipEdge =>
    'frames' in e ? { ...e, frames: Math.floor((e.frames * len) / sum) } : e;
  return { start: fit(start), end: fit(end) };
}

/**
 * What happens at the ends of the clips that sound on ONE track (audio, not
 * muted), and where they overlap (docs/clip-edit-design.md §3):
 *
 * - Two that overlap with one's end and the other's beginning crossfade over
 *   all of it, unless a third sounds there too. The same place of one file
 *   fades straight (its sum stays level), other sounds `fast`.
 * - What a line writes wins at that end; 0 = no fade there.
 * - Two sides of a split are a seam, as long as nothing else is at it.
 */
export function clipEdges(
  clips: readonly EdgeClip[],
  tempo: number,
): { edges: Map<string, ClipEdges>; overlaps: ClipOverlap[] } {
  const edges = new Map<string, ClipEdges>();
  const spans: Span[] = [];
  for (const { clip, tick, rate } of clips) {
    edges.set(clip.id, {
      start: written(clip.fadeIn),
      end: written(clip.fadeOut),
    });
    if (rate === undefined) continue;
    const len = clip.len ?? 0;
    spans.push({
      clip,
      in: clip.in ?? 0,
      len,
      rate,
      from: tick,
      to: tick + framesToTicks(len, rate, tempo),
      slack: framesToTicks(SLACK, rate, tempo),
    });
  }
  spans.sort((a, b) => a.from - b.from);
  const widest = Math.max(0, ...spans.map((s) => s.slack));
  /** How long both sound, more than a rounding's worth. */
  const together = (a: Span, b: Span) => {
    const from = Math.max(a.from, b.from);
    const to = Math.min(a.to, b.to);
    return to - from > Math.max(a.slack, b.slack) ? { from, to } : undefined;
  };
  const overlaps: ClipOverlap[] = [];
  const pairs: [Span, Span][] = [];
  spans.forEach((a, i) => {
    for (const b of spans.slice(i + 1)) {
      const slack = Math.max(a.slack, b.slack);
      if (b.from > a.to + widest) break;
      pairs.push([a, b]);
      const both = together(a, b);
      if (!both) continue;
      const inside = b.to <= a.to + slack || b.from <= a.from + slack;
      // Three that overlap two by two all sound at one time.
      const many = spans.some(
        (c) => c !== a && c !== b && together(a, c) && together(b, c),
      );
      const state = inside ? 'inside' : many ? 'many' : 'cross';
      overlaps.push({
        first: a.clip.id,
        second: b.clip.id,
        ...both,
        state,
      });
      if (state !== 'cross') continue;
      const framesIn = (s: Span) =>
        Math.min(s.len, ticksToFrames(both.to - both.from, s.rate, tempo));
      const same =
        a.clip.blob === b.clip.blob &&
        Boolean(a.clip.reverse) === Boolean(b.clip.reverse) &&
        near(heardAt(a, a.len - framesIn(a)), heardAt(b, 0), SLACK);
      const curve: FadeCurve = same ? 'line' : 'fast';
      if (!a.clip.fadeOut)
        edges.get(a.clip.id)!.end = {
          kind: 'cross',
          frames: framesIn(a),
          curve,
          with: b.clip.id,
        };
      if (!b.clip.fadeIn)
        edges.get(b.clip.id)!.start = {
          kind: 'cross',
          frames: framesIn(b),
          curve,
          with: a.clip.id,
        };
    }
  });
  for (const [a, b] of pairs) {
    const end = edges.get(a.clip.id)!;
    const start = edges.get(b.clip.id)!;
    if (end.end.kind !== 'plain' || start.start.kind !== 'plain') continue;
    if (!seam(a, b)) continue;
    end.end = { kind: 'join', with: b.clip.id };
    start.start = { kind: 'join', with: a.clip.id };
  }
  for (const { clip } of clips)
    edges.set(clip.id, fitted(edges.get(clip.id)!, clip.len ?? 0));
  return { edges, overlaps };
}

/** `clipEdges` of several tracks together. */
export interface SongEdges {
  edges: ReadonlyMap<string, ClipEdges>;
  overlaps: readonly ClipOverlap[];
}

/**
 * `clipEdges` of every audio track of a song, by clip id: only the clips
 * that play (`resolveClips`), not the muted ones. `tempo` = the song's own,
 * the only one clips sound at.
 */
export function songEdges(
  places: readonly ClipPlace[],
  tempo: number,
): ReadonlyMap<string, ClipEdges> {
  return songOverlaps(places, tempo).edges;
}

/** `songEdges`, with where the clips of a track overlap. */
export function songOverlaps(
  places: readonly ClipPlace[],
  tempo: number,
): SongEdges {
  const tracks = new Map<string, EdgeClip[]>();
  for (const { clip, tick, midi, problem } of places) {
    if (midi || problem || tick === undefined || clip.mute) continue;
    const clips = tracks.get(clip.track) ?? [];
    clips.push({ clip, tick, rate: clip.rate });
    tracks.set(clip.track, clips);
  }
  const all = [...tracks.values()].map((clips) => clipEdges(clips, tempo));
  return {
    edges: new Map(all.flatMap(({ edges }) => [...edges])),
    overlaps: all.flatMap(({ overlaps }) => overlaps),
  };
}

/** The clips (of every track) that go on from the one before them, by id. */
export function seamClips(
  clips: readonly ArrangeClip[],
  tempo: number,
): Set<string> {
  const out = new Set<string>();
  const edges = songEdges(
    clips.map((c) => c.place),
    tempo,
  );
  for (const [id, { start }] of edges) if (start.kind === 'join') out.add(id);
  // A MIDI clip is in ticks: exact.
  const midi = clips.filter((c) => c.midi && !c.place.clip.mute);
  for (const b of midi) {
    const { id, track, blob, in: start } = b.place.clip;
    const goesOn = midi.some(
      ({ tick, ticks, place: { clip } }) =>
        clip.track === track &&
        clip.blob === blob &&
        tick + ticks === b.tick &&
        (clip.in ?? 0) + (clip.len ?? 0) === (start ?? 0),
    );
    if (goesOn) out.add(id);
  }
  return out;
}

// --- Fades, direction and level, as they are edited ----------------------

/** The end a fade is at, as it is heard (a reversed clip's too). */
export type FadeSide = 'in' | 'out';

export const FADE_CURVES: readonly FadeCurve[] = ['line', 'fast', 'slow'];

/** The clip's line with this fade; undefined = nothing written (自動). */
export function fadeLine(
  clip: TimelineClip,
  side: FadeSide,
  fade: ClipFade | undefined,
): string {
  return setClipFields(clip, {
    [side === 'in' ? 'fadein' : 'fadeout']: fade && formatFade(fade),
  });
}

/** The longest fade at `side`: up to the one written at the other end. */
export function longestFade(clip: TimelineClip, side: FadeSide): number {
  const other = side === 'in' ? clip.fadeOut : clip.fadeIn;
  return Math.max(0, (clip.len ?? 0) - (other?.frames ?? 0));
}

/** What a clip's end does now; a muted clip's is what its line says. */
export function edgeAt(
  clip: TimelineClip,
  side: FadeSide,
  { edges }: SongEdges,
): ClipEdge {
  const { start, end } =
    edges.get(clip.id) ??
    fitted(
      { start: written(clip.fadeIn), end: written(clip.fadeOut) },
      clip.len ?? 0,
    );
  return side === 'in' ? start : end;
}

/** The overlap a clip's end is in: one that crossfades, else one that cannot. */
export function overlapAt(
  c: ArrangeClip,
  side: FadeSide,
  { overlaps }: SongEdges,
): ClipOverlap | undefined {
  const { id } = c.place.clip;
  const cross = overlaps.find(
    (o) => o.state === 'cross' && id === (side === 'in' ? o.second : o.first),
  );
  if (cross) return cross;
  const end = side === 'in' ? c.tick : c.tick + c.ticks;
  return overlaps.find(
    (o) =>
      o.state !== 'cross' &&
      (o.first === id || o.second === id) &&
      end >= o.from - 1 &&
      end <= o.to + 1,
  );
}

/** The clip's line played the other way round; its range stays. */
export function reverseLine(clip: TimelineClip): string {
  return setClipFields(clip, { reverse: clip.reverse ? undefined : '1' });
}

/** Where 「ノーマライズ」 puts a clip's loudest sample (dBFS). */
const NORMAL_DB = -1;
/** A clip's gain goes no higher. */
const MAX_GAIN_DB = 24;

/**
 * The gain that puts a clip whose loudest sample is `peak` (dBFS) at −1
 * dBFS, in tenths and never over it; `capped` = the limit came first, and
 * the loudest sample is then `top`.
 */
export function normalGain(peak: number): {
  db: number;
  top: number;
  capped: boolean;
} {
  const want = Math.floor((NORMAL_DB - peak) * 10 + 1e-6) / 10;
  const db = Math.min(MAX_GAIN_DB, Math.max(-60, want));
  return { db, top: peak + db, capped: want > MAX_GAIN_DB };
}

/** How loud a fade in is `x` (0–1) of the way, as the engine plays it. */
export function fadeGain(curve: FadeCurve, x: number): number {
  if (curve === 'fast') return Math.sin((x * Math.PI) / 2);
  if (curve === 'slow') return 1 - Math.cos((x * Math.PI) / 2);
  return x;
}

/** A fade's curve as an SVG line: `w` wide from `x`, loudest at the top. */
export function fadePath(
  curve: FadeCurve,
  side: FadeSide,
  x: number,
  w: number,
  h: number,
): string {
  const steps = curve === 'line' ? 1 : 16;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const at = i / steps;
    const gain = fadeGain(curve, side === 'in' ? at : 1 - at);
    return `${i === 0 ? 'M' : 'L'}${(x + at * w).toFixed(1)} ${((1 - gain) * h).toFixed(1)}`;
  }).join('');
}
