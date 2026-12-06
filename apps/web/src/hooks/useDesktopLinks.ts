import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ensureFolder } from '../lib/drive/songSync';
import {
  deviceSyncEnabled,
  loadIndex,
  loadSyncDeviceId,
  type KeyValueStorage,
} from '../lib/storage';
import {
  confirmLink,
  createLink,
  listLinks,
  receiveSongs,
  removeLink,
  serveLink,
  type DesktopLink,
  type DriveSong,
  type LinkContext,
  type LinkProgress,
} from '../lib/sync/desktopLink';
import { ensureSyncFolder, newDeviceId } from '../lib/sync/deviceSync';
import type { SyncCore } from '../lib/sync/syncTypes';
import { appCore } from './useDeviceSync';
import type { DriveSession } from './useDriveSession';

/** Songs received from a desktop and not opened here yet (#162). */
export const FROM_DESKTOP_KEY = 'band-sheets:from-desktop';

function loadFromDesktop(storage: KeyValueStorage | null): string[] {
  try {
    const v = JSON.parse(storage?.getItem(FROM_DESKTOP_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveFromDesktop(storage: KeyValueStorage | null, ids: string[]) {
  try {
    if (ids.length === 0) storage?.removeItem(FROM_DESKTOP_KEY);
    else storage?.setItem(FROM_DESKTOP_KEY, JSON.stringify(ids));
  } catch {
    // Storage full or blocked: the chip is only a hint.
  }
}

const FAILED =
  'Drive に書けませんでした。接続を確かめて、もう一度試してください。';

export interface DesktopLinks {
  /** Signed in with device sync: linking is possible. */
  available: boolean;
  links: DesktopLink[];
  /** When the link files were last read. */
  checkedAt: Date | null;
  busy: boolean;
  /** What 「つなぐ」/「つなぐのをやめる」 is doing, while it runs. */
  progress: LinkProgress | null;
  error: string | null;
  /** Reads the links, serves the linked desktops, receives their songs. */
  refresh(): Promise<void>;
  /** Reads the link files only (the waiting view's poll). */
  poll(): void;
  create(code: string): Promise<boolean>;
  /** `songs`: the list's Drive songs (all get a sync project). */
  confirm(link: DesktopLink, songs: readonly DriveSong[]): Promise<boolean>;
  remove(link: DesktopLink): Promise<boolean>;
  clearError(): void;
  /** Songs received since the notice was last closed. */
  received: number;
  dismissReceived(): void;
  /** Received songs not opened here yet (「デスクトップから」). */
  fromDesktop: ReadonlySet<string>;
  opened(songId: string): void;
}

/**
 * The web app's side of linking desktops (issue #162): `desktopLink.ts`
 * over the signed-in Drive. `refresh` runs when the list is shown; nothing
 * runs while signed out or with device sync off.
 */
export function useDesktopLinks(
  session: DriveSession,
  o: { loadCore?: () => Promise<SyncCore>; onReceived?: () => void } = {},
): DesktopLinks {
  const { client, storage } = session;
  const available = session.status === 'signedIn' && deviceSyncEnabled(storage);
  const loadCore = o.loadCore ?? appCore;
  const onReceived = useRef(o.onReceived);
  useEffect(() => {
    onReceived.current = o.onReceived;
  });

  const [links, setLinks] = useState<DesktopLink[]>([]);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<LinkProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [received, setReceived] = useState(0);
  const [fromDesktop, setFromDesktop] = useState<string[]>(() =>
    loadFromDesktop(storage),
  );

  const base = useRef<Omit<LinkContext, 'core'> | null>(null);
  useEffect(() => {
    base.current = null; // another account or client
  }, [client]);
  const context = useCallback(async (): Promise<Omit<LinkContext, 'core'>> => {
    if (base.current) return base.current;
    const appFolderId = await ensureFolder(client, loadIndex(storage).folderId);
    const syncFolderId = await ensureSyncFolder(client, appFolderId);
    base.current = {
      client,
      appFolderId,
      syncFolderId,
      device: loadSyncDeviceId(storage, () => newDeviceId()),
      me: await client.whoAmI(),
    };
    return base.current;
  }, [client, storage]);
  const withCore = useCallback(
    async (): Promise<LinkContext> => ({
      ...(await context()),
      core: await loadCore(),
    }),
    [context, loadCore],
  );

  const read = useCallback(async () => {
    const ctx = await context();
    const next = await listLinks(ctx.client, ctx.syncFolderId);
    setLinks(next);
    setCheckedAt(new Date());
    return next;
  }, [context]);

  const running = useRef(false);
  const refresh = useCallback(async () => {
    if (!available || running.current) return;
    running.current = true;
    try {
      const all = await read();
      const linked = all.filter((l) => l.state === 'linked');
      if (linked.length === 0) return;
      const ctx = await withCore();
      for (const l of linked) await serveLink(ctx, l);
      const got = await receiveSongs(ctx);
      if (got.length > 0) {
        setReceived((n) => n + got.length);
        setFromDesktop((ids) => {
          const next = [...new Set([...ids, ...got.map((g) => g.songId)])];
          saveFromDesktop(storage, next);
          return next;
        });
        onReceived.current?.();
      }
    } catch (e) {
      console.warn('[desktop-link]', e);
    } finally {
      running.current = false;
    }
  }, [available, read, withCore, storage]);

  const poll = useCallback(() => {
    if (available) read().catch((e) => console.warn('[desktop-link]', e));
  }, [available, read]);

  const act = useCallback(
    async (f: () => Promise<unknown>): Promise<boolean> => {
      setBusy(true);
      setError(null);
      try {
        await f();
        await read();
        return true;
      } catch (e) {
        console.warn('[desktop-link]', e);
        setError(FAILED);
        return false;
      } finally {
        setBusy(false);
        setProgress(null);
      }
    },
    [read],
  );

  const create = useCallback(
    (code: string) => act(async () => createLink(await context(), code)),
    [act, context],
  );
  const confirm = useCallback(
    (link: DesktopLink, songs: readonly DriveSong[]) =>
      act(async () => {
        await confirmLink(await withCore(), link, songs, setProgress);
        // Songs it founded may already be here: receive them now.
        void Promise.resolve().then(refresh);
      }),
    [act, withCore, refresh],
  );
  const remove = useCallback(
    (link: DesktopLink) =>
      act(async () => removeLink(await withCore(), link, setProgress)),
    [act, withCore],
  );

  const opened = useCallback(
    (songId: string) =>
      setFromDesktop((ids) => {
        if (!ids.includes(songId)) return ids;
        const next = ids.filter((x) => x !== songId);
        saveFromDesktop(storage, next);
        return next;
      }),
    [storage],
  );

  const fromSet = useMemo(() => new Set(fromDesktop), [fromDesktop]);
  return {
    available,
    links: available ? links : [],
    checkedAt,
    busy,
    progress,
    error,
    refresh,
    poll,
    create,
    confirm,
    remove,
    clearError: () => setError(null),
    received,
    dismissReceived: () => setReceived(0),
    fromDesktop: fromSet,
    opened,
  };
}
