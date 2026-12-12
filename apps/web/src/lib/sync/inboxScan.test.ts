// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { directCore } from '../../core/testing/directCore';
import { createFakeDriveClient } from '../drive/fakeDriveClient';
import { createMemoryStorage } from '../storage';
import type { DriveFileMeta } from '../syncTypes';
import { DeviceSync, ensureSyncFolder, KIND_DEVICE } from './deviceSync';
import {
  fingerprintOf,
  groupSongs,
  inboxCounts,
  loadInboxScan,
  saveInboxScan,
  scanInbox,
  type InboxScan,
} from './inboxScan';
import type { SyncCore } from './syncTypes';

const SONG =
  '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n' +
  '{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n';
const EDITED = SONG.replace('[C]a', '[Am]a');

let core: SyncCore;
beforeAll(async () => {
  core = await directCore();
});

/**
 * Device `wa` (this account) writes song-1's mainline; `wm`, a member on
 * another account, sends a proposal for it.
 */
async function setup() {
  const drive = createFakeDriveClient({ me: 'acct-1' });
  const app = await drive.createFolder('band-sheets', {});
  const folderId = await ensureSyncFolder(drive, app.id);
  const a = new DeviceSync({
    client: drive,
    core,
    folderId,
    songId: 'song-1',
    device: 'wa',
  });
  await a.start({ text: SONG, draft: false, base: null });
  await a.save();

  const file = (name: string) =>
    drive.files().find((f) => f.meta.name === name)!.meta.id;
  const member = await core.openProject(
    'wm',
    drive.bytesOf(file('song-1.project.json'))!,
  );
  await member.putFile('wa', drive.bytesOf(file('song-1.wa.bin'))!);
  await member.pull();
  await member.importText(EDITED);
  const ids = (await member.myProposals()).map((p) => p.id);
  await member.sendBlocks(ids, 1000);
  const memberFile = drive.externalCreateBytes({
    folderId,
    name: 'song-1.wm.bin',
    bytes: (await member.save())!,
    appProperties: { songId: 'song-1', kind: KIND_DEVICE, device: 'wm' },
    owner: 'acct-2',
  });
  await member.dispose();
  return { drive, folderId, a, ids, memberFile };
}

const scan = (
  o: Awaited<ReturnType<typeof setup>>,
  device: string,
  previous: InboxScan | null = null,
) =>
  scanInbox({
    client: o.drive,
    core,
    folderId: o.folderId,
    device,
    previous,
    now: () => 5000,
  });

describe('scanInbox', () => {
  it('finds the proposal on the mainline device and the waiting block on the member', async () => {
    const o = await setup();
    const forA = await scan(o, 'wa');
    expect(forA.scannedAt).toBe(5000);
    expect(forA.songs).toHaveLength(1);
    expect(forA.songs[0].isMainline).toBe(true);
    expect(forA.songs[0].inbox).toHaveLength(1);
    expect(forA.songs[0].inbox[0].writer).toBe('wm');
    expect(forA.songs[0].inbox[0].blocks[0].proposed).toContain('[Am]a');

    const forM = await scan(o, 'wm');
    expect(forM.songs[0].isMainline).toBe(false);
    expect(forM.songs[0].inbox).toEqual([]);
    expect(forM.songs[0].waiting.map((p) => p.id)).toEqual(o.ids);
    expect(forM.songs[0].results).toEqual([]);
  });

  it("keeps the mainline text of my own sketch, not of a member's view", async () => {
    const o = await setup();
    await o.a.markSketch(1);
    await o.a.save();
    const forA = await scan(o, 'wa');
    expect(forA.songs[0].sketch).toBe(SONG);
    const forM = await scan(o, 'wm');
    expect(forM.songs[0].sketch).toBeNull();
  });

  it('writes nothing and founds nothing', async () => {
    const o = await setup();
    const before = o.drive.files().length;
    o.drive.calls.length = 0;
    await scan(o, 'wnew');
    expect(o.drive.files()).toHaveLength(before);
    expect(
      o.drive.calls.filter((c) => /^(create|update|trash)/.test(c)),
    ).toEqual([]);
  });

  it('reads only the songs whose files changed', async () => {
    const o = await setup();
    const first = await scan(o, 'wm');
    o.drive.calls.length = 0;
    const again = await scan(o, 'wm', first);
    expect(o.drive.calls.filter((c) => c.startsWith('download'))).toEqual([]);
    expect(again.songs).toEqual(first.songs);

    // The mainline declines: the member's next scan reads the song again.
    await o.a.pull();
    const view = await o.a.decide('wm', o.ids, false, 'キーが高い', 3000, SONG);
    expect(view).toBe(SONG);
    await o.a.save();
    const after = await scan(o, 'wm', again);
    expect(after.songs[0].waiting).toEqual([]);
    expect(after.songs[0].results).toMatchObject([
      { decision: 'declined', message: 'キーが高い', at: 3000 },
    ]);
  });

  it('ignores a scan made for another device', async () => {
    const o = await setup();
    const forA = await scan(o, 'wa');
    o.drive.calls.length = 0;
    await scan(o, 'wm', forA);
    expect(o.drive.calls.some((c) => c.startsWith('download'))).toBe(true);
  });

  it('keeps the last result of a song it cannot read, and tries again next time', async () => {
    const o = await setup();
    const first = await scan(o, 'wa');
    o.drive.externalUpdateBytes(o.memberFile.id, new Uint8Array([1, 2, 3]));
    const broken = await scan(o, 'wa', first);
    expect(broken.failed).toEqual(['song-1']);
    expect(broken.songs[0].inbox).toEqual(first.songs[0].inbox);
    expect(broken.songs[0].fingerprint).toBe('');
  });

  it('reports progress over the songs it opens', async () => {
    const o = await setup();
    const steps: string[] = [];
    await scanInbox({
      client: o.drive,
      core,
      folderId: o.folderId,
      device: 'wa',
      previous: null,
      now: () => 0,
      onProgress: (d, t) => steps.push(`${d}/${t}`),
    });
    expect(steps).toEqual(['0/1', '1/1']);
  });
});

