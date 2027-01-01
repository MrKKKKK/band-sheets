/**
 * The arrange view (D6-3a, #242; docs/arrange-design.md, canvas 「ICE
 * デスクトップUI案」 › Arrange): pure helpers. Places are engine ticks (960
 * a quarter note), drawn linearly: a bar is as wide as it is long, so the
 * clips, the score's parts and the playhead line up with what plays.
 */
import type { Song } from './song';
import type { EnginePart, EngineSong } from './engine/songParts';
import { TICKS_PER_QUARTER } from './engine/songParts';
import {
  atOfPlace,
  placeOfTick,
  resolveClips,
  tickOf,
  type ClipPlace,
} from './engine/timeline';
import {
  clipPlaceFields,
  MIDI_KIND,
  RETURN_KIND,
  isClipTrack,
  setClipField,
  setClipFields,
  type MidiSound,
  type TimelineTrack,
} from './timeline';
import type { PartMutes } from './engine/session';
import type { BlobNote } from './engine/engine';

/** Pixels per quarter note, the zoom steps (− / ＋, Ctrl + wheel). */
export const ARRANGE_ZOOMS = [4, 6, 8, 12, 16, 24, 32, 48, 64] as const;
export const DEFAULT_ARRANGE_ZOOM = 12;

/** The next zoom step in or out (`dir` +1 / −1), kept within the steps. */
export function zoomStep(zoom: number, dir: 1 | -1): number {
  if (dir > 0)
    return ARRANGE_ZOOMS.find((z) => z > zoom) ?? ARRANGE_ZOOMS.at(-1)!;
  return [...ARRANGE_ZOOMS].reverse().find((z) => z < zoom) ?? ARRANGE_ZOOMS[0];
}

/** Pixels from the song's start to `tick` at `zoom`. */
export function xOfTick(tick: number, zoom: number): number {
  return (tick / TICKS_PER_QUARTER) * zoom;
}

/** The tick at `x` pixels (not snapped). */
export function tickOfX(x: number, zoom: number): number {
  return Math.max(0, (x / zoom) * TICKS_PER_QUARTER);
}

/** The start of the beat `tick` is in (what a click on the ruler seeks to). */
export function beatStart(song: EngineSong, tick: number): number {
  return tickOf(song, placeOfTick(song, tick));
}

export interface ArrangeBar {
  /** 1-based. */
  bar: number;
  tick: number;
  ticks: number;
  /** The beats' ticks (a beat of the bar's time signature). */
  beatTicks: number;
}

/** Bars 1… until `untilTick` is covered (past the song: the last bar's size). */
export function arrangeBars(song: EngineSong, untilTick: number): ArrangeBar[] {
  const out: ArrangeBar[] = [];
  const end = Math.max(untilTick, song.endTick, 1);
  for (let bar = 1, tick = 0; tick < end; bar++) {
    const size = song.barSizes[bar - 1] ??
      song.barSizes.at(-1) ?? { num: 4, den: 4 };
    const beatTicks = Math.round((TICKS_PER_QUARTER * 4) / size.den);
    const ticks = beatTicks * size.num;
    out.push({ bar, tick, ticks, beatTicks });
    tick += ticks;
  }
  return out;
}

export interface ArrangeSection {
  label: string;
  /** 1 = the first section with this label (what a clip's `at` names). */
  n: number;
  firstBar: number;
  bars: number;
  startTick: number;
  endTick: number;
  /** A clip tied to it is 「要確認」. */
  check: boolean;
}

export interface ArrangeClip {
  place: ClipPlace;
  tick: number;
  /** Its length in ticks at the song's own tempo. */
  ticks: number;
  /**
   * The blob's sample rate used for the length. A MIDI clip's `in` / `len`
   * are ticks (D11): as many of them a second as the song's tempo has, so
   * that all that moves and trims clips works on both.
   */
  rate: number;
  /** On a MIDI track. */
  midi?: true;
}

