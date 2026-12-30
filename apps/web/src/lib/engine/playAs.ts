/**
 * A song as a setlist plays it (D8-5, #240): its transpose and tempo put on
 * the song the engine gets. The song's text never changes. The recorded
 * clips cannot be transposed or stretched, so they are silent then (like at
 * a practice speed other than 100 %).
 */
import type { EngineSong } from './songParts';

export interface PlayAs {
  /** Semitones (absent / 0 = as written). */
  transpose?: number;
  /** Quarter notes per minute (absent = the song's). */
  tempo?: number;
}

/** Whether `as` plays `song` in another key or tempo than it is written in. */
export function playsAltered(
  songTempo: number,
  as: PlayAs | null | undefined,
): boolean {
  return (
    Boolean(as?.transpose) ||
    (as?.tempo !== undefined && as.tempo !== songTempo)
  );
}

export function playAs(
  song: EngineSong,
  as: PlayAs | null | undefined,
): EngineSong {
  if (!as || !playsAltered(song.tempo, as)) return song;
  const by = as.transpose ?? 0;
  return {
    ...song,
    tempo: as.tempo ?? song.tempo,
    parts:
      by === 0
        ? song.parts
        : song.parts.map((p) =>
            p.instrument === 'drums'
              ? p
              : {
                  ...p,
                  notes: p.notes.map(
                    ([tick, ticks, key, velocity]) =>
                      [
                        tick,
                        ticks,
                        Math.max(0, Math.min(127, key + by)),
                        velocity,
                      ] as (typeof p.notes)[number],
                  ),
                },
          ),
    ...(song.clips
      ? { clips: song.clips.map((c) => ({ ...c, mute: true })) }
      : {}),
    // Notes follow both; drums stay as they are.
    ...(song.midi && by !== 0
      ? { midi: song.midi.map((m) => ({ ...m, transpose: by })) }
      : {}),
  };
}
