/**
 * The waveforms of the arrange view's clips (D6-3a, docs/arrange-design.md
 * §2): each blob's peaks asked of the engine one at a time (the engine reads
 * files in turn, so several at once would only wait longer), only while it
 * runs. A blob whose file has not come is asked again every
 * {@link PEAKS_RETRY_MS}; one that failed is asked again when the engine
 * starts again or the blobs change.
 */
import { useEffect, useRef, useState } from 'react';
import { decodePeaks, type EngineCommands } from '../lib/engine/engine';

export const PEAKS_RETRY_MS = 5000;

export type PeaksEntry =
  | {
      state: 'ready';
      rate: number;
      frames: number;
      every: number;
      data: Uint8Array;
    }
  | { state: 'waiting' }
  | { state: 'failed'; error: string };

export function useBlobPeaks(
  engine: Pick<EngineCommands, 'peaks'> | null,
  running: boolean,
  blobs: readonly string[],
): ReadonlyMap<string, PeaksEntry> {
  const [entries, setEntries] = useState<ReadonlyMap<string, PeaksEntry>>(
    () => new Map(),
  );
  const entriesRef = useRef(entries);
  const [round, setRound] = useState(0);
  const key = [...new Set(blobs)].sort().join('\n');
  useEffect(() => {
    if (!engine || !running || !key) return;
    let cancelled = false;
    void (async () => {
      for (const blob of key.split('\n')) {
        if (cancelled) return;
        if (entriesRef.current.get(blob)?.state === 'ready') continue;
        let entry: PeaksEntry;
        try {
          const answer = await engine.peaks(blob);
          entry =
            'waiting' in answer
              ? { state: 'waiting' }
              : {
                  state: 'ready',
                  rate: answer.rate,
                  frames: answer.frames,
                  every: answer.every,
                  data: decodePeaks(answer.peaks),
                };
        } catch (e) {
          entry = { state: 'failed', error: String(e) };
        }
        if (cancelled) return;
        entriesRef.current = new Map(entriesRef.current).set(blob, entry);
        setEntries(entriesRef.current);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engine, running, key, round]);
  const waiting = [...entries.values()].some((e) => e.state === 'waiting');
  useEffect(() => {
    if (!running || !waiting) return;
    const timer = window.setInterval(
      () => setRound((r) => r + 1),
      PEAKS_RETRY_MS,
    );
    return () => window.clearInterval(timer);
  }, [running, waiting]);
  return entries;
}