export interface ArrangeTrack {
  id: string;
  name: string;
  /** A MIDI track's sound (D11); none = an audio track. */
  sound?: MidiSound;
  clips: ArrangeClip[];
}

export interface ArrangeModel {
  sections: ArrangeSection[];
  bars: ArrangeBar[];
  /** Where the drawing ends (the song, or the last clip, whichever is later). */
  endTick: number;
  /** The audio and MIDI tracks in the text's order, each with the clips that play. */
  tracks: ArrangeTrack[];
  /**
   * Clips that do not play (timeline-design.md §2: a missing track or
   * one of another kind, no place, no range, a repeated id, a bad blob name): the
   * 「その他」 row.
   */
  others: ClipPlace[];
  /**
   * Tracks that are not used (a repeated id, a kind this app does not know):
   * 「その他」 too. A return (D7-1) is known: the MIX view shows it.
   */
  otherTracks: TimelineTrack[];
  parts: EnginePart[];
}

/** A rate when neither the clip line nor the peaks say one. */
export const ASSUMED_RATE = 48000;

/** Frames → ticks at the song's tempo (the practice speed changes nothing). */
export function framesToTicks(
  frames: number,
  rate: number,
  tempo: number,
): number {
  return (frames / rate) * (tempo / 60) * TICKS_PER_QUARTER;
}

/** Ticks a second at `tempo`: a MIDI clip's `rate`. */
export function tickRate(tempo: number): number {
  return (tempo / 60) * TICKS_PER_QUARTER;
}

/**
 * The view of a song. `rateOf` = a blob's rate when its peaks came (for
 * clip lines without `rate`).
 */
export function arrangeModel(
  song: Song,
  engine: EngineSong,
  rateOf: (blob: string) => number | undefined = () => undefined,
): ArrangeModel {
  const places = resolveClips(song, engine);
  const used = (song.timeline?.tracks ?? []).filter(
    (t) => !t.duplicate && isClipTrack(t),
  );
  const tracks: ArrangeTrack[] = used.map((t) => ({
    id: t.id,
    name: t.name,
    ...(t.kind === MIDI_KIND ? { sound: t.sound ?? 'chords' } : {}),
    clips: [],
  }));
  const others: ClipPlace[] = [];
  let endTick = engine.endTick;
  for (const place of places) {
    const track = tracks.find((t) => t.id === place.clip.track);
    const { clip, tick } = place;
    if (place.problem || !track || tick === undefined) {
      others.push(place);
      continue;
    }
    const rate = place.midi
      ? tickRate(engine.tempo)
      : (clip.rate ?? rateOf(clip.blob) ?? ASSUMED_RATE);
    const ticks = place.midi
      ? (clip.len ?? 0)
      : framesToTicks(clip.len ?? 0, rate, engine.tempo);
    track.clips.push({
      place,
      tick,
      ticks,
      rate,
      ...(place.midi ? { midi: true } : {}),
    });
    endTick = Math.max(endTick, tick + ticks);
  }
  const seen = new Map<string, number>();
  const sections: ArrangeSection[] = engine.sections.map((s, i) => {
    const n = (seen.get(s.label) ?? 0) + 1;
    seen.set(s.label, n);
    const next = engine.sections[i + 1];
    return {
      label: s.label,
      n,
      firstBar: s.firstBar,
      bars: s.bars,
      startTick: s.startTick,
      endTick: next ? next.startTick : engine.endTick,
      check: false,
    };
  });
  for (const place of places) {
    if (!place.check || place.problem) continue;
    const at = place.clip.at;
    const named = at
      ? sections.find((s) => s.label === at.label && s.n === at.n)
      : undefined;
    const tick = place.tick;
    const holding =
      named ??
      (tick === undefined
        ? undefined
        : sections.find((s) => s.startTick <= tick && tick < s.endTick));
    if (holding) holding.check = true;
  }
  return {
    sections,
    bars: arrangeBars(engine, endTick),
    endTick,
    tracks,
    others,
    otherTracks: (song.timeline?.tracks ?? []).filter(
      (t) => t.duplicate || (!isClipTrack(t) && t.kind !== RETURN_KIND),
    ),
    parts: engine.parts,
  };
}

