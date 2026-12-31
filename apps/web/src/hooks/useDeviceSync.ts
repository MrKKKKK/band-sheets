import { useCallback, useEffect, useRef, useState } from 'react';
import { ensureFolder, exportSong, textHash } from '../lib/drive/songSync';
import {
  autoAdoptEnabled,
  deviceSyncEnabled,
  loadBase,
  loadSeenVerdicts,
  pendingSketches,
  saveSeenVerdicts,
  setSketchPending,
  setAutoAdopt as storeAutoAdopt,
  loadDraftRecord,
  loadIndex,
  loadSyncBase,
  loadSyncDeviceId,
  removeDraft,
  saveBase,
  saveSyncBase,
  type KeyValueStorage,
} from '../lib/storage';
import { isSetId } from '../lib/setlist';
import { SaveCadence, PULL_EVERY_MS } from '../lib/sync/saveCadence';
import {
  DeviceSync,
  ensureSyncFolder,
  newDeviceId,
  type ChooseResult,
} from '../lib/sync/deviceSync';
import { DesktopSync, type DesktopCommands } from '../lib/sync/desktopSync';
import { folderBase, folderEntry } from '../lib/sync/desktopLibrary';
import type { EditorSync, ProposalState } from '../lib/sync/editorSync';
import { unseenResults, verdictKey } from '../lib/sync/proposals';
import type { SyncConflict, SyncCore, SyncResult } from '../lib/sync/syncTypes';
import type { SaveState } from '../lib/syncTypes';
import { failReason, type DriveSession } from './useDriveSession';
import { entryFor, findEntry, upsertEntry } from './useSongLibrary';

let sharedCore: Promise<SyncCore> | null = null;

/** The app's core client (Worker + WebAssembly), loaded on first use. */
export function appCore(): Promise<SyncCore> {
  sharedCore ??= import('../core/coreClient').then((m) => m.createCoreClient());
  return sharedCore;
}

/** Other devices' changes reach the editor only after this long without typing. */
export const QUIET_MS = 1500;

const warn = (...a: unknown[]) => console.warn('[device-sync]', ...a);
/** What sync did, for checking it on real Drive (like #142's shadow log). */
const log = (...a: unknown[]) => console.info('[device-sync]', ...a);

/** The song as the editor opened it (useSongDocument, phase 'ready'). */
export interface SyncOpen {
  /** The editor's text when it opened. */
  text: string;
  /** `text` is a draft (edits that may not be in the device files yet). */
  draft: boolean;
  /** The `.bandsheet` text it was opened from or saved as (null: unknown / not on Drive). */
  driveText: string | null;
  /** The song's `.bandsheet` file (null: not on Drive yet). */
  fileId: string | null;
  /**
   * The `.bandsheet`'s `syncHash` as Drive gave it when opening ('' = none;
   * null = Drive not checked). Not `textHash(driveText)`: the file was
   * written outside device sync, and its text is imported as an edit.
   */
  driveHash?: string | null;
}

export interface DeviceSyncView {
  /**
   * Device sync runs for this song (signed in, switch not off): the editor
   * saves through it, never through the M7 `.bandsheet` flow.
   */
  active: boolean;
  saveState: SaveState;
  /** My view's 案A/案B blocks (the editor shows the first value of each). */
  conflicts: SyncConflict[];
  /** Every edit, synchronously from App's onTextChange. */
  noteEdit(text: string): void;
  /** Ctrl+S / the save button: write now. */
  flush(): void;
  /** Imports and saves what was typed, if anything waits (no-op else). */
  catchUp(): void;
  /** Reads what is new now (a draft an AI just wrote), not in 30 s. */
  readNew(): void;
  /**
   * Settles conflict `id` to `text`, one of its candidates (the picker,
   * #149): the editor gets the new view through `onIncoming` at once.
   * `stale`: the place had changed meanwhile and nothing was chosen.
   */
  choose(
    id: string,
    text: string,
    keep?: readonly string[],
  ): Promise<ChooseResult>;
  /** The inbox, my proposals and the verdicts (#173); null until sync started. */
  proposals: ProposalState | null;
  /** Verdicts on what I sent that this device has not shown yet. */
  unseenResults: SyncResult[];
  /** The results were shown. */
  markResultsSeen(): void;
  /** 「自動で採用」 on this device (meaningful on mainline devices). */
  autoAdopt: boolean;
  setAutoAdopt(on: boolean): void;
  /** Proposal actions; the editor gets the new view through `onIncoming`. */
  proposalActions: ProposalActions;
  /** A rough sketch (#175): not on the song list until 「曲にする」. */
  sketch: boolean;
  /** 「曲にする」: takes the sketch mark off and saves. */
  promoteSketch(): Promise<void>;
}

