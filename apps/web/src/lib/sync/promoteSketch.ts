/**
 * Acting on a song that is not open in the editor (`withSongSync`): opens
 * its sync project for a moment, acts, saves this device's file and (on
 * Drive) exports the mainline to the `.bandsheet` again, then closes it.
 *
 * - Issue #175: 「曲にする」 from the song list. Takes the sketch note off
 *   and exports with `appProperties.sketch` '0', so every device's list
 *   moves it among the songs. A sketch whose project was never made (left
 *   before the first edit) only loses its local mark.
 * - Issue #200: 取り込む / 見送る from the cross-song inbox
 *   (`decideFromInbox`).
 */

import { ensureFolder, exportSong } from '../drive/songSync';
import type { DriveClient } from '../drive/driveClient';
import {
  autoAdoptEnabled,
  type KeyValueStorage,
  loadBase,
  loadDraftRecord,
  loadIndex,
  loadSyncBase,
  loadSyncDeviceId,
  pendingSketches,
  removeDraft,
  saveBase,
  saveSyncBase,
  setSketchPending,
} from '../storage';
import type { SongEntry } from '../syncTypes';
import { DesktopSync, type DesktopCommands } from './desktopSync';
import { DeviceSync, ensureSyncFolder, newDeviceId } from './deviceSync';
import type { EditorSync } from './editorSync';
import type { SyncCore } from './syncTypes';

export interface PromoteSketchDeps {
  storage: KeyValueStorage | null;
  /** The index's entry helpers (`useSongLibrary`'s, passed in to avoid a cycle). */
  findEntry(songId: string): SongEntry | undefined;
  upsertEntry(entry: SongEntry): void;
  entryFor(
    songId: string,
    base: {
      fileId: string;
      version: string;
      modifiedTime: string;
      device?: string;
      text: string;
    },
  ): SongEntry;
  /** The desktop app's commands, else Drive. */
  desktop: DesktopCommands | null;
  client: DriveClient;
  loadCore(): Promise<SyncCore>;
  /** This device's name (written into the `.bandsheet`). */
  device: string;
}

/** Takes the sketch mark off the list entry (and the pending set). */
function unmark(d: PromoteSketchDeps, songId: string): void {
  setSketchPending(d.storage, songId, false);
  const entry = d.findEntry(songId);
  if (entry?.sketch) {
    const next = { ...entry };
    delete next.sketch;
    d.upsertEntry(next);
  }
}

export async function promoteSketch(
  d: PromoteSketchDeps,
  songId: string,
): Promise<void> {
  const { storage } = d;
  const entry = d.findEntry(songId);
  const neverSynced = d.desktop
    ? !(await d.desktop.songs()).includes(songId)
    : !entry?.fileId && pendingSketches(storage).includes(songId);
  if (neverSynced) {
    unmark(d, songId);
    return;
  }
  await withSongSync(d, songId, async (sync) => {
    await sync.promoteSketch();
    return false;
  });
  unmark(d, songId);
}

/**
 * Opens `songId`'s sync for a moment, runs `act` (which returns whether the
 * song is still a sketch), saves and exports the mainline, closes.
 */
export async function withSongSync(
  d: PromoteSketchDeps,
  songId: string,
  act: (sync: EditorSync) => Promise<boolean>,
): Promise<void> {
  const { storage } = d;
  const entry = d.findEntry(songId);
  const base = loadBase(storage, songId);
  const draft = loadDraftRecord(storage, songId);
  const text = draft?.text ?? base?.text ?? '';
  let sync: EditorSync;
  let appFolder = '';
  if (d.desktop) {
    sync = new DesktopSync({ commands: d.desktop, songId });
  } else {
    const core = await d.loadCore();
    appFolder = await ensureFolder(d.client, loadIndex(storage).folderId);
    const folderId = await ensureSyncFolder(d.client, appFolder);
    sync = new DeviceSync({
      client: d.client,
      core,
      folderId,
      songId,
      device: loadSyncDeviceId(storage, () => newDeviceId()),
    });
  }
  try {
    // As the editor does: with 「自動で採用」 off a draft stays in my layer.
    await sync.setAutoAdopt(autoAdoptEnabled(storage, d.desktop != null));
    await sync.start({
      text,
      draft: draft !== null && draft.text !== base?.text,
      base: loadSyncBase(storage, songId) ?? base?.text ?? null,
    });
    const sketch = await act(sync);
    await sync.save();
    if (sync.savedText !== null) saveSyncBase(storage, songId, sync.savedText);
    if (!d.desktop) {
      const mainline = await sync.mainlineText();
      const r = await exportSong(d.client, {
        songId,
        folderId: appFolder,
        fileId: base?.fileId ?? entry?.fileId ?? null,
        text: mainline,
        device: d.device,
        sketch,
      });
      if (r.kind === 'saved') {
        saveBase(storage, songId, r.base);
        d.upsertEntry(d.entryFor(songId, r.base));
        if (draft && draft.text === mainline) removeDraft(storage, songId);
      }
    }
  } finally {
    await sync.dispose();
  }
}

/** The proposal changed since the inbox was read: nothing was decided. */
export class StaleProposal extends Error {
  constructor() {
    super('the proposal changed');
    this.name = 'StaleProposal';
  }
}

/**
 * 取り込む / 見送る blocks of `writer`'s proposal from the cross-song inbox
 * (#200). Throws `StaleProposal` (deciding nothing) when one of `ids` is no
 * longer in that proposal, or (with `seen`: block id → the proposed text
 * the inbox showed) proposes another text now (sent again meanwhile).
 */
export async function decideFromInbox(
  d: PromoteSketchDeps,
  songId: string,
  decision: {
    writer: string;
    ids: string[];
    adopt: boolean;
    message: string;
    at: number;
    seen?: Record<string, string | null>;
  },
): Promise<void> {
  await withSongSync(d, songId, async (sync) => {
    const { inbox } = await sync.proposals();
    const waiting = new Map(
      (inbox.find((e) => e.writer === decision.writer)?.blocks ?? []).map(
        (b) => [b.id, b.proposed],
      ),
    );
    const { seen } = decision;
    const still = (id: string) =>
      waiting.has(id) &&
      (!seen || !(id in seen) || seen[id] === waiting.get(id));
    if (!decision.ids.every(still)) throw new StaleProposal();
    const { writer, ids, adopt, message, at } = decision;
    await sync.decide(
      writer,
      ids,
      adopt,
      message.trim(),
      at,
      await sync.viewText(),
    );
    return (await sync.status()).isSketch;
  });
}
