/**
 * The cross-song inbox's scan (#198): what every song of the Drive sync
 * folder has for this device — proposals waiting for its mainline, and what
 * it sent and the verdicts — without opening the songs in an editor.
 *
 * One listing of `band-sheets/sync/`, files grouped by song; only songs whose
 * files changed since the last scan (`fingerprint`) are opened, read-only:
 * `openProject` with my own file, the other devices' files put, `pull`, the
 * reports, `dispose`. A scan never founds a project, never registers a
 * device and never writes a file (that is the editor's `DeviceSync`).
 * Setlists are skipped (no proposals for them).
 */

import type { DriveClient } from '../drive/driveClient';
import { isSetId } from '../setlist';
import type { KeyValueStorage } from '../storage';
import type { DriveFileMeta } from '../syncTypes';
import { KIND_DEVICE, KIND_PROJECT } from './deviceSync';
import { unseenResults } from './proposals';
import type {
  SyncCore,
  SyncInboxEntry,
  SyncMyProposal,
  SyncResult,
} from './syncTypes';

/** What one song has for this device. */
export interface SongScan {
  songId: string;
  /** The song's files when it was read (`fingerprintOf`). */
  fingerprint: string;
  /** This device writes the song's mainline (gets proposals). */
  isMainline: boolean;
  /** Proposals waiting for a decision (mainline devices only). */
  inbox: SyncInboxEntry[];
  /** Blocks I sent that wait for a verdict. */
  waiting: SyncMyProposal[];
  /** Verdicts on what I sent (adopted ones included). */
  results: SyncResult[];
  /**
   * The mainline text of a rough sketch (#175) this device writes the
   * mainline of (「新しい曲のもと」, #200), else null.
   */
  sketch: string | null;
}

export interface InboxScan {
  /** 2 since #200 (`sketch`): older scans are read again in full. */
  v: 2;
  /** The device the scan was made for. */
  device: string;
  /** Milliseconds since the Unix epoch. */
  scannedAt: number;
  /** Every song read, also those with nothing for me. */
  songs: SongScan[];
  /** Songs that could not be read this time (tried again next time). */
  failed: string[];
}

export const INBOX_SCAN_KEY = 'band-sheets:inbox-scan';

/** Songs opened at once (downloads overlap; the core runs one at a time). */
const PARALLEL = 3;

export interface ScanOptions {
  client: DriveClient;
  core: SyncCore;
  /** The `sync` folder's id. */
  folderId: string;
  /** This browser's device id. */
  device: string;
  /** The last scan (its songs are kept when their files did not change). */
  previous: InboxScan | null;
  now(): number;
  /** Songs to open: called before the first and after each one. */
  onProgress?(done: number, total: number): void;
}

const kindOf = (f: DriveFileMeta) => f.appProperties?.kind;

/** The song's files as one string: any change of any file changes it. */
export function fingerprintOf(files: DriveFileMeta[]): string {
  return files
    .map((f) => `${f.id}@${f.modifiedTime}`)
    .sort()
    .join(' ');
}

/** The sync folder's songs (not setlists) with a `project.json`. */
export function groupSongs(
  files: DriveFileMeta[],
): Map<string, DriveFileMeta[]> {
  const bySong = new Map<string, DriveFileMeta[]>();
  for (const f of files) {
    const songId = f.appProperties?.songId;
    const kind = kindOf(f);
    if (!songId || isSetId(songId)) continue;
    if (kind !== KIND_PROJECT && kind !== KIND_DEVICE) continue;
    const list = bySong.get(songId) ?? [];
    list.push(f);
    bySong.set(songId, list);
  }
  for (const [songId, list] of bySong)
    if (!list.some((f) => kindOf(f) === KIND_PROJECT)) bySong.delete(songId);
  return bySong;
}