export interface ProposalActions {
  send(ids: string[]): Promise<void>;
  unsend(ids: string[]): Promise<void>;
  revert(ids: string[]): Promise<void>;
  decide(
    writer: string,
    ids: string[],
    adopt: boolean,
    message: string,
  ): Promise<void>;
  adoptMine(ids: string[]): Promise<void>;
}

/** What a proposal action does to the sync, given the editor's text. */
type ProposalOp = (
  sync: EditorSync,
  current: string,
  at: number,
) => Promise<string>;

export interface DeviceSyncOptions {
  /** Pass a stable function (module-level) or the effect restarts. */
  loadCore?: () => Promise<SyncCore>;
  /**
   * Another device's change for the editor: the caller replaces the
   * editor's text with it (App `incomingText`) and treats it as the
   * current text (not as an edit).
   */
  onIncoming(text: string): void;
  now?: () => Date;
  /**
   * The desktop app with a sync folder (#156): the song syncs through the
   * app's commands instead of Drive (no sign-in, no `.bandsheet` export).
   * Pass a stable object or the effect restarts.
   */
  desktop?: DesktopCommands | null;
}

const sameConflicts = (a: SyncConflict[], b: SyncConflict[]) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Issue #144: the open song saved into this device's file on Drive and kept
 * in step with the other devices' files. Writes at the `SaveCadence` (and at
 * once on `flush`, pagehide, a hidden tab, leaving the song), importing the
 * editor's text only then: one change in the sync history per save, not
 * per keystroke (#153; undo stays the editor's own); reads on
 * open, every 30 s, on focus and when back online; gives the editor the
 * view when the user has not typed for `QUIET_MS`. The mainline is exported
 * to the song's `.bandsheet` after each save on a mainline device.
 *
 * `open` is null until the song is open; sync starts once the song is on
 * Drive or was edited (an untouched new song makes no files).
 *
 * In the desktop app with a sync folder (`o.desktop`, #156) the same flow
 * runs through the app's commands (`DesktopSync`): the song syncs once it
 * is in the folder or was edited, and each save records the saved text as
 * the song's base and list entry instead of exporting a `.bandsheet`.
 */
/**
 * Whether this device's edits of the song go into the mainline by
 * themselves: the 「自動で採用」 switch (#194: off by default on the web),
 * except a setlist, which has no proposals and always goes in.
 */
function adoptsOwn(
  storage: KeyValueStorage | null,
  songId: string,
  desktop: boolean,
): boolean {
  return isSetId(songId) || autoAdoptEnabled(storage, desktop);
}

export function useDeviceSync(
  session: DriveSession,
  songId: string,
  open: SyncOpen | null,
  o: DeviceSyncOptions,
): DeviceSyncView {
  const { storage, client, status } = session;
  const desktop = o.desktop ?? null;
  const active = desktop
    ? open !== null
    : deviceSyncEnabled(storage) && status === 'signedIn' && open !== null;
  const [edited, setEdited] = useState(false);
  /** The song is in the desktop's sync folder (#156). */
  const [inFolder, setInFolder] = useState(false);
  const synced = desktop ? inFolder : open?.fileId != null;
  const wanted = active && (synced || edited);

  useEffect(() => {
    if (!desktop || !active) return;
    let cancelled = false;
    desktop
      .songs()
      .then((songs) => {
        if (!cancelled && songs.includes(songId)) setInFolder(true);
      })
      .catch(warn);
    return () => {
      cancelled = true;
    };
  }, [desktop, active, songId]);

  const loadCore = o.loadCore ?? appCore;
  const live = useRef({ o, open, device: session.device });
  useEffect(() => {
    live.current = { o, open, device: session.device };
  });

  const [state, setState] = useState<{
    saveState: SaveState;
    conflicts: SyncConflict[];
    proposals: ProposalState | null;
    sketch: boolean;
  }>(() => ({
    saveState: { kind: 'unconfirmed', at: '' },
    conflicts: [],
    proposals: null,
    sketch: findEntry(storage, songId)?.sketch === true,
  }));
  const [autoAdopt, setAutoAdoptState] = useState(() =>
    adoptsOwn(storage, songId, desktop !== null),
  );
  const [seen, setSeen] = useState(() => loadSeenVerdicts(storage, songId));
  const textRef = useRef(open?.text ?? '');
  const lastEditAt = useRef(0);
  /** Sync started once in this editor: a restart imports the current text. */
  const startedOnce = useRef(false);
  const syncRef = useRef<EditorSync | null>(null);
  const cadenceRef = useRef<SaveCadence | null>(null);
  /** Ctrl+S / the save button: save now even without a pending edit. */
  const flushNow = useRef<() => void>(() => {});
  const chooseNow = useRef<DeviceSyncView['choose']>(async () => 'stale');
  const actNow = useRef<(op: ProposalOp) => Promise<void>>(async () => {});
  /** Set while sync runs (or starts) for this song (#175). */
  const promoteNow = useRef<(() => Promise<void>) | null>(null);
  const pullNow = useRef<() => void>(() => {});

  useEffect(() => {
    if (active && !wanted) log('waiting for the first edit', songId);
  }, [active, wanted, songId]);

  useEffect(() => {
    if (!wanted) return;
    const opened = live.current.open!;
    // A new song starts on its first edit: keep what was typed.
    if (lastEditAt.current === 0 && !startedOnce.current)
      textRef.current = opened.text;
    let stopped = false;
    let sync: EditorSync | null = null;
    let starting: Promise<void> | null = null;
    let appFolder = '';
    let fileId = opened.fileId;
    let exported = opened.driveText;
    /** Whether the `.bandsheet` says sketch (#175), as the list read it. */
    let exportedSketch = findEntry(storage, songId)?.sketch === true;
    let offerTimer: ReturnType<typeof setTimeout> | undefined;
    /** A save asked for before sync had started: done right after. */
    let saveWanted = false;
    /** The last save (and export): leaving the song waits for it. */
    let saving: Promise<void> = Promise.resolve();
    const now = () => (live.current.o.now?.() ?? new Date()).toISOString();
    /** Errors after leaving the song are expected (the queue was disposed). */
    const fail = (e: unknown) => {
      if (!stopped) warn(e);
    };
    const set = (fn: (s: typeof state) => typeof state) => {
      if (!stopped) setState(fn);
    };
    const setSave = (saveState: SaveState) => set((s) => ({ ...s, saveState }));

    const refreshConflicts = async () => {
      if (!sync) return;
      const conflicts = await sync.conflicts();
      const proposals = await sync.proposals();
      const sketch = (await sync.status()).isSketch;
      if (stopped) return;
      // The list shows a sketch apart (#175): keep its entry in step.
      const entry = findEntry(storage, songId);
      if (entry && (entry.sketch === true) !== sketch) {
        const next = { ...entry };
        if (sketch) next.sketch = true;
        else delete next.sketch;
        upsertEntry(storage, next);
      }
      set((s) => ({
        ...s,
        sketch,
        conflicts: sameConflicts(s.conflicts, conflicts)
          ? s.conflicts
          : conflicts,
        proposals:
          JSON.stringify(s.proposals) === JSON.stringify(proposals)
            ? s.proposals
            : proposals,
      }));
    };

    /** Gives the editor the view once typing paused. */
    const offer = async () => {
      clearTimeout(offerTimer);
      if (!sync || stopped) return;
      const wait = lastEditAt.current + QUIET_MS - Date.now();
      if (wait > 0) {
        offerTimer = setTimeout(() => void offer().catch(fail), wait);
        return;
      }
      const current = textRef.current;
      const view = await sync.viewFor(current);
      if (view === null || stopped || textRef.current !== current) return;
      textRef.current = view;
      // Queued before any later edit, so that edit is based on the view.
      void sync.accept(view, current).catch(fail);
      live.current.o.onIncoming(view);
      log('editor updated from other devices', songId);
      // Soon record the view as the saved base: a draft of it (autosave)
      // must not count the other devices' changes as mine on the next open.
      cadence.touch();
    };

    /** Desktop: the list shows the song as saved (no `.bandsheet` file). */
    const recordInList = (text: string, sketch: boolean) => {
      if (loadBase(storage, songId)?.text === text) return;
      const at = now();
      saveBase(storage, songId, folderBase(text, at));
      upsertEntry(storage, {
        ...folderEntry(songId, text, at),
        ...(sketch ? { sketch: true } : {}),
      });
      const draft = loadDraftRecord(storage, songId);
      if (draft && draft.text === text) removeDraft(storage, songId);
    };

    const exportMainline = async () => {
      if (!sync) return;
      const status = await sync.status();
      if (desktop) {
        if (sync.savedText !== null)
          recordInList(sync.savedText, status.isSketch);
        return;
      }
      if (!status.isMainline) return;
      const text = await sync.mainlineText();
      const sketch = status.isSketch;
      if (text === exported && sketch === exportedSketch) return;
      const r = await exportSong(client, {
        songId,
        folderId: appFolder,
        fileId,
        text,
        device: live.current.device,
        sketch,
      });
      if (r.kind === 'missing') return; // deleted elsewhere: leave it
      exported = text;
      exportedSketch = sketch;
      log('exported', songId, r.base.fileId);
      fileId = r.base.fileId;
      saveBase(storage, songId, r.base);
      upsertEntry(storage, {
        ...entryFor(songId, r.base),
        ...(sketch ? { sketch: true } : {}),
      });
      const draft = loadDraftRecord(storage, songId);
      if (draft && draft.text === text) removeDraft(storage, songId);
    };

    const save = async () => {
      if (!sync) {
        saveWanted = true;
        void start();
        return;
      }
      const s = sync;
      setSave({ kind: 'saving' });
      try {
        // One change in the sync history per save, not per keystroke
        // (#153): the editor's text is imported only now.
        await s.edit(textRef.current);
        const wrote = await s.save();
        if (wrote) log('saved', songId, { ...s.stats });
        if (s.savedText !== null) {
          saveSyncBase(storage, songId, s.savedText);
          // The device file now carries the sketch mark (#175).
          if (
            pendingSketches(storage).includes(songId) &&
            (await s.status()).isSketch
          )
            setSketchPending(storage, songId, false);
        }
        await exportMainline();
        await refreshConflicts();
        if (!cadence.pending) setSave({ kind: 'saved', at: now() });
        // Other devices' changes wait while edits are not imported.
        await offer();
      } catch (e) {
        fail(e);
        setSave({ kind: 'failed', reason: failReason(e) });
      }
    };
    const cadence = new SaveCadence(() => {
      saving = saving.then(save);
    });
    cadenceRef.current = cadence;

    const pull = () => {
      if (!sync) {
        void start();
        return;
      }
      const s = sync;
      void s
        .pull()
        .then(async () => {
          // Read something new (or registered a device): relay it.
          const status = await s.status();
          if (status.needsSave) {
            log('read other devices', songId, { ...s.stats, status });
            cadence.touch();
          }
          await refreshConflicts();
          await offer();
        })
        .catch(fail);
    };

    pullNow.current = pull;

    const start = () => {
      starting ??= (async () => {
        let s: EditorSync;
        if (desktop) s = new DesktopSync({ commands: desktop, songId });
        else {
          const core = await loadCore();
          appFolder = await ensureFolder(client, loadIndex(storage).folderId);
          const folderId = await ensureSyncFolder(client, appFolder);
          if (stopped) return;
          s = new DeviceSync({
            client,
            core,
            folderId,
            songId,
            device: loadSyncDeviceId(storage, () => newDeviceId()),
          });
        }
        const savedBase = loadSyncBase(storage, songId);
        // Written outside device sync (M7 saving, an older app, a project
        // left behind by #142's shadow sync): the file's text is my edit.
        const outside =
          !opened.draft &&
          opened.driveText !== null &&
          opened.driveHash != null &&
          opened.driveHash !== textHash(opened.driveText);
        const first = !startedOnce.current;
        const startText = first
          ? {
              text: opened.text,
              draft: opened.draft || outside,
              base: outside ? null : (savedBase ?? opened.driveText),
              // Not on Drive (or in the folder) yet: made here (#194).
              newSong: opened.fileId === null && opened.driveText === null,
            }
          : // Restarted (signed in again): what the editor holds now.
            { text: textRef.current, draft: true, base: savedBase };
        // Before start: starting adopts my edits on a mainline device.
        await s.setAutoAdopt(adoptsOwn(storage, songId, desktop !== null));
        await s.start(startText);
        if (stopped) {
          void s.dispose();
          return;
        }
        sync = s;
        syncRef.current = s;
        startedOnce.current = true;
        log('started', songId, {
          ...(await s.status()),
          outside: first && outside,
        });
        // A sketch made here (#175): the project carries the mark from now.
        if (pendingSketches(storage).includes(songId)) {
          const at = (live.current.o.now?.() ?? new Date()).getTime();
          // Pending until a save holds it (mark_sketch is idempotent).
          await s.markSketch(at);
          saveWanted = true;
        }
        setSave({ kind: 'saved', at: now() });
        await refreshConflicts();
        // The first save imports what was typed while starting, writes
        // this device's file if it lacks anything and exports a song that
        // is not on Drive yet.
        cadence.touch();
        if (saveWanted) cadence.flush();
        await offer();
      })().catch((e) => {
        starting = null;
        fail(e);
        setSave({ kind: 'failed', reason: failReason(e) });
      });
      return starting;
    };

    const flush = () => cadence.flush();
    flushNow.current = () => {
      cadence.touch();
      cadence.flush();
    };
    chooseNow.current = async (id, text, keep) => {
      if (!sync || stopped) return 'stale';
      const current = textRef.current;
      const { view, result } = await sync.choose(
        id,
        text,
        current,
        keep,
        (live.current.o.now?.() ?? new Date()).getTime(),
      );
      if (stopped) return result;
      // The dialog is modal: nothing was typed meanwhile.
      if (view !== current && textRef.current === current) {
        textRef.current = view;
        live.current.o.onIncoming(view);
      }
      log('chose a version', songId, id, result);
      await refreshConflicts();
      cadence.touch();
      return result;
    };
    actNow.current = async (op) => {
      if (!sync || stopped) return;
      const current = textRef.current;
      const at = (live.current.o.now?.() ?? new Date()).getTime();
      const view = await op(sync, current, at);
      if (stopped) return;
      // The proposals dialog is modal: nothing was typed meanwhile.
      if (view !== current && textRef.current === current) {
        textRef.current = view;
        live.current.o.onIncoming(view);
      }
      await refreshConflicts();
      cadence.touch();
      cadence.flush();
    };
    promoteNow.current = async () => {
      // Still starting: promote once the project is open, never just the
      // local marks (the mainline would bring the sketch back).
      if (!sync) await start();
      if (!sync || stopped) return;
      await sync.promoteSketch();
      log('promoted the sketch', songId);
      await refreshConflicts();
      cadence.touch();
      cadence.flush();
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    const timer = setInterval(pull, PULL_EVERY_MS);
    window.addEventListener('focus', pull);
    window.addEventListener('online', pull);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHidden);
    void start();

    return () => {
      clearInterval(timer);
      clearTimeout(offerTimer);
      window.removeEventListener('focus', pull);
      window.removeEventListener('online', pull);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHidden);
      cadence.flush();
      cadence.cancel();
      stopped = true;
      // After the last save and its export, which still run.
      const last = sync;
      void saving.finally(() => last?.dispose()).catch(warn);
      syncRef.current = null;
      cadenceRef.current = null;
      flushNow.current = () => {};
      chooseNow.current = async () => 'stale';
      actNow.current = async () => {};
      promoteNow.current = null;
      pullNow.current = () => {};
    };
  }, [wanted, client, storage, songId, loadCore, desktop]);

  const noteEdit = useCallback(
    (text: string) => {
      if (!active) return;
      textRef.current = text;
      lastEditAt.current = Date.now();
      setEdited(true);
      // Imported when the cadence saves (or by start), not per keystroke.
      if (!syncRef.current) return;
      setState((s) =>
        s.saveState.kind === 'saving' || s.saveState.kind === 'failed'
          ? s
          : { ...s, saveState: { kind: 'dirty', draftAt: '' } },
      );
      cadenceRef.current?.touch();
    },
    [active],
  );

  const flush = useCallback(() => flushNow.current(), []);
  const readNew = useCallback(() => pullNow.current(), []);
  const catchUp = useCallback(() => {
    const cadence = cadenceRef.current;
    if (cadence?.pending) cadence.flush();
  }, []);
  const choose = useCallback(
    (id: string, text: string, keep?: readonly string[]) =>
      chooseNow.current(id, text, keep),
    [],
  );

  const results = state.proposals?.results;
  const unseen = results ? unseenResults(results, seen) : [];
  const markResultsSeen = useCallback(() => {
    if (!results) return;
    const keys = results.map(verdictKey);
    setSeen(keys);
    saveSeenVerdicts(storage, songId, keys);
  }, [results, storage, songId]);

  const setAutoAdopt = useCallback(
    (on: boolean) => {
      storeAutoAdopt(storage, on);
      setAutoAdoptState(on);
      const s = syncRef.current;
      if (s) void s.setAutoAdopt(on).then(() => flushNow.current(), warn);
    },
    [storage],
  );

  const [proposalActions] = useState<ProposalActions>(() => {
    const act = (op: ProposalOp) => actNow.current(op);
    return {
      send: (ids) => act((s, cur, at) => s.send(ids, at, cur)),
      unsend: (ids) => act((s, cur) => s.unsend(ids, cur)),
      revert: (ids) => act((s, cur) => s.revert(ids, cur)),
      decide: (writer, ids, adopt, message) =>
        act((s, cur, at) => s.decide(writer, ids, adopt, message, at, cur)),
      adoptMine: (ids) => act((s, cur, at) => s.adoptMine(ids, at, cur)),
    };
  });

  return {
    active,
    saveState: state.saveState,
    conflicts: state.conflicts,
    noteEdit,
    flush,
    catchUp,
    readNew,
    choose,
    proposals: state.proposals,
    sketch: state.sketch,
    promoteSketch: useCallback(async () => {
      if (promoteNow.current) return promoteNow.current();
      // Sync never started (nothing typed yet): only the local marks.
      setSketchPending(storage, songId, false);
      const entry = findEntry(storage, songId);
      if (entry?.sketch) {
        const next = { ...entry };
        delete next.sketch;
        upsertEntry(storage, next);
      }
      setState((s) => ({ ...s, sketch: false }));
    }, [storage, songId]),
    unseenResults: unseen,
    markResultsSeen,
    autoAdopt,
    setAutoAdopt,
    proposalActions,
  };
}
