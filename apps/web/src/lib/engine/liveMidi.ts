/**
 * What is played while a recording runs, for the arrange view (D11, #340,
 * docs/midi-design.md §4): a picture only, the clip is made at the stop.
 */
import type { BlobNote, RecordedNow } from './engine';
import { TICKS_PER_QUARTER } from './songParts';

export interface LiveTake {
  /** Takes an answer in; `tick` = the playhead as last read. */
  hear(answer: RecordedNow, tick: number): void;
  /** The notes of every recorded MIDI track, from the recording's start. */
  notes(tick: number): Map<string, BlobNote[]>;
}

/** A recording from `start` (the song's ticks) at `bpm`. */
export function createLiveTake(start: number, bpm: number): LiveTake {
  const perUs = ((bpm / 60) * TICKS_PER_QUARTER) / 1e6;
  let tracks: RecordedNow['tracks'] = [];
  const heard: RecordedNow['notes'] = [];
  // The song's tick at the notes' clock's 0. The playhead read is always
  // somewhat old, so the latest it gives is the nearest.
  let zero = -Infinity;
  return {
    hear(answer, tick) {
      tracks = answer.tracks;
      heard.push(...answer.notes);
      zero = Math.max(zero, tick - answer.now * perUs);
    },
    notes(tick) {
      const byDevice = new Map<number, BlobNote[]>();
      // `[at, ticks, key, velocity]`, its length set once it is let go of.
      const held = new Map<string, [number, number, number, number]>();
      for (const [device, us, key, velocity] of heard) {
        const at = zero + us * perUs - start;
        const id = `${device}/${key}`;
        const down = held.get(id);
        if (down) down[1] = Math.max(1, at - down[0]);
        held.delete(id);
        // The count-in is not recorded.
        if (velocity === 0 || at < 0) continue;
        const note: [number, number, number, number] = [
          at,
          Math.max(1, tick - start - at),
          key,
          velocity,
        ];
        held.set(id, note);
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