/** A row's key for M / S: a score part or a track. */
export type RowKey = `part:${string}` | `track:${string}`;

export const partKey = (id: string): RowKey => `part:${id}`;
export const trackKey = (id: string): RowKey => `track:${id}`;

/** Whether a row sounds: not muted, and soloed when anything is. */
export function audible(
  key: RowKey,
  muted: boolean,
  solo: readonly RowKey[],
): boolean {
  return !muted && (solo.length === 0 || solo.includes(key));
}

/**
 * The solos of rows the song still has: a soloed row that went (an edit,
 * another device's change) would otherwise silence everything.
 */
export function presentSolo(
  solo: readonly RowKey[],
  partIds: readonly string[],
  trackIds: readonly string[],
): RowKey[] {
  const here = new Set<string>([
    ...partIds.map(partKey),
    ...trackIds.map(trackKey),
  ]);
  return solo.filter((k) => here.has(k));
}

/** The parts' mutes the engine gets: the M's, and every part a solo leaves out. */
export function soundingPartMutes(
  parts: readonly EnginePart[],
  mutes: PartMutes,
  solo: readonly RowKey[],
): PartMutes {
  return Object.fromEntries(
    parts.map((p) => [
      p.id,
      !audible(partKey(p.id), Boolean(mutes[p.id]), solo),
    ]),
  );
}

/** The tracks that do not sound (M, or left out by a solo). */
export function silentTracks(
  trackIds: readonly string[],
  mutes: PartMutes,
  solo: readonly RowKey[],
): Set<string> {
  return new Set(
    trackIds.filter((id) => !audible(trackKey(id), Boolean(mutes[id]), solo)),
  );
}

/**
 * The SVG path of a clip's waveform: one vertical stroke per column, the
 * largest peak of the frames it covers, mirrored around the middle.
 * `from` / `frames` = the clip's range in the blob, `every` = frames per peak.
 */
export function waveformPath(
  peaks: Uint8Array,
  every: number,
  from: number,
  frames: number,
  columns: number,
  height: number,
): string {
  const cols = Math.max(0, Math.floor(columns));
  if (cols === 0 || frames <= 0 || every <= 0) return '';
  const mid = height / 2;
  let d = '';
  for (let c = 0; c < cols; c++) {
    const a = Math.floor((from + (c * frames) / cols) / every);
    const b = Math.max(
      a + 1,
      Math.ceil((from + ((c + 1) * frames) / cols) / every),
    );
    let top = 0;
    for (let i = a; i < b && i < peaks.length; i++) {
      if (peaks[i] > top) top = peaks[i];
    }
    const h = Math.max(0.5, (top / 255) * mid);
    d += `M${c + 0.5} ${(mid - h).toFixed(1)}V${(mid + h).toFixed(1)}`;
  }
  return d;
}

export interface NoteMark {
  tick: number;
  ticks: number;
  /** 0 (top) … 1 (bottom): the highest key on top. */
  y: number;
}

/** A part's notes as thin lines (canvas 「譜面から」: the notes' places only). */
export function noteMarks({
  notes,
}: {
  notes: readonly (readonly [number, number, number, number])[];
}): NoteMark[] {
  if (notes.length === 0) return [];
  let low = Infinity;
  let high = -Infinity;
  for (const [, , key] of notes) {
    low = Math.min(low, key);
    high = Math.max(high, key);
  }
  const span = high - low;
  return notes.map(([tick, ticks, key]) => ({
    tick,
    ticks,
    y: span === 0 ? 0.5 : (high - key) / span,
  }));
}

/**
 * The notes of a MIDI clip's file that the clip plays (as the core's
 * `MidiClip::cut`), from the clip's start.
 */
