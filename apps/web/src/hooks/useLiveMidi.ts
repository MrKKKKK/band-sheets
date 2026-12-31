/**
 * The notes played while a recording with MIDI tracks runs (D11, #340):
 * asked for every {@link LIVE_MIDI_EVERY_MS} while `start` is given.
 */
import { useEffect, useRef, useState } from 'react';
import type { BlobNote, EngineCommands } from '../lib/engine/engine';
import { createLiveTake, type LiveLoop } from '../lib/engine/liveMidi';

export const LIVE_MIDI_EVERY_MS = 100;

export interface LiveMidi {
  /** Where the recording began, in the song's ticks. */
  start: number;
  /** By track, from `start`; every recorded MIDI track has an entry. */
  notes: ReadonlyMap<string, readonly BlobNote[]>;
  /** Over the loop. */
  loop?: LiveLoop;
}

export function useLiveMidi(
  engine: Pick<EngineCommands, 'recordedMidi'> | null,
  /**
   * Where the recording that runs began; null = none, no MIDI in it, or it
   * is still counting in (the playhead would not say where the notes are).
   */
  start: number | null,
  /** The playhead. */
  tick: number,
  bpm: number,
  /** Recorded over the loop, and the pass that is on (from 1). */
  loop: (LiveLoop & { pass: number }) | null = null,
): LiveMidi | null {
  const lap = loop?.lap ?? 0;
  const overdub = loop?.overdub ?? false;
  const [live, setLive] = useState<LiveMidi | null>(null);
  const at = useRef(tick);
  useEffect(() => {
    at.current = tick + ((loop?.pass ?? 1) - 1) * lap;
  });
  useEffect(() => {
    if (!engine || start === null) return;
    const over = lap > 0 ? { lap, overdub } : null;
    const take = createLiveTake(start, bpm, over);
    let next = 0;
    let gone = false;
    let timer: number | undefined;
    const ask = async () => {
      const answer = await engine.recordedMidi(next).catch(() => null);
      if (gone) return;
      // Null once it is being stored: what was drawn stays until it is.
      if (answer) {
        next = answer.next;
        take.hear(answer, at.current);
        const notes = take.notes(at.current);
        setLive({ start, notes, ...(over ? { loop: over } : {}) });
      }
      timer = window.setTimeout(() => void ask(), LIVE_MIDI_EVERY_MS);
    };
    void ask();
    return () => {
      gone = true;
      window.clearTimeout(timer);
      setLive(null);
    };
  }, [engine, start, bpm, lap, overdub]);
  return live;
}
