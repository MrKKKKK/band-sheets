/**
 * Recorded takes in the song's text (D6-2, #242; docs/recording-design.md
 * §4, §9 1): what `engine_record_start` / `engine_record_stop` answer, and
 * the one edit a finished recording makes — a clip per take (#303) on its
 * track (without one: the song's 「録音」 track, made when missing), placed
 * at the beat the recording started on, with every earlier clip of that
 * track it overlaps muted (the newer take is the one heard, like a retake
 * in a DAW).
 */
import type { Song } from '../song';
import {
  clipLine,
  formatAt,
  formatBarBeat,
  setClipField,
  trackLine,
  type BarBeat,
} from '../timeline';
import { TICKS_PER_QUARTER, type EngineSong } from './songParts';
import { atOfPlace, resolveClips } from './timeline';

/** One take of `engine_record_start`: the input's channels, one or two. */
export interface WantedTake {
  channels: number[];
}

/** `engine_record_start`'s answer. */
export interface RecordStarted {
  /** The tick the take starts at (the beat the transport was put on). */
  tick: number;
  inputRate: number;
  /** The input's name. */
  input: string;
  inputId: string | null;
  /** The chosen input was missing: the default one records. */
  fallback: boolean;
  /** The channel of the one take is not on the input: channel 1 records. */
  channelFallback: boolean;
  /** What is recorded, in the order asked for. */
  takes: WantedTake[];
}

/** A take in the sync folder. */
export interface StoredTake {
  blob: string;
  channels: number[];
}

/** A take that could not be stored: its file stays at `path` on this PC. */
export interface UnstoredTake {
  error: string;
  path: string;
  channels: number[];
}

/**
 * `engine_record_stop`'s answer (#303): takes of one length that start
 * together, in the order asked for.
 */
export interface RecordedTakes {
  rate: number;
  /** The frame of the files heard at `tick` (after the count-in). */
  in: number;
  len: number;
  tick: number;
  /** Frames lost: the takes' times are off. */
  dropped: number;
  /** It reached 60 minutes and stopped by itself. */
  limited: boolean;
  /** `in` includes the loopback's offset for this setup (D6-2, §5.2). */
  measured?: boolean;
  /** Why it stopped by itself: a file could not be written on. */
  error?: string;
  takes: (StoredTake | UnstoredTake)[];
}

/** Nothing was recorded (stopped during the count-in, or `error`). */
export interface CancelledTake {
  cancelled: true;
  error?: string;
}

export type RecordStopped = RecordedTakes | CancelledTake;

export function isCancelled(r: RecordStopped): r is CancelledTake {
  return 'cancelled' in r && r.cancelled;
}

export function isStored(take: StoredTake | UnstoredTake): take is StoredTake {
  return 'blob' in take;
}

/** The times a recording's takes share. */
export type TakeTimes = Pick<RecordedTakes, 'rate' | 'in' | 'len' | 'tick'>;

/** A stored take and the audio track it goes on (null = the 「録音」 one). */
export interface PlacedTake {
  blob: string;
  track: string | null;
}

/** Ticks a clip of `frames` at `rate` Hz lasts at the song's tempo. */
function ticksOf(frames: number, rate: number, bpm: number): number {
  return (frames / rate) * (bpm / 60) * TICKS_PER_QUARTER;
}

/** `base`, else the first of `base-2`, `base-3`, … not in `taken`. */
function freeId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * `text` with a clip per take at `place`: on its audio track (the arrange
 * view's R, D6-3c) while the song still has it, else on the one named
 * `trackName` (added as `rec` when the song has none); the earlier clips of
 * those tracks they overlap muted, never each other's. One edit; everything
 * else as written.
 */
export function addTakes(
  text: string,
  song: Song,
  engine: EngineSong,
  times: TakeTimes,
  takes: readonly PlacedTake[],
  place: BarBeat,
  trackName: string,
): string {
  if (takes.length === 0) return text;
  const tracks = song.timeline?.tracks ?? [];
  const clips = song.timeline?.clips ?? [];
  const audio = tracks.filter((t) => !t.duplicate && t.kind === 'audio');
  const named = audio.find((t) => t.name === trackName);
  const recId = named?.id ?? freeId('rec', new Set(tracks.map((t) => t.id)));
  const trackIds = takes.map(({ track }) =>
    audio.some((t) => t.id === track) ? track! : recId,
  );

  const at = atOfPlace(engine, place);
  const clipIds = new Set(clips.map((c) => c.id));
  let n = 1;
  const added = takes.map(({ blob }, i) => {
    while (clipIds.has(`take-${n}`)) n++;
    const id = `take-${n++}`;
    return clipLine({
      id,
      track: trackIds[i],
      blob,
      fields: [
        ['at', at ? formatAt(at) : ''],
        ['bar', formatBarBeat(place)],
        ['in', String(times.in)],
        ['len', String(times.len)],
        ['rate', String(times.rate)],
      ],
    });
  });

  // A song saved with CRLF keeps its line ends.
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = times.tick;
  const end = start + ticksOf(times.len, times.rate, engine.tempo);
  for (const p of resolveClips(song, engine)) {
    const c = p.clip;
    if (c.duplicate || c.mute || p.tick === undefined) continue;
    if (c.len === undefined || !trackIds.includes(c.track)) continue;
    const from = p.tick;
    const to = from + ticksOf(c.len, c.rate ?? times.rate, engine.tempo);
    if (from >= end || start >= to) continue;
    const i = lines.indexOf(c.line);
    if (i >= 0) lines[i] = setClipField(c, 'mute', '1');
  }
  if (lines.at(-1) === '') lines.pop();
  if (!named && trackIds.includes(recId))
    lines.push(trackLine({ id: recId, name: trackName, kind: 'audio' }));
  lines.push(...added, '');
  return lines.join(eol);
}
