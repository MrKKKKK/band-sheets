/**
 * Linking a desktop to this Drive (issue #162, decided 2026-12-06 in
 * docs/ice-decisions.md). The web app (`drive.file`) sees only files it
 * created, so it creates every file a desktop writes in `band-sheets/sync/`
 * (the desktop, through Drive for desktop, only rewrites them; see
 * crates/core/src/web_folder.rs):
 *
 *     sync/link-<code>.json        the web app creates it, the desktop answers in it
 *     sync/<songId>.project.json   a desktop-founded song's, from the answer
 *     sync/<songId>.<device>.bin   an empty place for the desktop's device file
 *
 * A link is `waiting` (no answer yet), `answered` (the desktop wrote who it
 * is: the person checks name and code) or `linked` (confirmed:
 * `appProperties.linked` and `.device`, which Drive keeps when the desktop
 * rewrites the file; `DeviceSync` registers a desktop's file only then). For a linked desktop the web app makes the places it asks for,
 * registers it on the mainline of every song this browser writes the
 * mainline of, and receives the songs it founded (exports their text as a
 * `.bandsheet`, so they show in the list).
 */

import type { DriveClient } from '../drive/driveClient';
import { exportSong } from '../drive/songSync';
import { parseSong } from '../parseSong';
import type { DriveFileMeta } from '../syncTypes';
import { DeviceSync, KIND_DEVICE, KIND_LINK, KIND_PROJECT } from './deviceSync';
import type { SyncCore, SyncProjectApi } from './syncTypes';

export { KIND_LINK };
export const LINK_FORMAT = 'band-sheets-link-1';
/** `appProperties.from` of a `project.json` made from a desktop's answer. */
export const FROM_DESKTOP = 'desktop';

/**
 * What a long link action is doing (the dialog shows 「12 / 36 曲」):
 * `prepare` founds songs' sync projects, `register` / `unregister` change
 * the mainline writers, `places` makes the desktop's places.
 */
export type LinkStep = 'prepare' | 'register' | 'places' | 'unregister';
export interface LinkProgress {
  step: LinkStep;
  done: number;
  total: number;
}
export type OnLinkProgress = (p: LinkProgress) => void;

/** Songs handled at once (each is a few Drive requests and a core build). */
export const LINK_PARALLEL = 4;

/**
 * Runs `f` on every item, `LINK_PARALLEL` at a time, reporting each one
 * done. The first failure stops taking new items and is thrown.
 */
async function eachSong<T>(
  items: readonly T[],
  step: LinkStep,
  onProgress: OnLinkProgress | undefined,
  f: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let done = 0;
  let failed = false;
  const total = items.length;
  onProgress?.({ step, done, total });
  const worker = async () => {
    while (!failed && next < total) {
      const i = next++;
      try {
        await f(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
      done += 1;
      onProgress?.({ step, done, total });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(LINK_PARALLEL, total) }, worker),
  );
}

/** Code characters (crates/core `device_code`): no 0/O, 1/I. */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SONG_ID = /^[A-Za-z0-9_-]{1,59}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `D-XXXX-XX` from what a person typed (any case, with or without `D-` and
 * hyphens or spaces), or null when it cannot be a code.
 */
export function normalizeCode(input: string): string | null {
  let s = input.toUpperCase().replace(/[\s\-‐－ー]/g, '');
  if (s.length === 7 && s.startsWith('D')) s = s.slice(1);
  if (s.length !== 6 || [...s].some((c) => !CODE_CHARS.includes(c))) {
    return null;
  }
  return `D-${s.slice(0, 4)}-${s.slice(4)}`;
}

export interface LinkSong {
  song: string;
  /** The song's `project.json` text, when `sync/` has none. */
  project?: string;
}

export type LinkState = 'waiting' | 'answered' | 'linked';

export interface DesktopLink {
  fileId: string;
  code: string;
  state: LinkState;
  /** From the desktop's answer. */
  device?: string;
  name?: string;
  owner?: string;
  songs: LinkSong[];
}

export interface LinkContext {
  client: DriveClient;
  core: SyncCore;
  /** `band-sheets/sync`'s id. */
  syncFolderId: string;
  /** `band-sheets`' id (where `.bandsheet` files are). */
  appFolderId: string;
  /** This browser's sync device id. */
  device: string;
  /** The Drive person id (`whoAmI`). */
  me: string;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** The link file's text as a link; anything that does not read is an unanswered link. */
export function readLink(
  meta: DriveFileMeta,
  text: string | null,
): DesktopLink {
  const code = meta.appProperties?.code ?? '';
  const linked = meta.appProperties?.linked === '1';
  const empty: DesktopLink = {
    fileId: meta.id,
    code,
    state: linked ? 'linked' : 'waiting',
    songs: [],
  };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text ?? '') as Record<string, unknown>;
  } catch {
    return empty;
  }
  if (!body || body.format !== LINK_FORMAT || body.code !== code) return empty;
  const device = str(body.device);
  if (!device || !DEVICE_ID.test(device)) return empty;
  const songs: LinkSong[] = [];
  if (Array.isArray(body.songs)) {
    for (const s of body.songs as Record<string, unknown>[]) {
      const song = str(s?.song);
      if (!song || !SONG_ID.test(song)) continue;
      const project = str(s.project);
      songs.push(project ? { song, project } : { song });
    }
  }
  return {
    fileId: meta.id,
    code,
    state: linked ? 'linked' : 'answered',
    device,
    name: str(body.name),
    owner: str(body.owner),
    songs,
  };
}

