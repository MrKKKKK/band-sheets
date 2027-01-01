/**
 * Two versions of one audio clip (D14, #335, docs/clip-edit-design.md §4):
 * what the picker draws of them and lists of their settings. Pure.
 */
import { framesToTicks } from '../arrange';
import { songOverlaps, type ClipOverlap } from '../clipEdit';
import { CURVE_KEYS, placeText, signedDb } from '../clipWords';
import { resolveClips, placeOfTick, tickOf } from '../engine/timeline';
import { songToEngine, type EngineSong } from '../engine/songParts';
import type { Translate } from '../i18n/i18n';
import { parseDirective, parseSong } from '../parseSong';
import {
  blobNameOk,
  readClip,
  type ClipFade,
  type Timeline,
  type TimelineClip,
} from '../timeline';
import type { SyncConflict } from './syncTypes';

/** The audio clip a version is; null for anything else. */
export function audioClip(text: string): TimelineClip | null {
  const line = text.trim();
  const d = parseDirective(line);
  const clip =
    d?.name === 'x_clip' && d.value !== undefined
      ? readClip(d.value, line)
      : undefined;
  return clip && blobNameOk(clip.blob) ? clip : null;
}

/** The versions of a conflict that is one audio clip; null for any other. */
export function audioVersions(c: SyncConflict): TimelineClip[] | null {
  if (c.place !== 'clip') return null;
  const clips = c.candidates.map(audioClip);
  return clips.every((x) => x !== null) ? clips : null;
}

export interface ClipRow {
  label: string;
  value: string;
  /** Another version says something else. */
  changed: boolean;
}

export interface ClipVersion {
  clip: TimelineClip;
  /** Ticks from the picture's left edge. */
  tick: number;
  ticks: number;
  rows: ClipRow[];
  /** What choosing it makes of the clips beside it, where the versions differ. */
  notes: string[];
}

export interface ClipVersions {
  /** The width all pictures share, in ticks. */
  ticks: number;
  bars: { bar: number; tick: number }[];
  versions: ClipVersion[];
}

/** At most this many bar numbers are drawn. */
const MAX_BARS = 8;
/** A gap shorter than this is not one that is heard (s). */
const GAP_SEC = 0.01;

/** The clip a part was split off, however often (`madeId`: `<id>-s2`). */
const wholeOf = (id: string) => id.replace(/(-s\d+)+$/, '');

/** With `clip` in place of the song's: what it meets on its track. */
function besides(
  clip: TimelineClip,
  timeline: Timeline,
  song: Parameters<typeof resolveClips>[0],
  engine: EngineSong,
  rateOf: (clip: TimelineClip) => number,
  t: Translate,
): { tick?: number; notes: string[] } {
  const others = timeline.clips.filter((c) => c.id !== clip.id);
  const clips = [...others, clip].map((c) => ({ ...c, rate: rateOf(c) }));
  const places = resolveClips(
    { ...song, timeline: { ...timeline, clips } },
    engine,
  );
  const own = places.at(-1)!;
  if (own.tick === undefined || own.problem || clip.mute)
    return { tick: own.tick, notes: [] };
  const seconds = (ticks: number) => {
    const s = ticks / framesToTicks(1000, 1000, engine.tempo);
    return s < 0.1 ? Math.max(0.01, s).toFixed(2) : s.toFixed(1);
  };
  const mine = (o: ClipOverlap) => o.first === clip.id || o.second === clip.id;
  const notes = songOverlaps(places, engine.tempo)
    .overlaps.filter(mine)
    .map((o) =>
      t('versions.clip.overlap', {
        clip: o.first === clip.id ? o.second : o.first,
        seconds: seconds(o.to - o.from),
      }),
    );
  const endOf = (c: TimelineClip, tick: number) =>
    tick + framesToTicks(c.len ?? 0, rateOf(c), engine.tempo);
  // A gap is told only to the clip next to it, and only between parts of one.
  const from = own.tick;
  let before: { id: string; gap: number } | null = null;
  let after: { id: string; gap: number } | null = null;
  for (const { clip: other, tick, midi, problem } of places.slice(0, -1)) {
    if (tick === undefined || midi || problem || other.mute) continue;
    if (other.track !== clip.track) continue;
    if (tick >= from) {
      const gap = tick - endOf(clip, from);
      if (!after || gap < after.gap) after = { id: other.id, gap };
    } else {
      const gap = from - endOf(other, tick);
      if (!before || gap < before.gap) before = { id: other.id, gap };
    }
  }
  for (const next of [before, after])
    if (
      next &&
      wholeOf(next.id) === wholeOf(clip.id) &&
      next.gap > framesToTicks(GAP_SEC * 1000, 1000, engine.tempo)
    )
      notes.push(
        t('versions.clip.gap', { clip: next.id, seconds: seconds(next.gap) }),
      );
  return { tick: own.tick, notes };
}

/**
 * The versions over the same bars, each with its settings; `rateOf` = a
 * file's rate where the line does not say it.
 */
