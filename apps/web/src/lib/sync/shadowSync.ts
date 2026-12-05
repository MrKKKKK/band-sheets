/**
 * Shadow sync (issue #142): the song's device files on Drive, written and
 * read alongside the `.bandsheet` file, which stays the truth. Nothing here
 * changes what the editor shows; it exercises the sync layer's Drive I/O in
 * real use before the truth moves to the device files.
 *
 * Layout (one folder for every song, so a song's files are one query):
 *
 *     band-sheets/sync/<songId>.project.json   appProperties {songId, kind: project}
 *     band-sheets/sync/<songId>.<device>.bin   appProperties {songId, kind: device, device}
 *
 * The device file is this device's whole pool (crates/core `Project`); the
 * person is the Drive permission id. A device file owned by the signed-in
 * account is that person's other device: a mainline device registers its
 * mainline writer (decided 2026-12-05; `drive.file` only shows own files and
 * picked ones, so the owner is known on the web).
 *
 * Every operation runs in one queue, so the timers and the editor can call
 * in any order.
 */

import type { DriveClient } from '../drive/driveClient';
import type { DriveFileMeta } from '../syncTypes';
import type { SyncCore, SyncProjectApi, SyncStatus } from './syncTypes';

export const SYNC_FOLDER_NAME = 'sync';
export const KIND_PROJECT = 'project';
export const KIND_DEVICE = 'device';

/** `band-sheets/sync`, created when missing (the oldest wins on a race). */
export async function ensureSyncFolder(
  c: DriveClient,
  appFolderId: string,
): Promise<string> {
  const found = await c.findChildFolder(appFolderId, SYNC_FOLDER_NAME);
  if (found) return found.id;
  const created = await c.createChildFolder(appFolderId, SYNC_FOLDER_NAME);
  const oldest = await c.findChildFolder(appFolderId, SYNC_FOLDER_NAME);
  return oldest?.id ?? created.id;
}

/** A random device id (`w` + 12 of a–z0–9): never the display name. */
export function newDeviceId(random: () => number = Math.random): string {
  let s = 'w';
  for (let i = 0; i < 12; i++) s += Math.floor(random() * 36).toString(36);
  return s;
}

export interface ShadowStats {
  writes: number;
  bytesWritten: number;
  downloads: number;
  lastFileSize: number;
  unreadable: string[];
  registered: string[];
}

export interface ShadowSyncOptions {
  client: DriveClient;
  core: SyncCore;
  /** The `sync` folder's id. */
  folderId: string;
  songId: string;
  /** This browser's device id (`newDeviceId`). */
  device: string;
}

const deviceOf = (f: DriveFileMeta) => f.appProperties?.device ?? '';
const isKind = (f: DriveFileMeta, kind: string) =>
  f.appProperties?.kind === kind;

export class ShadowSync {
  private readonly o: ShadowSyncOptions;
  private project: SyncProjectApi | null = null;
  private me = '';
  private ownFileId: string | null = null;
  /** Device files already put in the project: file id → modifiedTime. */
  private readonly seen = new Map<string, string>();
  /** The editor text last imported (the base of the next edit). */
  private imported: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  readonly stats: ShadowStats = {
    writes: 0,
    bytesWritten: 0,
    downloads: 0,
    lastFileSize: 0,
    unreadable: [],
    registered: [],
  };

