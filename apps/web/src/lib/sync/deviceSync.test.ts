// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest';
import { directCore } from '../../core/testing/directCore';
import {
  createFakeDriveClient,
  type FakeDriveClient,
} from '../drive/fakeDriveClient';
import type { DriveClient } from '../drive/driveClient';
import {
  DeviceSync,
  ensureSyncFolder,
  newDeviceId,
  KIND_DEVICE,
  type StartText,
} from './deviceSync';
import type { SyncCore } from './syncTypes';

const SONG =
  '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n' +
  '{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n';

/** The editor shows a copy of the song (no draft). */
const copy = (text: string): StartText => ({ text, draft: false, base: null });

let core: SyncCore;
beforeAll(async () => {
  core = await directCore();
});

async function setup(me = 'acct-1') {
  const drive = createFakeDriveClient({ me });
  const app = await drive.createFolder('band-sheets', {});
  const folderId = await ensureSyncFolder(drive, app.id);
  return { drive, folderId };
}

function sync(
  client: DriveClient,
  folderId: string,
  device: string,
  songId = 'song-1',
) {
  return new DeviceSync({ client, core, folderId, songId, device });
}

function deviceFiles(drive: FakeDriveClient) {
  return drive
    .files()
    .filter((f) => f.meta.appProperties?.kind === KIND_DEVICE && !f.trashed);
}

describe('ensureSyncFolder / newDeviceId', () => {
  it('reuses the sync folder', async () => {
    const { drive, folderId } = await setup();
    const app = drive.folders()[0].meta.id;
    expect(await ensureSyncFolder(drive, app)).toBe(folderId);
    expect(drive.folders()).toHaveLength(2);
  });

  it('makes a valid device id', () => {
    expect(newDeviceId()).toMatch(/^w[a-z0-9]{12}$/);
  });
});

