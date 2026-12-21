/**
 * The waveforms of the arrange view's clips (D6-3a, docs/arrange-design.md
 * §2): each blob's peaks asked of the engine one at a time (the engine reads
 * files in turn, so several at once would only wait longer), only while it
 * runs. After a round, the blobs whose file has not come are asked again
 * {@link PEAKS_RETRY_MS} later (only those); one that failed is asked again
 * when the engine starts again or the blobs change.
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
  // Bumped to ask the waiting blobs again.
  const [retry, setRetry] = useState(0);
  const retrying = useRef(false);
  const key = [...new Set(blobs)].sort().join('\n');
  useEffect(() => {
    // Read and cleared before anything returns: a retry the engine stopping
    // overtook must not make the next round skip blobs never asked.
    const onlyWaiting = retrying.current;
    retrying.current = false;
    if (!engine || !running || !key) return;
    let cancelled = false;
    let timer: number | undefined;
    const list = key.split('\n');
    void (async () => {
      for (const blob of list) {
        if (cancelled) return;
        const had = entriesRef.current.get(blob)?.state;
        if (had === 'ready' || (onlyWaiting && had !== 'waiting')) continue;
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
      if (list.some((b) => entriesRef.current.get(b)?.state === 'waiting')) {
        timer = window.setTimeout(() => {
          retrying.current = true;
          setRetry((r) => r + 1);
        }, PEAKS_RETRY_MS);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [engine, running, key, retry]);
  return entries;
}
