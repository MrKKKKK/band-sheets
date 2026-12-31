/**
 * Recorded takes in the song's text (D6-2, #242; docs/recording-design.md
 * §4, §9 1): what `engine_record_start` / `engine_record_stop` answer, and
 * the one edit a finished recording makes — a clip per take (#303) on its
 * track (without one: the song's 「録音」 track, made when missing), placed
 * at the beat the recording started on, with every earlier clip of that
 * track it overlaps muted (the newer take is the one heard, like a retake
 * in a DAW). MIDI tracks (D11, docs/midi-design.md §4) are recorded along
 * with them, or alone, and get their clips in the same edit.
 */
import type { Song } from '../song';
import {
  clipLine,
  formatAt,
  formatBarBeat,
  MIDI_KIND,
  setClipField,
  setClipFields,
  setTrackKitLine,
  trackLine,
  type BarBeat,
  type MidiSound,
  type TimelineClip,
} from '../timeline';
import { TICKS_PER_QUARTER, type EngineSong } from './songParts';
import { atOfPlace, resolveClips, tickOf } from './timeline';

/** One take of `engine_record_start`: the input's channels, one or two. */
export interface WantedTake {
  channels: number[];
}

/** A MIDI track of `engine_record_start`, recorded from the port `device`. */
export interface WantedMidi {
  /** The engine's project. */
  project: string;
  track: string;
  /** The port's name. */
  device: string;
  sound: MidiSound;
  /** As in the track's line; without it the port's own is used. */
  kit?: string;
}

