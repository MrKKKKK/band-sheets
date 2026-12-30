/**
 * What the arrange view draws of its clips' files (D6-3a: waveforms, D11:
 * notes): each blob read one at a time (the engine reads files in turn, so
 * several at once would only wait longer), only while `running`. After a
 * round, the blobs whose file has not come are asked again
 * {@link BLOBS_RETRY_MS} later (only those); one that failed is asked again
 * when `running` starts again or the blobs change.
 */
import { useEffect, useRef, useState } from 'react';

export const BLOBS_RETRY_MS = 5000;

/** What is known of a blob: `T` once it was read. */
export type BlobEntry<T> =
  | ({ state: 'ready' } & T)
  | { state: 'waiting' }
  | { state: 'failed'; error: string };

/** `read` answers null while the file has not come; it must be stable. */
export function useBlobReads<E, T extends object>(
  engine: E | null,
  read: (engine: E, blob: string) => Promise<T | null>,
  running: boolean,
  blobs: readonly string[],
): ReadonlyMap<string, BlobEntry<T>> {
  const [entries, setEntries] = useState<ReadonlyMap<string, BlobEntry<T>>>(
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
        // A blob never asked is asked even so: the blobs may have changed in
        // the same moment.
        if (had === 'ready' || (onlyWaiting && had === 'failed')) continue;
        let entry: BlobEntry<T>;
        try {
          const answer = await read(engine, blob);
          entry = answer ? { state: 'ready', ...answer } : { state: 'waiting' };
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
        }, BLOBS_RETRY_MS);
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [engine, read, running, key, retry]);
  return entries;
}
