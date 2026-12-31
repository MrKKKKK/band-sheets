/**
 * What is played while a recording runs, for the arrange view (D11, #340,
 * docs/midi-design.md §4): a picture only, the clip is made at the stop.
 */
import type { BlobNote, RecordedNow } from './engine';
import { TICKS_PER_QUARTER } from './songParts';

export interface LiveTake {
  /** Takes an answer in; `tick` = the playhead as last read. */
  hear(answer: RecordedNow, tick: number): void;
  /**
   * The notes of every recorded MIDI track, from the recording's start, up
   * to the last answer: its clock never goes back, as the playhead does.
   */
  notes(): Map<string, BlobNote[]>;
}

/** Recorded over the loop: the ticks of a pass, and whether all are kept. */
export interface LiveLoop {
  lap: number;
  overdub: boolean;
}

/** As the core's: a note this early is the next pass's first. */
const EARLY_PASS = TICKS_PER_QUARTER / 16;

/**
 * A recording from `start` (the song's ticks) at `bpm`. Over a `loop` the
 * ticks given count on from pass to pass; the notes are the present pass's,
 * with `overdub` every pass's laid over each other.
 */
export function createLiveTake(
  start: number,
  bpm: number,
  loop: LiveLoop | null = null,
): LiveTake {
  const perUs = ((bpm / 60) * TICKS_PER_QUARTER) / 1e6;
  let tracks: RecordedNow['tracks'] = [];
  const heard: RecordedNow['notes'] = [];
  // The song's tick at the notes' clock's 0. The playhead read is always
  // somewhat old, so the latest it gives is the nearest.
  let zero = -Infinity;
  let last = 0;
  return {
    hear(answer, tick) {
      tracks = answer.tracks;
      last = answer.now;
      heard.push(...answer.notes);
      const next = tick - answer.now * perUs;
      // The pass was counted a moment before the playhead went back.
      if (loop && zero > -Infinity && next - zero > loop.lap / 2) return;
      zero = Math.max(zero, next);
    },
    notes() {
      const played = zero + last * perUs - start;
      const byDevice = new Map<number, BlobNote[]>();
      const { lap, overdub } = loop ?? { lap: Infinity, overdub: true };
      const now = loop ? Math.max(0, Math.floor(played / lap)) : 0;
      // `[at, ticks, key, velocity]`, its length set once it is let go of.
      const held = new Map<
        string,
        { note: [number, number, number, number]; from: number }
      >();
      for (const [device, us, key, velocity] of heard) {
        const at = zero + us * perUs - start;
        const id = `${device}/${key}`;
        const down = held.get(id);
        if (down) {
          const { note, from } = down;
          note[1] = Math.min(Math.max(1, at - from), lap - note[0]);
        }
        held.delete(id);
        // The count-in is not recorded.
        if (velocity === 0 || at < 0) continue;
        const pass = loop ? Math.floor((at + EARLY_PASS) / lap) : 0;
        if (!overdub && pass !== now) continue;
        const place = loop ? Math.max(0, at - pass * lap) : at;
        const note: [number, number, number, number] = [
          place,
          Math.min(Math.max(1, played - at), lap - place),
          key,
          velocity,
        ];
        held.set(id, { note, from: at });
        const list = byDevice.get(device);
        if (list) list.push(note);
        else byDevice.set(device, [note]);
      }
      return new Map(
        tracks.map(({ track, device }) => [track, byDevice.get(device) ?? []]),
      );
    },
  };
}