/** Every link file, oldest first, one per code. */
export async function listLinks(
  c: DriveClient,
  syncFolderId: string,
): Promise<DesktopLink[]> {
  const files = await c.findFiles(syncFolderId, { kind: KIND_LINK });
  const out: DesktopLink[] = [];
  const codes = new Set<string>();
  for (const f of files) {
    const code = f.appProperties?.code;
    if (!code || codes.has(code)) continue;
    codes.add(code);
    let text: string | null = null;
    try {
      text = new TextDecoder().decode(await c.downloadBytes(f.id));
    } catch {
      // Still arriving: read as unanswered this time.
    }
    out.push(readLink(f, text));
  }
  return out;
}

/** Creates `sync/link-<code>.json` (or finds the one there). */
export async function createLink(
  ctx: Pick<LinkContext, 'client' | 'syncFolderId' | 'me'>,
  code: string,
): Promise<DesktopLink> {
  const { client: c, syncFolderId } = ctx;
  const there = await c.findFiles(syncFolderId, { kind: KIND_LINK, code });
  if (there.length > 0) {
    return (await listLinks(c, syncFolderId)).find((l) => l.code === code)!;
  }
  const body = { format: LINK_FORMAT, code, webPerson: ctx.me };
  const meta = await c.createBytes({
    folderId: syncFolderId,
    name: `link-${code}.json`,
    bytes: new TextEncoder().encode(JSON.stringify(body, null, 2)),
    appProperties: { kind: KIND_LINK, code },
  });
  return readLink(meta, null);
}

const isKind = (f: DriveFileMeta, kind: string) =>
  f.appProperties?.kind === kind;
const deviceOf = (f: DriveFileMeta) => f.appProperties?.device ?? '';
const writerOf = (device: string) => `${device}.main`;

/**
 * Opens a song's project as this browser (with its own file); runs `f` and
 * uploads this browser's file if `f` changed it. False when this browser has
 * no file for the song.
 */
async function withOwnProject(
  ctx: LinkContext,
  songId: string,
  f: (p: SyncProjectApi) => Promise<boolean>,
): Promise<boolean> {
  const { client: c, syncFolderId } = ctx;
  const files = await c.findFiles(syncFolderId, { songId });
  const project = files.find((x) => isKind(x, KIND_PROJECT));
  const own = files.find(
    (x) => isKind(x, KIND_DEVICE) && deviceOf(x) === ctx.device,
  );
  if (!project || !own) return false;
  const p = await ctx.core.openProject(
    ctx.device,
    await c.downloadBytes(project.id),
    await c.downloadBytes(own.id),
  );
  try {
    if (!(await f(p))) return false;
    const bytes = await p.save();
    if (bytes) await c.updateBytes(own.id, bytes);
    return true;
  } finally {
    await p.dispose();
  }
}