export function clipNotes(
  notes: readonly BlobNote[],
  from: number,
  len: number,
): BlobNote[] {
  return notes
    .filter(([at]) => at >= from && at < from + len)
    .map(([at, ticks, key, velocity]) => [
      at - from,
      Math.min(ticks, from + len - at),
      key,
      velocity,
    ]);
}

/** How long `ticks` from `tick` are, in whole bars and beats of the song. */
export function barsAndBeats(
  song: EngineSong,
  tick: number,
  ticks: number,
): { bars: number; beats: number } {
  const from = placeOfTick(song, tick);
  const to = placeOfTick(song, tick + ticks);
  const bars = to.bar - from.bar;
  const beats = to.beat - from.beat;
  if (beats >= 0 || bars === 0) return { bars, beats: Math.max(0, beats) };
  const size = song.barSizes[from.bar - 1] ??
    song.barSizes.at(-1) ?? { num: 4 };
  return { bars: bars - 1, beats: beats + size.num };
}

/**
 * Where to scroll to keep the playhead in sight while playing: null while
 * it is inside the visible part (with a margin), else a page on, the
 * playhead a little from the left.
 */
export function followScroll(
  scrollLeft: number,
  width: number,
  playheadX: number,
): number | null {
  const margin = Math.min(40, width / 10);
  if (playheadX >= scrollLeft && playheadX <= scrollLeft + width - margin) {
    return null;
  }
  return Math.max(0, playheadX - width / 10);
}

// --- Editing clips (D6-3b, docs/arrange-design.md §3) ---------------------

/** Frames of rounding a trim allows (a beat is rarely whole frames). */
const SLACK = 2;

/** The start of the beat after the one `tick` is in. */
function nextBeat(song: EngineSong, tick: number): number {
  const p = placeOfTick(song, tick);
  return tickOf(song, { bar: p.bar, beat: p.beat + 1 });
}

/** The beat start nearest `tick` (never before the song's start). */
export function snapTick(song: EngineSong, tick: number): number {
  if (tick <= 0) return 0;
  const start = beatStart(song, tick);
  const next = nextBeat(song, tick);
  return tick - start <= next - tick ? start : next;
}

/**
 * The beat start one beat (or, with `bar`, one bar: the same beat, or the
 * bar's last when it has fewer) before / after `tick`; off the beat, the
 * beat it is in is the one before.
 */
export function stepTick(
  song: EngineSong,
  tick: number,
  dir: 1 | -1,
  bar = false,
): number {
  const p = placeOfTick(song, tick);
  if (bar) {
    const to = Math.max(1, p.bar + dir);
    const first = tickOf(song, { bar: to, beat: 1 });
    const beats = Math.round(
      (tickOf(song, { bar: to + 1, beat: 1 }) - first) /
        (tickOf(song, { bar: to, beat: 2 }) - first),
    );
    return tickOf(song, { bar: to, beat: Math.min(p.beat, beats) });
  }
  if (dir > 0) return nextBeat(song, tick);
  const start = tickOf(song, p);
  // Off the beat: the beat it is in comes first.
  if (start < tick || start === 0) return start;
  return beatStart(song, start - 1);
}

/** Ticks → frames at the song's tempo (rounded). */
export function ticksToFrames(
  ticks: number,
  rate: number,
  tempo: number,
): number {
  return Math.round((ticks / TICKS_PER_QUARTER) * (60 / tempo) * rate);
}

/** A playing clip's place and range, as a drag shows it before it is written. */
export interface ClipShape {
  tick: number;
  ticks: number;
  in: number;
  len: number;
  track: string;
}

export function shapeOf(c: ArrangeClip): ClipShape {
  const { clip } = c.place;
  return {
    tick: c.tick,
    ticks: c.ticks,
    in: clip.in ?? 0,
    len: clip.len ?? 0,
    track: clip.track,
  };
}

/**
 * The clip moved to the beat nearest `tick` (not before 1.1), on `track`;
 * `fine` (D14) = to `tick` itself, off the beat too.
 */
