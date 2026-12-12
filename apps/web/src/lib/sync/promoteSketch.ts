/**
 * Issue #175: 「曲にする」 from the song list, for a sketch that is not open
 * in the editor. Opens the song's sync project for a moment, takes the
 * sketch note off, saves this device's file and (on Drive) exports the
 * `.bandsheet` again with `appProperties.sketch` '0', so every device's
 * list moves it among the songs. A sketch whose project was never made
 * (left before the first edit) only loses its local mark.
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
    await sync.promoteSketch();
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
        sketch: false,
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
  unmark(d, songId);
}