/** Registers the desktop on the song's mainline, if this browser writes it. */
function registerOn(ctx: LinkContext, songId: string, desktop: string) {
  return withOwnProject(ctx, songId, async (p) => {
    const s = await p.status();
    const writer = writerOf(desktop);
    if (!s.isMainline || s.mainlineWriters.some((w) => w.writer === writer)) {
      return false;
    }
    await p.register(writer, ctx.me);
    return true;
  });
}

/** Takes the desktop off the song's mainline, if this browser writes it. */
function unregisterOn(ctx: LinkContext, songId: string, desktop: string) {
  return withOwnProject(ctx, songId, async (p) => {
    const s = await p.status();
    const writer = writerOf(desktop);
    const w = s.mainlineWriters.find((x) => x.writer === writer);
    if (!s.isMainline || !w || w.founder) return false;
    await p.unregister(writer);
    return true;
  });
}

export interface Served {
  /** Places made for the desktop's device file. */
  placed: string[];
  /** Desktop-founded songs whose `project.json` was made. */
  founded: string[];
}

/**
 * Makes the places a linked desktop asked for (and registers it there,
 * except on the songs in `registered`, done already).
 */
export async function serveLink(
  ctx: LinkContext,
  link: DesktopLink,
  onProgress?: OnLinkProgress,
  registered: ReadonlySet<string> = new Set(),
): Promise<Served> {
  const device = link.device;
  if (link.state !== 'linked' || !device) return { placed: [], founded: [] };
  const { client: c, syncFolderId } = ctx;
  const placed: boolean[] = [];
  const founded: boolean[] = [];
  await eachSong(link.songs, 'places', onProgress, async (s, i) => {
    const { song, project } = s;
    const files = await c.findFiles(syncFolderId, { songId: song });
    if (!files.some((f) => isKind(f, KIND_PROJECT))) {
      if (!project) return;
      await c.createBytes({
        folderId: syncFolderId,
        name: `${song}.project.json`,
        bytes: new TextEncoder().encode(project),
        appProperties: { songId: song, kind: KIND_PROJECT, from: FROM_DESKTOP },
      });
      founded[i] = true;
    }
    if (!files.some((f) => isKind(f, KIND_DEVICE) && deviceOf(f) === device)) {
      await c.createBytes({
        folderId: syncFolderId,
        name: `${song}.${device}.bin`,
        bytes: new Uint8Array(0),
        appProperties: { songId: song, kind: KIND_DEVICE, device },
      });
      placed[i] = true;
      if (!registered.has(song)) await registerOn(ctx, song, device);
    }
  });
  const songs = (marks: boolean[]) =>
    link.songs.filter((_, i) => marks[i]).map((s) => s.song);
  return { placed: songs(placed), founded: songs(founded) };
}

/** Every song with a sync project in `sync/`. */
async function projectSongs(ctx: LinkContext): Promise<string[]> {
  const projects = await ctx.client.findFiles(ctx.syncFolderId, {
    kind: KIND_PROJECT,
  });
  return [...new Set(projects.flatMap((f) => f.appProperties?.songId ?? []))];
}

/** A song on Drive (the list's entry) that may have no sync project yet. */
export interface DriveSong {
  songId: string;
  /** Its `.bandsheet` file. */
  fileId: string;
}

/**
 * Founds the sync project of every song that has none yet (a `.bandsheet`
 * never opened since device sync), as opening it in the editor would, so a
 * desktop sees every song. Returns the songs founded.
 */
