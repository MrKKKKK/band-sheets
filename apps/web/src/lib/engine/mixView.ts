/**
 * The MIX view's model (D7-1, docs/mix-design.md §1, canvas 「ICE デスクトップ
 * UI案」 › Mix): one strip per audio or MIDI track, then per part of the score, then
 * the returns and the master, each with the values its `{x_mix:}` line
 * gives (the first line of its channel, as `engineMix` reads them), and the
 * one edit that writes a strip's new values back into the song's text.
 */
import type { Song } from '../song';
import {
  MASTER_CHANNEL,
  isClipTrack,
  MIDI_KIND,
  RETURN_KIND,
  channelTarget,
  formatDb,
  formatPan,
  formatSends,
  mixLine,
  partChannel,
  setMixFields,
  trackChannel,
  type MixSend,
  type Timeline,
  type TimelineInsert,
  type TimelineMix,
} from '../timeline';
import { insertsByChannel } from './inserts';
import { MAX_CHANNEL_DB, SILENT_DB, type ChannelKind } from './mix';
import type { EngineInstrument, EngineSong } from './songParts';

export type StripKind = ChannelKind | 'master';

export interface MixStrip {
  /** `<kind>:<id>` (`master` for the master): unique in the view. */
  key: string;
  kind: StripKind;
  /** The track's id, the part's engine id; `master` for the master. */
  id: string;
  /** The track's name (its id when it has none); parts are named by the view. */
  name: string;
  /** What colours it: `audio`, a part's instrument (a MIDI track's sound), or `return` / `master`. */
  tone: 'audio' | EngineInstrument | 'return' | 'master';
  /** The channel its line names. */
  channel: string;
  /** Its line, when it has one. */
  mix?: TimelineMix;
  /** dB (0 when the line says none). */
  gain: number;
  /** −1 … 1. */
  pan: number;
  /** dB by return id, only the sends written to a return the song has. */
  sends: Record<string, number>;
  /** Its `{x_insert:}` lines in the order of the text (D7-3). */
  inserts: TimelineInsert[];
}

export interface MixModel {
  /** Audio and MIDI tracks, then the score's parts. */
  strips: MixStrip[];
  returns: MixStrip[];
  master: MixStrip;
}

/** The highest a fader goes: the master's bus is linear 0–2 (+6 dB). */
export const MASTER_MAX_DB = 6;
/** The highest a send goes. */
export const SEND_MAX_DB = 6;

export function maxDbOf(kind: StripKind): number {
  return kind === 'master' ? MASTER_MAX_DB : MAX_CHANNEL_DB;
}

const keyOf = (kind: StripKind, id: string) =>
  kind === 'master' ? 'master' : `${kind}:${id}`;

export function mixModel(song: Song, engine: EngineSong): MixModel {
  const tracks = (song.timeline?.tracks ?? []).filter((t) => !t.duplicate);
  const returnIds = new Set(
    tracks.filter((t) => t.kind === RETURN_KIND).map((t) => t.id),
  );
  // The first line of each channel, by what it names.
  const byTarget = new Map<string, TimelineMix>();
  for (const mix of song.timeline?.mixes ?? []) {
    if (mix.duplicate) continue;
    const target = channelTarget(mix.channel);
    if (!target) continue;
    const key =
      target.kind === 'master' ? 'master' : `${target.kind}:${target.id}`;
    if (!byTarget.has(key)) byTarget.set(key, mix);
  }
  const inserts = insertsByChannel(song.timeline);
  const strip = (
    kind: StripKind,
    id: string,
    name: string,
    tone: MixStrip['tone'],
    channel: string,
    lineKey: string,
  ): MixStrip => {
    const mix = byTarget.get(lineKey);
    const sends: Record<string, number> = {};
    if (kind !== 'return' && kind !== 'master') {
      for (const s of mix?.sends ?? []) {
        if (returnIds.has(s.track) && !Object.hasOwn(sends, s.track))
          sends[s.track] = s.gain;
      }
    }
    return {
      key: keyOf(kind, id),
      kind,
      id,
      name,
      tone,
      channel,
      ...(mix ? { mix } : {}),
      gain: mix?.gain ?? 0,
      pan: mix?.pan ?? 0,
      sends,
      inserts: inserts.get(lineKey) ?? [],
    };
  };
  const strips: MixStrip[] = [
    ...tracks
      .filter(isClipTrack)
      .map((t) =>
        strip(
          'track',
          t.id,
          t.name || t.id,
          t.kind === MIDI_KIND ? (t.sound ?? 'chords') : 'audio',
          trackChannel(t.id),
          `track:${t.id}`,
        ),
      ),
    ...engine.parts.map((p) =>
      strip(
        'part',
        p.id,
        p.name,
        p.instrument,
        partChannel(p.id),
        `part:${p.id}`,
      ),
    ),
  ];
  const returns = tracks
    .filter((t) => t.kind === RETURN_KIND)
    .map((t) =>
      strip(
        'return',
        t.id,
        t.name || t.id,
        'return',
        trackChannel(t.id),
        `track:${t.id}`,
      ),
    );
  const master = strip(
    'master',
    'master',
    '',
    'master',
    MASTER_CHANNEL,
    'master',
  );
  return { strips, returns, master };
}

