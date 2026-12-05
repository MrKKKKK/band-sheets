import { useEffect, useRef } from 'react';
import { ensureFolder } from '../lib/drive/songSync';
import { loadIndex, loadSyncDeviceId, shadowSyncEnabled } from '../lib/storage';
import { SaveCadence, PULL_EVERY_MS } from '../lib/sync/saveCadence';
import {
  ShadowSync,
  ensureSyncFolder,
  newDeviceId,
} from '../lib/sync/shadowSync';
import type { SyncCore } from '../lib/sync/syncTypes';
import type { DriveSession } from './useDriveSession';

let sharedCore: Promise<SyncCore> | null = null;

/** The app's core client (Worker + WebAssembly), loaded on first use. */
function appCore(): Promise<SyncCore> {
  sharedCore ??= import('../core/coreClient').then((m) => m.createCoreClient());
  return sharedCore;
}

const log = (...a: unknown[]) => console.info('[shadow-sync]', ...a);
const warn = (...a: unknown[]) => console.warn('[shadow-sync]', ...a);

/**
 * Shadow sync for the open song (issue #142): only when
 * `localStorage['band-sheets:shadow-sync'] === '1'` and signed in. Writes this
 * device's file at the `SaveCadence` (and at once on Ctrl+S, pagehide, a
 * hidden tab and leaving the song), reads the other devices' files on open,
 * every 30 s, on focus and when back online. Never changes the editor; logs
 * to the console. `text` is null until the song is open.
 */
export function useShadowSync(
  session: DriveSession,
  songId: string,
  text: string | null,
  o: { loadCore?: () => Promise<SyncCore> } = {},
): void {
  const { storage, client, status } = session;
  const enabled =
    shadowSyncEnabled(storage) && status === 'signedIn' && text !== null;
  const syncRef = useRef<ShadowSync | null>(null);
  const cadenceRef = useRef<SaveCadence | null>(null);
  const textRef = useRef(text);
  // Pass a stable function (module-level) or the effect restarts.
  const loadCore = o.loadCore ?? appCore;

  useEffect(() => {
    textRef.current = text;
  });

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let sync: ShadowSync | null = null;
    const save = () => {
      void sync
        ?.save()
        .then((wrote) => wrote && log('saved', songId, { ...sync?.stats }))
        .catch(warn);
    };
    const cadence = new SaveCadence(save);
    const pull = () => void sync?.pull().catch(warn);
    const flush = () => cadence.flush();
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyS') flush();
    };
    const timer = setInterval(pull, PULL_EVERY_MS);
    window.addEventListener('focus', pull);
    window.addEventListener('online', pull);
    window.addEventListener('pagehide', flush);
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onHidden);

    void (async () => {
      const core = await loadCore();
      const appFolder = await ensureFolder(client, loadIndex(storage).folderId);
      const folderId = await ensureSyncFolder(client, appFolder);
      if (stopped) return;
      sync = new ShadowSync({
        client,
        core,
        folderId,
        songId,
        device: loadSyncDeviceId(storage, () => newDeviceId()),
      });
      syncRef.current = sync;
      cadenceRef.current = cadence;
      await sync.start(textRef.current ?? '');
      log('started', songId, await sync.status());
      cadence.touch();
    })().catch(warn);

    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('focus', pull);
      window.removeEventListener('online', pull);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', onHidden);
      cadence.flush();
      cadence.cancel();
      void sync?.dispose().catch(warn);
      syncRef.current = null;
      cadenceRef.current = null;
    };
  }, [enabled, client, storage, songId, loadCore]);

  useEffect(() => {
    const sync = syncRef.current;
    if (!enabled || text === null || !sync) return;
    void sync.edit(text).catch(warn);
    cadenceRef.current?.touch();
  }, [enabled, text]);
}
