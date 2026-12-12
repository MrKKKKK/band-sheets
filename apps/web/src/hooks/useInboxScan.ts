import { useCallback, useEffect, useRef, useState } from 'react';
import { ensureFolder } from '../lib/drive/songSync';
import {
  deviceSyncEnabled,
  loadIndex,
  loadSeenVerdicts,
  loadSyncDeviceId,
  saveSeenVerdicts,
} from '../lib/storage';
import { ensureSyncFolder, newDeviceId } from '../lib/sync/deviceSync';
import {
  loadInboxScan,
  saveInboxScan,
  scanInbox,
  type InboxScan,
} from '../lib/sync/inboxScan';
import { verdictKey } from '../lib/sync/proposals';
import type { SyncCore } from '../lib/sync/syncTypes';
import { appCore } from './useDeviceSync';
import type { DriveSession } from './useDriveSession';

export interface InboxScanState {
  /** Signed in with device sync: the inbox can be read. */
  available: boolean;
  /** The last scan (kept between visits), null before the first. */
  scan: InboxScan | null;
  /** While a scan runs: songs opened so far of those to open. */
  progress: { done: number; total: number } | null;
  /** The last scan failed as a whole (no listing). */
  failed: boolean;
  /** Scans the sync folder (no-op while one runs or when unavailable). */
  run(): Promise<void>;
  /** Verdict keys already shown for a song. */
  seen(songId: string): string[];
  /** Marks every result of the scan as shown (the 「自分が送った提案」 tab). */
  markSeen(): void;
}

/**
 * The cross-song inbox's data (#198): the last scan from localStorage and a
 * scan of the Drive sync folder on demand (`lib/sync/inboxScan.ts`).
 */
export function useInboxScan(
  session: DriveSession,
  o: { loadCore?: () => Promise<SyncCore>; now?: () => number } = {},
): InboxScanState {
  const { client, storage } = session;
  const available = session.status === 'signedIn' && deviceSyncEnabled(storage);
  const loadCore = o.loadCore ?? appCore;
  const now = o.now ?? Date.now;
  const [scan, setScan] = useState<InboxScan | null>(() =>
    loadInboxScan(storage, null),
  );
  const [progress, setProgress] = useState<InboxScanState['progress']>(null);
  const [failed, setFailed] = useState(false);
  /** Bumped when seen verdicts change (they live in storage). */
  const [, setSeenVersion] = useState(0);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(async () => {
    if (!available || running.current) return;
    running.current = true;
    setFailed(false);
    setProgress({ done: 0, total: 0 });
    try {
      const appFolderId = await ensureFolder(
        client,
        loadIndex(storage).folderId,
      );
      const folderId = await ensureSyncFolder(client, appFolderId);
      const device = loadSyncDeviceId(storage, () => newDeviceId());
      const next = await scanInbox({
        client,
        core: await loadCore(),
        folderId,
        device,
        previous: loadInboxScan(storage, device),
        now,
        onProgress: (done, total) => {
          if (alive.current) setProgress({ done, total });
        },
      });
      saveInboxScan(storage, next);
      if (alive.current) setScan(next);
    } catch (e) {
      console.warn('[inbox] scan failed', e);
      if (alive.current) setFailed(true);
    } finally {
      running.current = false;
      if (alive.current) setProgress(null);
    }
  }, [available, client, storage, loadCore, now]);

  const seen = useCallback(
    (songId: string) => loadSeenVerdicts(storage, songId),
    [storage],
  );

  const markSeen = useCallback(() => {
    if (!scan) return;
    let changed = false;
    for (const s of scan.songs) {
      if (s.results.length === 0) continue;
      const known = loadSeenVerdicts(storage, s.songId);
      const keys = [...new Set([...known, ...s.results.map(verdictKey)])];
      if (keys.length === known.length) continue;
      saveSeenVerdicts(storage, s.songId, keys);
      changed = true;
    }
    if (changed) setSeenVersion((v) => v + 1);
  }, [scan, storage]);

  return {
    available,
    scan: available ? scan : null,
    progress,
    failed,
    run,
    seen,
    markSeen,
  };
}