/** What a strip is set to (a fader moved, a knob turned). */
export interface StripValues {
  gain: number;
  pan: number;
  sends: Record<string, number>;
}

export const valuesOf = (s: MixStrip): StripValues => ({
  gain: s.gain,
  pan: s.pan,
  sends: s.sends,
});

/** `record[key]` only when it is the record's own (a track id may be `toString`). */
export function own<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Whether a send this low is off (not written, not sent). */
export const sendOff = (db: number) => db <= SILENT_DB;

/**
 * The strip's line with `next` written (only what changed; sends to returns
 * the song lacks and other settings stay as written), or a new line for a
 * strip that has none. Undefined when nothing changes.
 */
export function stripLine(
  strip: MixStrip,
  next: StripValues,
): string | undefined {
  const changes: Record<string, string | undefined> = {};
  if (Math.round(next.gain * 10) !== Math.round(strip.gain * 10))
    changes.gain = formatDb(next.gain);
  if (Math.round(next.pan * 100) !== Math.round(strip.pan * 100))
    changes.pan = formatPan(next.pan);
  // A send of `next` replaces the strip's; the others stay.
  const want: Record<string, number> = { ...strip.sends, ...next.sends };
  const off = (v: number | undefined) => v === undefined || sendOff(v);
  const sendChanged = Object.keys(want).some((id) => {
    const was = own(strip.sends, id);
    const now = own(want, id);
    return (
      off(was) !== off(now) ||
      (!off(now) && Math.round(was! * 10) !== Math.round(now! * 10))
    );
  });
  if (sendChanged) {
    // The sends as written (those to other tracks too), the changed ones in
    // place, new ones last; an off send is left out.
    const out: MixSend[] = [];
    const done = new Set<string>();
    for (const s of strip.mix?.sends ?? []) {
      if (done.has(s.track)) continue;
      done.add(s.track);
      if (!Object.hasOwn(want, s.track)) out.push(s);
      else if (!off(own(want, s.track)))
        out.push({ track: s.track, gain: want[s.track] });
    }
    for (const [track, v] of Object.entries(want))
      if (!done.has(track) && !off(v)) out.push({ track, gain: v });
    changes.send = out.length > 0 ? formatSends(out) : undefined;
  }
  if (Object.keys(changes).length === 0) return undefined;
  if (strip.mix) return setMixFields(strip.mix, changes);
  return mixLine({
    channel: strip.channel,
    fields: Object.entries(changes).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  });
}

/**
 * `text` with a new mix line after the last mix line, else after the last
 * clip or track line, else at the end.
 */
export function addMixLine(
  text: string,
  timeline: Timeline | undefined,
  line: string,
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const last =
    timeline?.mixes.at(-1)?.line ??
    timeline?.clips.at(-1)?.line ??
    timeline?.tracks.at(-1)?.line;
  const after = last === undefined ? -1 : lines.lastIndexOf(last);
  const end = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  lines.splice(after >= 0 ? after + 1 : end, 0, line);
  return lines.join(eol);
}

/**
 * The fader's travel (0 … 1) for a dB value: −∞ at the bottom, 0 dB about
 * three quarters up, the top at `max` (+12, the master's +6).
 */
const FADER_POINTS: readonly [number, number][] = [
  [SILENT_DB, 0],
  [-40, 0.1],
  [-20, 0.3],
  [-10, 0.5],
  [0, 0.75],
  [6, 0.875],
  [12, 1],
];

function positionRaw(db: number): number {
  if (db <= SILENT_DB) return 0;
  for (let i = 1; i < FADER_POINTS.length; i++) {
    const [d1, p1] = FADER_POINTS[i];
    if (db <= d1) {
      const [d0, p0] = FADER_POINTS[i - 1];
      return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
    }
  }
  return 1;
}

export function faderPosition(db: number, max = MAX_CHANNEL_DB): number {
  return Math.min(1, positionRaw(Math.min(db, max)) / positionRaw(max));
}

/** The dB at a fader's travel (the inverse of {@link faderPosition}), to 0.1 dB. */
export function faderDb(position: number, max = MAX_CHANNEL_DB): number {
  const p = Math.max(0, Math.min(1, position)) * positionRaw(max);
  if (p <= 0) return SILENT_DB;
  for (let i = 1; i < FADER_POINTS.length; i++) {
    const [d1, p1] = FADER_POINTS[i];
    if (p <= p1) {
      const [d0, p0] = FADER_POINTS[i - 1];
      return Math.round((d0 + ((p - p0) / (p1 - p0)) * (d1 - d0)) * 10) / 10;
    }
  }
  return max;
}

/** 「−3.5」 / 「+2.0」 / 「−∞」 for a fader. */
export function faderLabel(db: number): string {
  if (db <= SILENT_DB) return '−∞';
  const v = (Math.round(db * 10) / 10).toFixed(1);
  if (v === '0.0' || v === '-0.0') return '0.0';
  return db > 0 ? `+${v}` : v.replace('-', '−');
}

/** 「C」 / 「L20」 / 「R100」 for a pan. */
export const panLabel = formatPan;