export function clipVersions(
  clips: readonly TimelineClip[],
  songText: string,
  rateOf: (blob: string) => number | undefined,
  t: Translate,
): ClipVersions {
  const song = parseSong(songText);
  const engine = songToEngine(song);
  const timeline: Timeline = song.timeline ?? {
    tracks: [],
    clips: [],
    mixes: [],
    inserts: [],
  };
  const rate = (c: TimelineClip) => c.rate ?? rateOf(c.blob) ?? 48000;
  const beside = clips.map((c) => besides(c, timeline, song, engine, rate, t));
  const starts = beside.map(({ tick }) => tick ?? 0);
  const ticks = clips.map((c) =>
    Math.max(1, framesToTicks(c.len ?? 0, rate(c), engine.tempo)),
  );

  const name = (c: TimelineClip) =>
    timeline.tracks.find((x) => x.id === c.track)?.name || c.track;
  const fade = (c: TimelineClip, f: ClipFade | undefined) =>
    !f
      ? t('arrange.fade.auto')
      : f.frames === 0
        ? t('arrange.fade.off')
        : `${Math.round((f.frames / rate(c)) * 1000)} ms ${t(CURVE_KEYS[f.curve])}`;
  const secondsOf = (c: TimelineClip, frames = 0) => frames / rate(c);
  /** With as many digits as tell the versions apart. */
  const sec = (of: (c: TimelineClip) => number) => {
    const all = new Set(clips.map(of));
    const digits =
      [1, 2].find(
        (n) => new Set([...all].map((s) => s.toFixed(n))).size === all.size,
      ) ?? 3;
    return (c: TimelineClip) =>
      t('arrange.inspector.seconds', { seconds: of(c).toFixed(digits) });
  };
  const from = (c: TimelineClip) => secondsOf(c, c.in);
  const length = (c: TimelineClip) => secondsOf(c, c.len);
  /** 「フェードなし」 has no curve. */
  const fadeKey = (c: TimelineClip, f: ClipFade | undefined) =>
    f && (f.frames === 0 ? '0' : `${secondsOf(c, f.frames)} ${f.curve}`);
  const place = (i: number) => {
    const tick = beside[i].tick;
    if (tick === undefined) return '—';
    const words = placeText(engine, tick, t);
    const first = beside[0].tick;
    if (i === 0 || first === undefined || first === tick) return words;
    const at = placeOfTick(engine, first);
    const beat =
      tickOf(engine, { ...at, beat: at.beat + 1 }) - tickOf(engine, at);
    const by = Math.max(
      0.01,
      Math.round((Math.abs(tick - first) / beat) * 100) / 100,
    );
    return t('versions.clip.moved', {
      place: words,
      beats: `${tick < first ? '−' : '+'}${by}`,
    });
  };
  /** `raw` tells versions apart; `always` = listed also when they agree. */
  const settings: {
    label: string;
    raw(c: TimelineClip, i: number): unknown;
    value(c: TimelineClip, i: number): string;
    always: boolean;
  }[] = [
    {
      label: t('arrange.inspector.track'),
      raw: (c) => c.track,
      value: name,
      always: false,
    },
    {
      label: t('versions.clip.recording'),
      raw: (c) => c.blob,
      value: (c) =>
        t('versions.clip.file', {
          number: String(
            [...new Set(clips.map((x) => x.blob))].indexOf(c.blob) + 1,
          ),
        }),
      always: false,
    },
    {
      label: t('arrange.inspector.place'),
      raw: (_, i) => beside[i].tick,
      value: (_, i) => place(i),
      always: true,
    },
    {
      label: t('versions.clip.from'),
      raw: from,
      value: sec(from),
      always: false,
    },
    {
      label: t('arrange.inspector.length'),
      raw: length,
      value: sec(length),
      always: true,
    },
    {
      label: t('arrange.fade.in'),
      raw: (c) => fadeKey(c, c.fadeIn),
      value: (c) => fade(c, c.fadeIn),
      always: true,
    },
    {
      label: t('arrange.fade.out'),
      raw: (c) => fadeKey(c, c.fadeOut),
      value: (c) => fade(c, c.fadeOut),
      always: true,
    },
    {
      label: t('versions.clip.gain'),
      raw: (c) => c.gain ?? 0,
      value: (c) => `${signedDb(c.gain ?? 0)} dB`,
      always: true,
    },
    {
      label: t('versions.clip.direction'),
      raw: (c) => Boolean(c.reverse),
      value: (c) =>
        t(c.reverse ? 'versions.clip.backward' : 'versions.clip.forward'),
      always: true,
    },
    {
      label: t('arrange.clip.mute'),
      raw: (c) => Boolean(c.mute),
      value: (c) => t(c.mute ? 'versions.clip.muted' : 'versions.clip.sounds'),
      always: false,
    },
  ];
  const differs = settings.map(
    ({ raw }) => new Set(clips.map((c, i) => raw(c, i))).size > 1,
  );

  // Something this list does not know (a field of a newer app).
  if (!differs.includes(true)) {
    settings.push({
      label: t('versions.clip.other'),
      raw: (c) => c.line,
      value: () => t('versions.clip.unknown'),
      always: false,
    });
    differs.push(true);
  }

  const left = Math.min(...starts);
  const right = Math.max(...starts.map((s, i) => s + ticks[i]));
  // From the bar it begins in, so that its number is there.
  const firstBar = placeOfTick(engine, left).bar;
  const edge = tickOf(engine, { bar: firstBar, beat: 1 });
  // Not a bar so near the right edge that its number is cut off.
  const lastBar = placeOfTick(engine, right - (right - edge) * 0.05).bar;
  const every = Math.max(1, Math.ceil((lastBar - firstBar + 1) / MAX_BARS));
  const bars = [];
  for (let bar = firstBar; bar <= lastBar; bar += every)
    bars.push({ bar, tick: tickOf(engine, { bar, beat: 1 }) - edge });

  return {
    ticks: right - edge,
    bars,
    versions: clips.map((clip, i) => ({
      clip,
      tick: starts[i] - edge,
      ticks: ticks[i],
      rows: settings.flatMap(({ label, value, always }, k) =>
        always || differs[k]
          ? [{ label, value: value(clip, i), changed: differs[k] }]
          : [],
      ),
      notes: beside[i].notes.filter(
        (n) => !beside.every(({ notes }) => notes.includes(n)),
      ),
    })),
  };
}