describe('DeviceSync', () => {
  it('founds a setlist (set-… id) as a parent project, two devices merge its lines', async () => {
    const { drive, folderId } = await setup();
    const SET =
      '{title: ライブ}\n{kind: setlist}\n\n{song: s1 | 一}\n{song: s2 | 二}\n';
    const a = sync(drive, folderId, 'wa', 'set-1');
    await a.start(copy(SET));
    await a.save();
    const json = drive
      .files()
      .find((f) => f.meta.name === 'set-1.project.json')!;
    const projectJson = JSON.parse(
      new TextDecoder().decode(drive.bytesOf(json.meta.id)),
    );
    expect(projectJson.kind).toBe('parent');

    const b = sync(drive, folderId, 'wb', 'set-1');
    await b.start(copy(SET));
    await b.save();
    await a.pull(); // registers b
    await a.save();
    await b.pull();
    expect((await b.status()).isMainline).toBe(true);
    await a.edit(
      SET.replace('{song: s1 | 一}', '{song: s1 | 一 | transpose: -2}'),
    );
    await b.edit(SET.replace('{song: s2 | 二}', '{song: s2 | 二 | tempo: 90}'));
    await a.save();
    await b.save();
    await a.pull();
    expect(await a.mainlineText()).toBe(
      '{title: ライブ}\n{kind: setlist}\n\n{song: s1 | 一 | transpose: -2}\n{song: s2 | 二 | tempo: 90}\n',
    );
  });

  it('founds the project and writes the device file only when needed', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    expect((await a.status()).isMainline).toBe(true);
    expect(await a.mainlineText()).toBe(SONG);
    expect(await a.save()).toBe(true);
    expect(await a.save()).toBe(false);
    expect(deviceFiles(drive).map((f) => f.meta.name)).toEqual([
      'song-1.wa.bin',
    ]);
    await a.edit(SONG.replace('[C]a', '[C]a2'));
    expect(await a.save()).toBe(true);
    expect(deviceFiles(drive)).toHaveLength(1);
    expect(a.stats.writes).toBe(2);
  });

  it('registers another device of the same account, and keeps both edits', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();

    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    expect((await b.status()).isMainline).toBe(false);
    await b.edit(SONG.replace('[F]b', '[F]b on b'));
    await b.save();

    await a.pull();
    expect(a.stats.registered).toEqual(['wb.main']);
    await a.save();
    await b.pull();
    expect((await b.status()).isMainline).toBe(true);
    // b's own edit reaches the mainline once b may adopt.
    await b.edit(SONG.replace('[F]b', '[F]b on b2'));
    await b.save();
    await a.pull();
    expect(await a.mainlineText()).toContain('[F]b on b2');

    // a's editor still shows its old text and edits another block:
    // b's change is not reverted.
    await a.edit(SONG.replace('[C]a', '[C]a on a'));
    const mainline = await a.mainlineText();
    expect(mainline).toContain('[C]a on a');
    expect(mainline).toContain('[F]b on b2');
  });

  it('does not register a device file of another account', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    await b.save();
    const bytes = drive.bytesOf(deviceFiles(drive)[1].meta.id)!;
    drive.externalCreateBytes({
      folderId,
      name: 'song-1.wx.bin',
      bytes,
      appProperties: { songId: 'song-1', kind: KIND_DEVICE, device: 'wx' },
      owner: 'acct-2',
    });
    await a.pull();
    expect(a.stats.registered).toEqual(['wb.main']);
  });

  it('downloads only changed files and retries one cut short', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    await b.edit(SONG.replace('[F]b', '[F]b2'));
    await b.save();

    await a.pull();
    const downloads = a.stats.downloads;
    await a.pull();
    expect(a.stats.downloads).toBe(downloads);

    const bFile = deviceFiles(drive).find(
      (f) => f.meta.appProperties?.device === 'wb',
    )!;
    const whole = drive.bytesOf(bFile.meta.id)!;
    drive.externalUpdateBytes(bFile.meta.id, whole.slice(0, whole.length / 2));
    await a.pull();
    expect(a.stats.unreadable).toEqual(['wb']);
    await a.pull();
    expect(a.stats.downloads).toBe(downloads + 2);
    drive.externalUpdateBytes(bFile.meta.id, whole);
    await a.pull();
    expect(a.stats.unreadable).toEqual([]);
  });

  it('two devices founding at once end up on the oldest project', async () => {
    const { drive, folderId } = await setup();
    // b founds first; a's first listing ran before b's file existed.
    let first = true;
    const racing: DriveClient = {
      ...drive,
      findFiles: async (id, ap) => {
        if (first) {
          first = false;
          return [];
        }
        return drive.findFiles(id, ap);
      },
    };
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    const a = sync(racing, folderId, 'wa');
    await a.start(copy(SONG));
    const projects = drive
      .files()
      .filter((f) => f.meta.appProperties?.kind === 'project' && !f.trashed);
    expect(projects).toHaveLength(1);
    expect((await a.status()).isMainline).toBe(false);
  });

  it('offers the view only when nothing waits to be imported', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();
    const edited = SONG.replace('[C]a', '[C]a2');
    await a.edit(edited);
    await a.save();

    // b opens with the stale .bandsheet text: the view replaces it.
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    expect(await b.viewFor(SONG)).toBe(edited);
    await b.accept(edited, SONG);
    expect(await b.viewFor(edited)).toBeNull();

    // a edits again; b typed meanwhile (its editor holds text not imported).
    const again = edited.replace('[F]b', '[F]b3');
    await a.edit(again);
    await a.save();
    await b.pull();
    expect(await b.viewFor(edited.replace('[C]a2', '[C]typing'))).toBeNull();
    // Once imported, the next view has both.
    const typed = edited.replace('[C]a2', '[C]typed');
    await b.edit(typed);
    const view = await b.viewFor(typed);
    expect(view).toContain('[C]typed');
    expect(view).toContain('[F]b3');
    // An edit imported before `accept` keeps its own base.
    const typed2 = typed.replace('[C]typed', '[C]typed2');
    await b.edit(typed2);
    await b.accept(view!, typed);
    const after = await b.viewFor(typed2);
    expect(after).toContain('[C]typed2');
    expect(after).toContain('[F]b3');
  });

  it('imports a draft as an edit from its base, keeping newer changes', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.edit(SONG.replace('[F]b', '[F]newer'));
    await a.save();
    expect(a.savedText).toBe(SONG.replace('[F]b', '[F]newer'));

    // a's next session: a draft written on the old text.
    const a2 = sync(drive, folderId, 'wa');
    const draft = SONG.replace('[C]a', '[C]draft');
    await a2.start({ text: draft, draft: true, base: SONG });
    const main = await a2.mainlineText();
    expect(main).toContain('[C]draft');
    expect(main).toContain('[F]newer');
  });

  it('lists the view conflicts with their section', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    await b.save();
    await a.pull(); // registers wb.main
    await a.save();
    await b.pull();
    expect((await b.status()).isMainline).toBe(true);

    await a.edit(SONG.replace('[C]a', '[C]from a'));
    await b.edit(SONG.replace('[C]a', '[C]from b'));
    await a.save();
    await b.save();
    await a.pull();
    const conflicts = await a.conflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ place: 'chart', label: 'A' });
    expect(conflicts[0].candidates).toHaveLength(2);
  });

  it('chooses a version: both devices settle on it', async () => {
    const { drive, folderId } = await setup();
    const a = sync(drive, folderId, 'wa');
    await a.start(copy(SONG));
    await a.save();
    const b = sync(drive, folderId, 'wb');
    await b.start(copy(SONG));
    await b.save();
    await a.pull();
    await a.save();
    await b.pull();

    const fromA = SONG.replace('[C]a', '[C]from a');
    await a.edit(fromA);
    await b.edit(SONG.replace('[C]a', '[C]from b'));
    await a.save();
    await b.save();
    await a.pull();
    const [c] = await a.conflicts();
    const mine = c.candidates.find((t) => t.includes('from a'))!;
    const shown = await a.viewText();

    const { view, result } = await a.choose(c.id, mine, shown);
    expect(result).toBe('chosen');
    expect(view).toBe(fromA);
    expect(await a.conflicts()).toEqual([]);
    expect(await a.viewFor(view)).toBeNull(); // the base of the next edit
    await a.save();
    await b.pull();
    expect(await b.conflicts()).toEqual([]);
    expect(await b.viewText()).toBe(fromA);
    // Settled meanwhile: nothing to choose any more.
    expect(await a.choose(c.id, mine, view)).toEqual({
      view: fromA,
      result: 'stale',
    });
  });

  it.each([
    [true, '\n'],
    [false, '\n'],
    // The clip is the song's last line, without a line break.
    [true, ''],
  ])(
    'keeps both versions of a MIDI clip (D11), auto-adopt %s, end %j',
    async (auto, end) => {
      const clip = (file: string) =>
        `{x_clip: midi-1 | m1 | ${file.repeat(64)}.mid | bar: 1.1 | in: 0 | len: 960}`;
      const song = `${SONG}{x_track: m1 | ピアノ | midi | sound: chords}\n${clip('0')}${end}`;
      const { drive, folderId } = await setup();
      const a = sync(drive, folderId, 'wa');
      await a.start(copy(song));
      await a.save();
      const b = sync(drive, folderId, 'wb');
      await b.start(copy(song));
      await b.save();
      await a.pull();
      await a.save();
      await b.pull();

      const text = (file: string) => song.replace(clip('0'), clip(file));
      await a.edit(text('a'));
      await b.edit(text('b'));
      await a.save();
      await b.save();
      await a.pull();
      await a.setAutoAdopt(auto);
      const [c] = await a.conflicts();
      const pick = (file: string) =>
        c.candidates.find((x) => x.includes(file.repeat(64)))!;
      const shown = await a.viewText();
      const { view, result } = await a.choose(c.id, pick('b'), shown, [
        pick('a'),
      ]);
      expect(result).toBe('chosen');
      const kept = `${clip('a').replace('midi-1', 'midi-2').slice(0, -1)} | mute: 1}`;
      expect(view).toBe(
        end
          ? `${text('b')}${kept}\n`
          : text('b').replace(clip('b'), `${kept}\n${clip('b')}`),
      );
      expect((await a.proposals()).results).toEqual([]);
      expect(await a.conflicts()).toEqual([]);
      // In the mainline with the choice, whatever the switch.
      expect(await a.mainlineText()).toBe(view);
      await a.save();
      await b.pull();
      expect(await b.conflicts()).toEqual([]);
      expect(await b.viewText()).toBe(view);
      // One of them changed meanwhile: nothing is written.
      expect(await a.choose(c.id, pick('b'), view, [pick('a')])).toEqual({
        view,
        result: 'stale',
      });
    },
  );
});
