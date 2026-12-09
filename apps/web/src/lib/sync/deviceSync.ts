/**
 * Device sync (issues #142, #144): the song's device files on Drive are the
 * truth. The editor shows my view (mainline + my layer, `takeView`); its
 * edits go into my layer (`edit`); my file is uploaded by `save`, the other
 * devices' files are read by `pull`. The `.bandsheet` file is an export of
 * the mainline, written by the caller (`exportSong`).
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
 * The editor's side (the queue, imports, the view, choosing) is
 * `EditorSync`'s, shared with the desktop app's `DesktopSync` (#156).
 */

import type { DriveClient } from '../drive/driveClient';
import { isSetId } from '../setlist';
import type { DriveFileMeta } from '../syncTypes';
import { EditorSync, type EditorProject, type Written } from './editorSync';
import type { SyncCore, SyncProjectApi } from './syncTypes';

export type { ChooseResult, StartText, SyncStats } from './editorSync';
export const SYNC_FOLDER_NAME = 'sync';
export const KIND_PROJECT = 'project';
export const KIND_DEVICE = 'device';
/** A desktop's link file (#162, `desktopLink.ts`). */
export const KIND_LINK = 'link';

/** Desktop device ids start with `d` (apps/desktop), the web's with `w`. */
const isDesktop = (device: string) => device.startsWith('d');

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

export interface DeviceSyncOptions {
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

export class DeviceSync extends EditorSync {
  private readonly o: DeviceSyncOptions;
  private api: SyncProjectApi | null = null;
  private me = '';
  private ownFileId: string | null = null;
  /** Device files already put in the project: file id → modifiedTime. */
  private readonly seen = new Map<string, string>();

  constructor(o: DeviceSyncOptions) {
    super();
    this.o = o;
  }

  private needApi(): SyncProjectApi {
    if (!this.api) throw new Error('device sync not started');
    return this.api;
  }

  protected async openProject(): Promise<{
    project: EditorProject;
    founded: boolean;
  }> {
    const { client, folderId, songId } = this.o;
    this.me = await client.whoAmI();
    const files = await client.findFiles(folderId, { songId });
    const projects = files.filter((f) => isKind(f, KIND_PROJECT));
    const founded = projects.length === 0;
    this.api = founded
      ? await this.found()
      : await this.openFrom(projects[0], files);
    return { project: this.api, founded };
  }

  protected async readOthers(): Promise<void> {
    const { client, folderId, songId } = this.o;
    await this.readFiles(await client.findFiles(folderId, { songId }));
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
    const project = await core.createProject(
      device,
      this.me,
      songId,
      isSetId(songId) ? 'parent' : 'song',
    );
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
    const project = this.needApi();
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
    const project = this.needApi();
    const status = await project.status();
    if (!status.isMainline) return;
    const known = new Set(status.mainlineWriters.map((w) => w.writer));
    // A desktop's file is ours too (we made its place, #162): register it
    // only while its link is confirmed, so 「つなぐのをやめる」 lasts.
    let linked: Set<string> | null = null;
    for (const f of devices) {
      const writer = `${deviceOf(f)}.main`;
      if (f.ownedByMe !== true || known.has(writer)) continue;
      if (isDesktop(deviceOf(f))) {
        linked ??= await this.linkedDesktops();
        if (!linked.has(deviceOf(f))) continue;
      }
      await project.register(writer, this.me);
      known.add(writer);
      this.stats.registered.push(writer);
    }
  }

  private async linkedDesktops(): Promise<Set<string>> {
    const { client, folderId } = this.o;
    const links = await client.findFiles(folderId, {
      kind: KIND_LINK,
      linked: '1',
    });
    return new Set(links.map((f) => f.appProperties?.device ?? ''));
  }

  protected async writeOwn(): Promise<Written> {
    const bytes = await this.needApi().save();
    if (!bytes) return { wrote: false, holds: this.ownFileId !== null };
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
    return { wrote: true, holds: true };
  }
}