export function movedShape(
  c: ArrangeClip,
  song: EngineSong,
  tick: number,
  track: string,
  fine = false,
): ClipShape {
  const to = fine ? Math.max(0, Math.round(tick)) : snapTick(song, tick);
  return { ...shapeOf(c), tick: to, track };
}

/** The shortest a fine trim leaves a clip. */
const SHORTEST_SEC = 0.01;

/**
 * The clip with its start or end moved to the beat nearest `tick`: never
 * shorter than a beat (of the bar it starts in), its start never before
 * the blob's first frame (nor 1.1), its end never past the blob's last
 * (`blobFrames`; unknown = it can only get shorter). `fine` (D14) = to
 * `tick` itself, 10 ms long at least. A clip played backwards begins with
 * the end of its range, so its start moves that end and its end `in`.
 */
export function trimmedShape(
  c: ArrangeClip,
  song: EngineSong,
  edge: 'start' | 'end',
  tick: number,
  blobFrames?: number,
  fine = false,
): ClipShape {
  const shape = shapeOf(c);
  const { rate } = c;
  const reverse = Boolean(c.place.clip.reverse) && !c.midi;
  // A MIDI clip is kept in ticks: exact.
  const toTicks = (frames: number) =>
    c.midi ? frames : framesToTicks(frames, rate, song.tempo);
  const toFrames = (ticks: number) =>
    c.midi ? ticks : ticksToFrames(ticks, rate, song.tempo);
  const slack = c.midi ? 0 : SLACK;
  const shortest = Math.min(
    shape.len,
    Math.max(1, Math.ceil(rate * SHORTEST_SEC)),
  );
  // How much more of the blob there is before and after the range.
  const after =
    blobFrames === undefined
      ? 0
      : Math.max(0, blobFrames - shape.in - shape.len);
  const [room, roomAtEnd] = reverse ? [after, shape.in] : [shape.in, after];
  if (edge === 'end') {
    // The first beat a whole beat after its start, also off the beat.
    let first = nextBeat(song, c.tick);
    if (beatStart(song, c.tick) < c.tick) first = nextBeat(song, first);
    const least = fine
      ? shortest
      : Math.min(shape.len, toFrames(first - c.tick));
    const to = fine ? Math.round(tick) : snapTick(song, tick);
    const len = Math.min(
      shape.len + roomAtEnd,
      Math.max(least, toFrames(to - c.tick)),
    );
    return {
      ...shape,
      in: reverse ? shape.in + shape.len - len : shape.in,
      len,
      ticks: toTicks(len),
    };
  }
  let start: number;
  if (fine) {
    const first = Math.max(0, Math.ceil(c.tick - toTicks(room)));
    const last = Math.floor(c.tick + toTicks(shape.len - shortest));
    start = Math.max(first, Math.min(last, Math.round(tick)));
  } else {
    // On a beat, within the blob, a beat before the end at least. Checked in
    // whole frames (as the line keeps them), a frame or two of rounding
    // allowed: a beat is rarely a whole number of frames.
    const fits = (at: number) => {
      const moved = toFrames(at - c.tick);
      const beat = toFrames(nextBeat(song, at) - at);
      return (
        room + moved >= -slack &&
        shape.len - moved >= Math.min(shape.len, beat) - slack
      );
    };
    start = snapTick(song, tick);
    // A clip off the beat may have no beat to go to on that side.
    if (start < c.tick) {
      while (start < c.tick && !fits(start)) start = nextBeat(song, start);
      if (start > c.tick) return shape;
    } else {
      while (start > c.tick && !fits(start)) start = stepTick(song, start, -1);
      if (start < c.tick) return shape;
    }
  }
  if (start === c.tick) return shape;
  const moved = Math.max(-room, toFrames(start - c.tick));
  const len = shape.len - moved;
  if (len < 1) return shape;
  return {
    ...shape,
    tick: start,
    in: reverse ? shape.in : shape.in + moved,
    len,
    ticks: toTicks(len),
  };
}