  constructor(o: ShadowSyncOptions) {
    this.o = o;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(() => {
      if (this.disposed) throw new Error('shadow sync disposed');
      return fn();
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** Opens (or founds) the song's project, reads every device file and imports `text`. */
  start(text: string): Promise<void> {
    return this.run(async () => {
      if (this.project) return;
      const { client, folderId, songId } = this.o;
      this.me = await client.whoAmI();
      const files = await client.findFiles(folderId, { songId });
      const projects = files.filter((f) => isKind(f, KIND_PROJECT));
      this.project = projects.length
        ? await this.openFrom(projects[0], files)
        : await this.found();
      await this.readFiles(await client.findFiles(folderId, { songId }));
      await this.applyText(text);
    });
  }

  private async openFrom(
    projectFile: DriveFileMeta,
    files: DriveFileMeta[],
  ): Promise<SyncProjectApi> {
    const { core, device } = this.o;
    const json = await this.download(projectFile.id);
    const own = files.find(
      (f) => isKind(f, KIND_DEVICE) && deviceOf(f) === device,
    );
    const ownBytes = own ? await this.download(own.id) : undefined;
    const project = await core.openProject(device, json, ownBytes);
    if (own) {
      this.ownFileId = own.id;
      this.seen.set(own.id, own.modifiedTime);
    }
    return project;
  }

  /** Founds the project; when another device founded it at the same time, the oldest wins. */
  private async found(): Promise<SyncProjectApi> {
    const { client, core, folderId, songId, device } = this.o;
    const project = await core.createProject(device, this.me, songId);
    const json = await project.takeCreatedProject();
    if (!json) throw new Error('project.json was not written');
    const mine = await client.createBytes({
      folderId,
      name: `${songId}.project.json`,
      bytes: json,
      appProperties: { songId, kind: KIND_PROJECT },
    });
    const files = await client.findFiles(folderId, { songId });
    const oldest = files.find((f) => isKind(f, KIND_PROJECT));
    if (!oldest || oldest.id === mine.id) return project;
    await project.dispose();
    await client.trash(mine.id);
    return this.openFrom(oldest, files);
  }

  private async download(fileId: string): Promise<Uint8Array> {
    this.stats.downloads += 1;
    return this.o.client.downloadBytes(fileId);
  }

  /** Puts the other devices' new or changed files, pulls, registers own-account devices. */
  private async readFiles(files: DriveFileMeta[]): Promise<void> {
    const project = this.need();
    const devices = files.filter(
      (f) => isKind(f, KIND_DEVICE) && deviceOf(f) && f.id !== this.ownFileId,
    );
    const byDevice = new Map<string, DriveFileMeta>();
    for (const f of devices) {
      if (this.seen.get(f.id) === f.modifiedTime) continue;
      byDevice.set(deviceOf(f), f);
      await project.putFile(deviceOf(f), await this.download(f.id));
      this.seen.set(f.id, f.modifiedTime);
    }
    const pulled = await project.pull();
    this.stats.unreadable = pulled.unreadable;
    // Not loaded: forget it so the next pull downloads it again.
    for (const d of pulled.unreadable) {
      const f = byDevice.get(d);
      if (f) this.seen.delete(f.id);
    }
    await this.registerOwnDevices(devices);
  }

  private async registerOwnDevices(devices: DriveFileMeta[]): Promise<void> {
    const project = this.need();
    const status = await project.status();
    if (!status.isMainline) return;
    const known = new Set(status.mainlineWriters.map((w) => w.writer));
    for (const f of devices) {
      const writer = `${deviceOf(f)}.main`;
      if (f.ownedByMe !== true || known.has(writer)) continue;
      await project.register(writer, this.me);
      known.add(writer);
      this.stats.registered.push(writer);
    }
  }

  private async applyText(text: string): Promise<void> {
    const project = this.need();
    if (text === this.imported) return;
    if (this.imported === null) await project.importText(text);
    else await project.importEdit(this.imported, text);
    this.imported = text;
    if ((await project.status()).isMainline) await project.adoptOwn();
  }

  private need(): SyncProjectApi {
    if (!this.project) throw new Error('shadow sync not started');
    return this.project;
  }

  /** The editor's text changed. */
  edit(text: string): Promise<void> {
    return this.run(() => this.applyText(text));
  }

  /** Reads the other devices' files that changed on Drive. */
  pull(): Promise<void> {
    return this.run(async () => {
      const { client, folderId, songId } = this.o;
      await this.readFiles(await client.findFiles(folderId, { songId }));
    });
  }

  /** Uploads this device's file if it lacks anything. Returns whether it wrote. */
  save(): Promise<boolean> {
    return this.run(async () => {
      const bytes = await this.need().save();
      if (!bytes) return false;
      const { client, folderId, songId, device } = this.o;
      const meta = this.ownFileId
        ? await client.updateBytes(this.ownFileId, bytes)
        : await client.createBytes({
            folderId,
            name: `${songId}.${device}.bin`,
            bytes,
            appProperties: { songId, kind: KIND_DEVICE, device },
          });
      this.ownFileId = meta.id;
      this.seen.set(meta.id, meta.modifiedTime);
      this.stats.writes += 1;
      this.stats.bytesWritten += bytes.byteLength;
      this.stats.lastFileSize = bytes.byteLength;
      return true;
    });
  }

  status(): Promise<SyncStatus> {
    return this.run(() => this.need().status());
  }

  viewText(): Promise<string> {
    return this.run(() => this.need().viewText());
  }

  mainlineText(): Promise<string> {
    return this.run(() => this.need().mainlineText());
  }

  /** Waits for queued work, then frees the project. */
  dispose(): Promise<void> {
    const p = this.queue.then(async () => {
      this.disposed = true;
      await this.project?.dispose();
      this.project = null;
    });
    this.queue = p.catch(() => undefined);
    return p;
  }
}