const meta = (
  id: string,
  appProperties: Record<string, string>,
  modifiedTime = 't1',
): DriveFileMeta => ({
  id,
  name: id,
  version: '1',
  modifiedTime,
  appProperties,
});

describe('groupSongs / fingerprintOf', () => {
  it('groups songs with a project.json, skipping setlists and link files', () => {
    const files = [
      meta('p1', { songId: 's1', kind: 'project' }),
      meta('d1', { songId: 's1', kind: 'device', device: 'wa' }),
      meta('d2', { songId: 's2', kind: 'device', device: 'wa' }),
      meta('p3', { songId: 'set-x', kind: 'project' }),
      meta('l1', { kind: 'link', code: 'X' }),
    ];
    const g = groupSongs(files);
    expect([...g.keys()]).toEqual(['s1']);
    expect(g.get('s1')!.map((f) => f.id)).toEqual(['p1', 'd1']);
  });

  it('changes when any file changes, not with the order', () => {
    const a = meta('a', {});
    const b = meta('b', {});
    expect(fingerprintOf([a, b])).toBe(fingerprintOf([b, a]));
    expect(fingerprintOf([a, { ...b, modifiedTime: 't2' }])).not.toBe(
      fingerprintOf([a, b]),
    );
  });
});

describe('inboxCounts / storage', () => {
  const result = (id: string, at: number) => ({
    id,
    decision: 'adopted' as const,
    message: null,
    by: 'p',
    at,
    place: 'chart' as const,
  });
  const s: InboxScan = {
    v: 2,
    device: 'wa',
    scannedAt: 1,
    failed: [],
    songs: [
      {
        songId: 's1',
        fingerprint: 'f',
        isMainline: true,
        inbox: [
          {
            writer: 'wm',
            blocks: [
              {
                id: 'b1',
                kind: 'changed',
                place: 'chart',
                mainline: 'x',
                proposed: 'y',
              },
              {
                id: 'b2',
                kind: 'changed',
                place: 'chart',
                mainline: 'x',
                proposed: 'y',
              },
            ],
          },
        ],
        waiting: [],
        results: [result('r1', 1), result('r2', 2)],
        sketch: null,
      },
      {
        songId: 'gone',
        fingerprint: 'f',
        isMainline: true,
        inbox: [
          {
            writer: 'wm',
            blocks: [
              {
                id: 'b1',
                kind: 'changed',
                place: 'chart',
                mainline: 'x',
                proposed: 'y',
              },
            ],
          },
        ],
        waiting: [],
        results: [],
        sketch: null,
      },
    ],
  };

  it('counts waiting blocks and unseen results of listed songs', () => {
    expect(
      inboxCounts(
        s,
        (id) => id !== 'gone',
        () => ['r1@1'],
      ),
    ).toEqual({ proposals: 2, newResults: 1 });
    expect(
      inboxCounts(
        null,
        () => true,
        () => [],
      ),
    ).toEqual({
      proposals: 0,
      newResults: 0,
    });
  });

  it('saves and loads a scan for its device only', () => {
    const storage = createMemoryStorage();
    saveInboxScan(storage, s);
    expect(loadInboxScan(storage, 'wa')).toEqual(s);
    expect(loadInboxScan(storage, 'wb')).toBeNull();
    storage.setItem('band-sheets:inbox-scan', '{broken');
    expect(loadInboxScan(storage, 'wa')).toBeNull();
  });
});