async function readSong(
  o: ScanOptions,
  songId: string,
  files: DriveFileMeta[],
): Promise<SongScan> {
  const { client, core, device } = o;
  // The oldest `project.json` wins a founding race (as in `DeviceSync`).
  const projectFile = files.find((f) => kindOf(f) === KIND_PROJECT)!;
  const deviceOf = (f: DriveFileMeta) => f.appProperties?.device ?? '';
  const own = files.find(
    (f) => kindOf(f) === KIND_DEVICE && deviceOf(f) === device,
  );
  const [json, ownBytes] = await Promise.all([
    client.downloadBytes(projectFile.id),
    own ? client.downloadBytes(own.id) : Promise.resolve(undefined),
  ]);
  const project = await core.openProject(device, json, ownBytes);
  try {
    const others = files.filter(
      (f) => kindOf(f) === KIND_DEVICE && deviceOf(f) && f !== own,
    );
    const bytes = await Promise.all(
      others.map((f) => client.downloadBytes(f.id)),
    );
    for (let i = 0; i < others.length; i++)
      await project.putFile(deviceOf(others[i]), bytes[i]);
    const pulled = await project.pull();
    if (pulled.unreadable.length > 0)
      throw new Error(`unreadable: ${pulled.unreadable.join(', ')}`);
    const status = await project.status();
    const inbox = status.isMainline ? await project.inbox() : [];
    const mine = await project.myProposals();
    const results = await project.myResults();
    return {
      songId,
      fingerprint: fingerprintOf(files),
      isMainline: status.isMainline,
      inbox,
      waiting: mine.filter((p) => p.state === 'sent' && !p.verdict),
      results,
      sketch:
        status.isSketch && status.isMainline
          ? await project.mainlineText()
          : null,
    };
  } finally {
    await project.dispose();
  }
}

/**
 * Scans the sync folder. Songs whose files did not change keep their last
 * result; a song that cannot be read keeps its last result (without its
 * fingerprint, so the next scan tries again) and is listed in `failed`.
 */
export async function scanInbox(o: ScanOptions): Promise<InboxScan> {
  const files = await o.client.findFiles(o.folderId, {});
  const bySong = groupSongs(files);
  const previous =
    o.previous && o.previous.device === o.device
      ? new Map(o.previous.songs.map((s) => [s.songId, s]))
      : new Map<string, SongScan>();
  const songs = new Map<string, SongScan>();
  const todo: [string, DriveFileMeta[]][] = [];
  for (const [songId, list] of bySong) {
    const last = previous.get(songId);
    if (last && last.fingerprint === fingerprintOf(list))
      songs.set(songId, last);
    else todo.push([songId, list]);
  }

  const failed: string[] = [];
  let done = 0;
  o.onProgress?.(0, todo.length);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const [songId, list] = todo[next++];
      try {
        songs.set(songId, await readSong(o, songId, list));
      } catch (e) {
        console.warn('[inbox] could not read', songId, e);
        failed.push(songId);
        const last = previous.get(songId);
        if (last) songs.set(songId, { ...last, fingerprint: '' });
      }
      o.onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, todo.length) }, worker),
  );

  return {
    v: 2,
    device: o.device,
    scannedAt: o.now(),
    // In the listing's order (stable from scan to scan).
    songs: [...bySong.keys()].flatMap((id) => songs.get(id) ?? []),
    failed,
  };
}

export function loadInboxScan(
  storage: KeyValueStorage | null,
  device: string | null,
): InboxScan | null {
  try {
    const raw = storage?.getItem(INBOX_SCAN_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as InboxScan;
    if (v?.v !== 2 || !Array.isArray(v.songs)) return null;
    if (device !== null && v.device !== device) return null;
    return v;
  } catch {
    return null;
  }
}

export function saveInboxScan(
  storage: KeyValueStorage | null,
  scan: InboxScan,
): void {
  try {
    storage?.setItem(INBOX_SCAN_KEY, JSON.stringify(scan));
  } catch {
    // Full or blocked storage: the next scan reads every song again.
  }
}

/** What the list's 「受信箱（N）」 counts. */
export interface InboxCounts {
  /** Blocks waiting for this device's decision. */
  proposals: number;
  /** Verdicts on what I sent, not shown yet. */
  newResults: number;
}

/**
 * Counts of a scan, for the songs `listed` (a song gone from the list —
 * trashed — is left out); `seen(songId)` = the verdict keys already shown.
 */
export function inboxCounts(
  scan: InboxScan | null,
  listed: (songId: string) => boolean,
  seen: (songId: string) => string[],
): InboxCounts {
  let proposals = 0;
  let newResults = 0;
  for (const s of scan?.songs ?? []) {
    if (!listed(s.songId)) continue;
    for (const e of s.inbox) proposals += e.blocks.length;
    newResults += unseenResults(s.results, seen(s.songId)).length;
  }
  return { proposals, newResults };
}