/**
 * The clip's line for `shape` (`bar` and `at` again from the song's form
 * now when it moved: past the last section `at` goes), or undefined when
 * nothing changed.
 */
export function shapeLine(
  c: ArrangeClip,
  song: EngineSong,
  shape: ClipShape,
): string | undefined {
  const { clip } = c.place;
  const changes: Record<string, string | undefined> = {};
  if (shape.tick !== c.tick) {
    const place = placeOfTick(song, shape.tick);
    const off = shape.tick - tickOf(song, place);
    Object.assign(changes, clipPlaceFields(atOfPlace(song, place), place, off));
  }
  if (shape.in !== clip.in) changes.in = String(shape.in);
  if (shape.len !== clip.len) changes.len = String(shape.len);
  const track = shape.track !== clip.track ? shape.track : undefined;
  if (Object.keys(changes).length === 0 && track === undefined)
    return undefined;
  return setClipFields(clip, changes, track);
}

/** A clip's gain as the line keeps it: −60…+24 dB in tenths; 0 is not written. */
export function gainValue(db: number): string | undefined {
  if (!Number.isFinite(db)) return undefined;
  const v = Math.round(Math.min(24, Math.max(-60, db)) * 10) / 10;
  return v === 0 ? undefined : String(v);
}

/** Takes of one place on a MIDI track: one sounds, the others are muted. */
export interface TakeGroup {
  /** The one that sounds, on top; with all of them muted the last line's. */
  top: ArrangeClip;
  /** All of them, in the text's order. */
  takes: ArrangeClip[];
  /** They are the passes of one loop recording (each says which). */
  passes: boolean;
}

/** They share more than a rounding's worth of time. */
function overlap(a: ArrangeClip, b: ArrangeClip): boolean {
  return (
    Math.min(a.tick + a.ticks, b.tick + b.ticks) - Math.max(a.tick, b.tick) >= 1
  );
}

/**
 * The places of a track (its `clips`) that have more than one take (D11,
 * docs/midi-design.md §4): a clip that sounds with the muted ones under it.
 * Clips that sound at once are one place, once there is a muted one.
 */
export function takeGroups(clips: readonly ArrangeClip[]): TakeGroup[] {
  const muted = clips.filter((c) => c.place.clip.mute);
  const groups: TakeGroup[] = [];
  // The muted clips no group has yet.
  const left = new Set(muted);
  const add = (top: ArrangeClip, takes: ArrangeClip[]) => {
    takes.forEach((c) => left.delete(c));
    if (takes.length < 2) return;
    const numbers = takes.map((c) => c.place.clip.pass);
    const passes =
      !numbers.includes(undefined) && new Set(numbers).size === takes.length;
    groups.push({ top, takes, passes });
  };
  // The later line is drawn on top.
  let sounding = clips.filter((c) => !c.place.clip.mute);
  while (sounding.length > 0) {
    const top = sounding.at(-1)!;
    const heard = sounding.filter((c) => c === top || overlap(c, top));
    sounding = sounding.filter((c) => !heard.includes(c));
    const under = muted.filter((c) => heard.some((h) => overlap(c, h)));
    if (under.length > 0)
      add(
        top,
        clips.filter((c) => heard.includes(c) || under.includes(c)),
      );
  }
  for (const top of [...muted].reverse()) {
    if (left.has(top))
      add(
        top,
        muted.filter((c) => c === top || overlap(c, top)),
      );
  }
  return groups;
}

/**
 * The lines that change when `chosen` is the take to be heard: it sounds,
 * and what it overlaps on its track (`clips`) does not.
 */
export function chooseTake(
  clips: readonly ArrangeClip[],
  chosen: ArrangeClip,
): [line: string, next: string][] {
  return clips.flatMap((c): [string, string][] => {
    const { clip } = c.place;
    const mute =
      clip.id !== chosen.place.clip.id && (clip.mute || overlap(c, chosen));
    return mute === clip.mute
      ? []
      : [[clip.line, setClipField(clip, 'mute', mute ? '1' : undefined)]];
  });
}
