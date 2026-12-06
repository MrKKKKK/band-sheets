// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { directCore } from '../../core/testing/directCore';
import {
  createFakeDriveClient,
  type FakeDriveClient,
} from '../drive/fakeDriveClient';
import { DeviceSync, ensureSyncFolder, type StartText } from './deviceSync';
import {
  FROM_DESKTOP,
  KIND_LINK,
  confirmLink,
  createLink,
  listLinks,
  normalizeCode,
  readLink,
  receiveSongs,
  removeLink,
  serveLink,
  type LinkContext,
} from './desktopLink';
import type { SyncCore } from './syncTypes';

const SONG = '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n';
const DESK_SONG =
  '{title: デスクトップの曲}\n\n{start_of_verse: A}\n[G]d\n{end_of_verse}\n';
const WEB = 'wabcdefabcdef';
const DESK = 'd1234abcd5678';
const CODE = 'D-7K3M-Q2';
const copy = (text: string): StartText => ({ text, draft: false, base: null });
const enc = (s: string) => new TextEncoder().encode(s);

let core: SyncCore;
beforeAll(async () => {
  core = await directCore();
});

async function setup() {
  const drive = createFakeDriveClient({ me: 'perm-1' });
  const app = await drive.createFolder('band-sheets', {});
  const syncFolderId = await ensureSyncFolder(drive, app.id);
  const ctx: LinkContext = {
    client: drive,
    core,
    syncFolderId,
    appFolderId: app.id,
    device: WEB,
    me: 'perm-1',
  };
  return { drive, ctx };
}

/** The web app founds `song` and uploads its file. */
async function webFounds(ctx: LinkContext, song: string) {
  const s = new DeviceSync({
    client: ctx.client,
    core,
    folderId: ctx.syncFolderId,
    songId: song,
    device: WEB,
  });
  await s.start(copy(SONG));
  await s.save();
}

/** What the desktop writes through Drive for desktop: its answer. */
function answer(
  drive: FakeDriveClient,
  fileId: string,
  songs: { song: string; project?: string }[],
) {
  drive.externalUpdateBytes(
    fileId,
    enc(
      JSON.stringify({
        format: 'band-sheets-link-1',
        code: CODE,
        webPerson: 'perm-1',
        device: DESK,
        name: '自宅のデスクトップ',
        owner: 'けい',
        person: 'perm-1',
        songs,
      }),
    ),
  );
}

async function writersOf(ctx: LinkContext, song: string) {
  const files = await ctx.client.findFiles(ctx.syncFolderId, { songId: song });
  const project = files.find((f) => f.appProperties?.kind === 'project')!;
  const own = files.find((f) => f.appProperties?.device === WEB)!;
  const p = await core.openProject(
    WEB,
    await ctx.client.downloadBytes(project.id),
    await ctx.client.downloadBytes(own.id),
  );
  const s = await p.status();
  await p.dispose();
  return s.mainlineWriters.map((w) => w.writer);
}

describe('normalizeCode', () => {
  it('reads a code however it was typed', () => {
    expect(normalizeCode('D-7K3M-Q2')).toBe(CODE);
    expect(normalizeCode('7k3mq2')).toBe(CODE);
    expect(normalizeCode(' d 7k3m q2 ')).toBe(CODE);
    expect(normalizeCode('D7K3MQ2')).toBe(CODE);
    expect(normalizeCode('DK3MQ2')).toBe('D-DK3M-Q2');
  });

  it('refuses what cannot be a code', () => {
    expect(normalizeCode('')).toBeNull();
    expect(normalizeCode('7K3M')).toBeNull();
    expect(normalizeCode('0K3MQ2')).toBeNull(); // no 0 / O / 1 / I
    expect(normalizeCode('7K3MQ2X')).toBeNull();
  });
});

describe('readLink', () => {
  const meta = {
    id: 'f1',
    name: `link-${CODE}.json`,
    version: '1',
    modifiedTime: '',
    appProperties: { kind: KIND_LINK, code: CODE },
  };

  it('is waiting until the desktop answers with its code', () => {
    expect(readLink(meta, null).state).toBe('waiting');
    expect(readLink(meta, '{').state).toBe('waiting');
    expect(
      readLink(
        meta,
        JSON.stringify({
          format: 'band-sheets-link-1',
          code: 'D-AAAA-AA',
          device: DESK,
        }),
      ).state,
    ).toBe('waiting');
    const answered = readLink(
      meta,
      JSON.stringify({
        format: 'band-sheets-link-1',
        code: CODE,
        device: DESK,
        name: 'n',
        songs: [
          { song: 's1' },
          { song: '../x' },
          { song: 's2', project: '{}' },
        ],
      }),
    );
    expect(answered.state).toBe('answered');
    expect(answered.songs).toEqual([
      { song: 's1' },
      { song: 's2', project: '{}' },
    ]);
    expect(
      readLink(
        { ...meta, appProperties: { ...meta.appProperties, linked: '1' } },
        null,
      ).state,
    ).toBe('linked');
  });
});