/** `engine_record_start`'s answer. */
export interface RecordStarted {
  /** The tick the take starts at (the beat the transport was put on). */
  tick: number;
  // Without audio takes no input is opened: nothing is said of it.
  inputRate?: number;
  /** The input's name. */
  input?: string;
  inputId?: string | null;
  /** The chosen input was missing: the default one records. */
  fallback?: boolean;
  /** The channel of the one take is not on the input: channel 1 records. */
  channelFallback?: boolean;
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

/** What became of one MIDI track of a recording. */
export type RecordedMidiTrack = { track: string } & (
  | {
      blob: string;
      /** For the track's line, which had none. */
      kit?: string;
      /** Overdubbed over a loop: how many of its passes had notes. */
      laid?: number;
    }
  /** Over a loop: a file for each pass (from 1) in which a note was played. */
  | { passes: { pass: number; blob: string }[]; kit?: string }
  /** No note was played. */
  | { empty: true }
  | { error: string }
);

export interface RecordedMidi {
  /** How long a clip is, in the song's ticks: over a loop, one pass. */
  len: number;
  /** Over a loop: how many there were, the last maybe cut short. */
  passes?: number;
  /** The setup's loopback offset placed what was played. */
  measured: boolean;
  tracks: RecordedMidiTrack[];
  /** Where what was played stays when a clip could not be stored. */
  path?: string;
}

/**
 * `engine_record_stop`'s answer (#303): takes of one length that start
 * together, in the order asked for. Only MIDI recorded: no takes, and
 * `rate`, `in`, `len` and `dropped` are 0.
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
  /** When MIDI tracks were asked for. */
  midi?: RecordedMidi;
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

/** A stored MIDI clip and the track it was played on. */
export interface PlacedMidi {
  blob: string;
  track: string;
  /** The track as it was, for a song that no longer has it. */
  name: string;
  sound: MidiSound;
  /** The kit it was played with: written when the track's line has none. */
  kit?: string;
  /** Overdubbed: what takes the place of this clip's line, if it is there. */
  into?: MidiInto;
  /** The pass of a loop it was played in; only the last given sounds. */
  pass?: number;
}

/** `line`'s clip with what was played over it: all of `blob`, `len` ticks. */
export interface MidiInto {
  line: string;
  blob: string;
  len: number;
}

/** The part of a MIDI clip's file that sounds, in ticks. */
export interface MidiRange {
  blob: string;
  in: number;
  len: number;
}

/**
 * `engine_midi_merge`'s answer: a file with both clips' notes, how long the
 * clip is now and how many notes came in; or a file that has not come.
 */
export type MergedMidi =
  { blob: string; len: number; added: number } | { waiting: true };

/** The clip an overdub goes into, as it was when the recording began. */
export interface OverdubTarget {
  id: string;
  line: string;
  range: MidiRange;
  /** How far into it the recording starts, in ticks. */
  at: number;
}

/**
 * The clip an overdub at `place` goes into (docs/midi-design.md §4): the one
 * of `track` that sounds there, of several the last in the text.
 * Null = none.
 */
export function overdubTarget(
  song: Song,
  engine: EngineSong,
  track: string,
  place: BarBeat,
): OverdubTarget | null {
  const start = tickOf(engine, place);
  let found: OverdubTarget | null = null;
  for (const { clip: c, midi, tick, problem } of resolveClips(song, engine)) {
    if (!midi || problem || tick === undefined || c.track !== track) continue;
    if (c.mute || c.in === undefined || c.len === undefined) continue;
    if (start < tick || start >= tick + c.len) continue;
    found = {
      id: c.id,
      line: c.line,
      range: { blob: c.blob, in: c.in, len: c.len },
      at: start - tick,
    };
  }
  return found;
}

/** What a recording did to the song, as the arrange view's band says it. */
export interface TakeWritten {
  /** The text before and after it. */
  before: string;
  after: string;
  /** The tracks that got a new clip, by name. */
  tracks: string[];
  /** Earlier clips that were muted under it. */
  muted: string[];
  /** Clips that got notes. */
  added: { clip: string; notes: number }[];
  /** Over a loop: how many passes had notes, a clip each or all in one. */
  loop?: { passes: number; overdub: boolean };
}

/** The clip `placed` takes the place of, as `song` has it now. */
export function intoClip(
  song: Song,
  placed: PlacedMidi,
): TimelineClip | undefined {
  const { tracks = [], clips = [] } = song.timeline ?? {};
  const { into, track } = placed;
  const isMidi = (t: (typeof tracks)[number]) =>
    !t.duplicate && t.kind === MIDI_KIND && t.id === track;
  if (!into || !tracks.some(isMidi)) return undefined;
  return clips.find(
    (c) => c.line === into.line && !c.duplicate && c.track === track,
  );
}

/** The ids of the clips that sound in `before` and are muted in `after`. */
export function mutedBetween(before: Song, after: Song): string[] {
  const muted = (after.timeline?.clips ?? []).filter(
    (c) => c.mute && !c.duplicate,
  );
  return (before.timeline?.clips ?? [])
    .filter((c) => !c.mute && !c.duplicate && muted.some((m) => m.id === c.id))
    .map((c) => c.id);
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
 * those tracks they overlap muted, never each other's. The clips of `midi`
 * (`len` ticks) go on their MIDI tracks alike; one that is gone is made
 * again. With `overdub` they mute nothing, and take the place of the clip
 * they were played `into`. Of the passes of a loop only a track's last
 * sounds. One edit; everything else as written.
 */
export function addTakes(
  text: string,
  song: Song,
  engine: EngineSong,
  times: TakeTimes,
  takes: readonly PlacedTake[],
  place: BarBeat,
  trackName: string,
  midi: {
    len: number;
    clips: readonly PlacedMidi[];
    overdub?: boolean;
  } = { len: 0, clips: [] },
): string {
  if (takes.length === 0 && midi.clips.length === 0) return text;
  const tracks = song.timeline?.tracks ?? [];
  const clips = song.timeline?.clips ?? [];
  const audio = tracks.filter((t) => !t.duplicate && t.kind === 'audio');
  const named = audio.find((t) => t.name === trackName);
  const taken = new Set(tracks.map((t) => t.id));
  const recId = named?.id ?? freeId('rec', taken);
  const trackIds = takes.map(({ track }) =>
    audio.some((t) => t.id === track) ? track! : recId,
  );
  const newTracks: string[] = [];
  if (!named && trackIds.includes(recId)) {
    taken.add(recId);
    newTracks.push(trackLine({ id: recId, name: trackName, kind: 'audio' }));
  }
  // A song saved with CRLF keeps its line ends.
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const madeAgain = new Map<string, string>();
  const midiIds = midi.clips.map(({ track, name, sound, kit }) => {
    const has = tracks.find(
      (t) => !t.duplicate && t.kind === MIDI_KIND && t.id === track,
    );
    if (!has) {
      const again = madeAgain.get(track);
      if (again !== undefined) return again;
      const id = freeId(track, taken);
      taken.add(id);
      madeAgain.set(track, id);
      newTracks.push(trackLine({ id, name, kind: MIDI_KIND, sound, kit }));
      return id;
    }
    const i = lines.indexOf(has.line);
    if (kit && !has.kit && has.sound === 'drums' && i >= 0)
      lines[i] = setTrackKitLine(has, kit) ?? has.line;
    return track;
  });

  const at = atOfPlace(engine, place);
  const clipIds = new Set(clips.map((c) => c.id));
  const added = (
    kind: string,
    blob: string,
    track: string,
    range: [string, string][],
  ) => {
    let n = 1;
    while (clipIds.has(`${kind}-${n}`)) n++;
    const id = `${kind}-${n}`;
    clipIds.add(id);
    return clipLine({
      id,
      track,
      blob,
      fields: [
        ['at', at ? formatAt(at) : ''],
        ['bar', formatBarBeat(place)],
        ...range,
      ],
    });
  };
  const newClips = [
    ...takes.map(({ blob }, i) =>
      added('take', blob, trackIds[i], [
        ['in', String(times.in)],
        ['len', String(times.len)],
        ['rate', String(times.rate)],
      ]),
    ),
    ...midi.clips.flatMap((placed, i) => {
      const { blob, into } = placed;
      const clip = intoClip(song, placed);
      const at = into ? lines.indexOf(into.line) : -1;
      if (into && clip && at >= 0) {
        lines[at] = setClipFields(
          { ...clip, blob: into.blob },
          { in: '0', len: String(into.len) },
        );
        return [];
      }
      const { pass } = placed;
      const later = midi.clips
        .slice(i + 1)
        .some((c) => c.track === placed.track && c.pass !== undefined);
      return added('midi', blob, midiIds[i], [
        ['in', '0'],
        ['len', String(midi.len)],
        ['pass', pass === undefined ? '' : String(pass)],
        ['mute', pass !== undefined && later ? '1' : ''],
      ]);
    }),
  ];

  // Where the clips are: `times.tick` went through seconds, and may be a
  // tick early.
  const start = tickOf(engine, place);
  const audioEnd = start + ticksOf(times.len, times.rate, engine.tempo);
  for (const p of resolveClips(song, engine)) {
    const c = p.clip;
    if (c.duplicate || c.mute || p.tick === undefined) continue;
    if (c.len === undefined || (p.midi && midi.overdub)) continue;
    const ids = p.midi ? midiIds : trackIds;
    if (!ids.includes(c.track)) continue;
    const from = p.tick;
    const to =
      from +
      (p.midi ? c.len : ticksOf(c.len, c.rate ?? times.rate, engine.tempo));
    const end = p.midi ? start + midi.len : audioEnd;
    if (end <= start || from >= end || start >= to) continue;
    const i = lines.indexOf(c.line);
    if (i >= 0) lines[i] = setClipField(c, 'mute', '1');
  }
  if (lines.at(-1) === '') lines.pop();
  lines.push(...newTracks, ...newClips, '');
  return lines.join(eol);
}