export async function foundMissing(
  ctx: LinkContext,
  songs: readonly DriveSong[],
  onProgress?: OnLinkProgress,
): Promise<string[]> {
  const { client: c, syncFolderId } = ctx;
  const made: boolean[] = [];
  await eachSong(
    songs,
    'prepare',
    onProgress,
    async ({ songId, fileId }, i) => {
      if (!SONG_ID.test(songId)) return;
      const there = await c.findFiles(syncFolderId, {
        songId,
        kind: KIND_PROJECT,
      });
      if (there.length > 0) return;
      const text = await c.download(fileId);
      const s = new DeviceSync({
        client: c,
        core: ctx.core,
        folderId: syncFolderId,
        songId,
        device: ctx.device,
      });
      try {
        await s.start({ text, draft: false, base: null });
        await s.save();
        // The .bandsheet now exports the mainline (its sync hash).
        await exportSong(c, {
          songId,
          folderId: ctx.appFolderId,
          fileId,
          text: await s.mainlineText(),
          device: ctx.device,
        });
      } finally {
        await s.dispose();
      }
      made[i] = true;
    },
  );
  return songs.filter((_, i) => made[i]).map((s) => s.songId);
}

/**
 * Confirms an answered link (the person checked name and code): founds the
 * sync project of every song on Drive that has none (`songs`), registers
 * the desktop on every song this browser writes the mainline of, and makes
 * the places it asked for (the desktop asks for the others on its next
 * answer).
 */
export async function confirmLink(
  ctx: LinkContext,
  link: DesktopLink,
  songs: readonly DriveSong[] = [],
  onProgress?: OnLinkProgress,
): Promise<Served> {
  const device = link.device;
  if (!device) throw new Error('the desktop has not answered yet');
  await foundMissing(ctx, songs, onProgress);
  await ctx.client.setAppProperties(link.fileId, { linked: '1', device });
  const linked: DesktopLink = { ...link, state: 'linked' };
  const registered = await projectSongs(ctx);
  await eachSong(registered, 'register', onProgress, (song) =>
    registerOn(ctx, song, device).then(() => undefined),
  );
  return serveLink(ctx, linked, onProgress, new Set(registered));
}

/**
 * 「つなぐのをやめる」/「取り消す」: takes the desktop off every mainline this
 * browser writes and moves the link file to the trash. Its places and what
 * it wrote stay.
 */
export async function removeLink(
  ctx: LinkContext,
  link: DesktopLink,
  onProgress?: OnLinkProgress,
): Promise<void> {
  const device = link.device;
  if (link.state === 'linked' && device) {
    await eachSong(await projectSongs(ctx), 'unregister', onProgress, (song) =>
      unregisterOn(ctx, song, device).then(() => undefined),
    );
  }
  await ctx.client.trash(link.fileId);
}

export interface Received {
  songId: string;
  title: string;
}

/**
 * Songs a linked desktop founded whose text has arrived: exports each as a
 * `.bandsheet` (so the list shows it) and marks its `project.json` received.
 * One whose desktop file is still empty waits for the next call.
 */
export async function receiveSongs(ctx: LinkContext): Promise<Received[]> {
  const { client: c, syncFolderId } = ctx;
  const projects = await c.findFiles(syncFolderId, {
    kind: KIND_PROJECT,
    from: FROM_DESKTOP,
  });
  const out: Received[] = [];
  for (const pf of projects) {
    const songId = pf.appProperties?.songId;
    if (!songId || pf.appProperties?.received === '1') continue;
    // Exported last time but not marked (that write failed): mark it only.
    if ((await c.findFiles(ctx.appFolderId, { songId })).length > 0) {
      await c.setAppProperties(pf.id, { received: '1' });
      continue;
    }
    const files = await c.findFiles(syncFolderId, { songId });
    const p = await ctx.core.openProject(
      ctx.device,
      await c.downloadBytes(pf.id),
    );
    let text = '';
    try {
      for (const f of files) {
        if (
          isKind(f, KIND_DEVICE) &&
          deviceOf(f) &&
          deviceOf(f) !== ctx.device
        ) {
          await p.putFile(deviceOf(f), await c.downloadBytes(f.id));
        }
      }
      await p.pull();
      text = await p.mainlineText();
    } finally {
      await p.dispose();
    }
    if (!text) continue;
    const r = await exportSong(c, {
      songId,
      folderId: ctx.appFolderId,
      fileId: null,
      text,
      device: ctx.device,
    });
    if (r.kind !== 'saved') continue;
    await c.setAppProperties(pf.id, { received: '1' });
    out.push({ songId, title: parseSong(text).meta.title.trim() });
  }
  return out;
}