describe('linking a desktop', () => {
  it('links, registers, makes places, receives its songs and unlinks', async () => {
    const { drive, ctx } = await setup();
    await webFounds(ctx, 'song-a');

    const created = await createLink(ctx, CODE);
    expect(created.state).toBe('waiting');
    expect((await createLink(ctx, CODE)).fileId).toBe(created.fileId);
    const body = JSON.parse(
      new TextDecoder().decode(drive.bytesOf(created.fileId)),
    );
    expect(body).toEqual({
      format: 'band-sheets-link-1',
      code: CODE,
      webPerson: 'perm-1',
    });

    // The desktop founded song-b: its project.json comes in the answer.
    const desk = await core.createProject(DESK, 'perm-1', 'song-b');
    const project = new TextDecoder().decode(await desk.takeCreatedProject());
    await desk.importText(DESK_SONG);
    await desk.adoptOwn();
    const deskFile = (await desk.save())!;
    answer(drive, created.fileId, [
      { song: 'song-a' },
      { song: 'song-b', project },
    ]);
    const [link] = await listLinks(drive, ctx.syncFolderId);
    expect(link).toMatchObject({
      state: 'answered',
      device: DESK,
      name: '自宅のデスクトップ',
      owner: 'けい',
    });

    const served = await confirmLink(ctx, link);
    expect(served).toEqual({
      placed: ['song-a', 'song-b'],
      founded: ['song-b'],
    });
    expect((await listLinks(drive, ctx.syncFolderId))[0].state).toBe('linked');
    expect(await writersOf(ctx, 'song-a')).toContain(`${DESK}.main`);
    const places = drive
      .files()
      .filter(
        (f) =>
          f.meta.appProperties?.kind === 'device' &&
          f.meta.appProperties?.device === DESK,
      )
      .map((f) => [f.meta.name, f.meta.appProperties?.songId]);
    expect(places).toEqual([
      ['song-a.d1234abcd5678.bin', 'song-a'],
      ['song-b.d1234abcd5678.bin', 'song-b'],
    ]);
    const bProject = drive
      .files()
      .find((f) => f.meta.name === 'song-b.project.json')!;
    expect(bProject.meta.appProperties?.from).toBe(FROM_DESKTOP);
    // Served again: nothing new.
    const again = (await listLinks(drive, ctx.syncFolderId))[0];
    expect(await serveLink(ctx, again)).toEqual({ placed: [], founded: [] });

    // Not received while the desktop's place is empty.
    expect(await receiveSongs(ctx)).toEqual([]);
    const placeB = drive
      .files()
      .find((f) => f.meta.name === 'song-b.d1234abcd5678.bin')!;
    drive.externalUpdateBytes(placeB.meta.id, deskFile);
    expect(await receiveSongs(ctx)).toEqual([
      { songId: 'song-b', title: 'デスクトップの曲' },
    ]);
    const exported = drive
      .files()
      .find(
        (f) =>
          f.meta.appProperties?.songId === 'song-b' &&
          !f.meta.appProperties?.kind,
      );
    expect(exported?.text).toBe(DESK_SONG);
    expect(await receiveSongs(ctx)).toEqual([]);
    // Exported but the mark was lost: marked again, never exported twice.
    await drive.setAppProperties(bProject.meta.id, { received: '' });
    expect(await receiveSongs(ctx)).toEqual([]);
    expect(
      drive
        .files()
        .filter(
          (f) =>
            f.meta.appProperties?.songId === 'song-b' &&
            !f.meta.appProperties?.kind,
        ),
    ).toHaveLength(1);
    await desk.dispose();

    // つなぐのをやめる: off the mainline, link file in the trash, places stay.
    await removeLink(ctx, (await listLinks(drive, ctx.syncFolderId))[0]);
    expect(await writersOf(ctx, 'song-a')).not.toContain(`${DESK}.main`);
    expect(await listLinks(drive, ctx.syncFolderId)).toEqual([]);
    expect(
      drive
        .files()
        .filter(
          (f) =>
            f.meta.appProperties?.kind === 'device' &&
            f.meta.appProperties?.device === DESK &&
            !f.trashed,
        ),
    ).toHaveLength(2);
  });

  it('the editor registers a desktop only while it is linked', async () => {
    const { drive, ctx } = await setup();
    await webFounds(ctx, 'song-a');
    // A place for the desktop (made while linked) with its file in it.
    const desk = await core.openProject(
      DESK,
      drive.bytesOf(
        drive.files().find((f) => f.meta.name === 'song-a.project.json')!.meta
          .id,
      )!,
    );
    await desk.importText(SONG.replace('[C]a', '[C]desk'));
    const place = await drive.createBytes({
      folderId: ctx.syncFolderId,
      name: `song-a.${DESK}.bin`,
      bytes: (await desk.save())!,
      appProperties: { songId: 'song-a', kind: 'device', device: DESK },
    });
    await desk.dispose();
    const editor = () =>
      new DeviceSync({
        client: drive,
        core,
        folderId: ctx.syncFolderId,
        songId: 'song-a',
        device: WEB,
      });

    const s = editor();
    await s.start(copy(SONG));
    expect(s.stats.registered).toEqual([]);
    await s.dispose();

    const link = await createLink(ctx, CODE);
    answer(drive, link.fileId, []);
    await confirmLink(ctx, (await listLinks(drive, ctx.syncFolderId))[0]);
    expect(await writersOf(ctx, 'song-a')).toContain(`${DESK}.main`);
    expect(place.id).toBeTruthy();
  });

  it('cancels a link the desktop never answered', async () => {
    const { drive, ctx } = await setup();
    const link = await createLink(ctx, CODE);
    await removeLink(ctx, link);
    expect(await listLinks(drive, ctx.syncFolderId)).toEqual([]);
  });
});
