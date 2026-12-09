// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { directCore } from '../../core/testing/directCore';
import { fakeDesktop, fakeFolder } from '../../core/testing/fakeDesktop';
import {
  DesktopSync,
  desktopCommands,
  tauriInvoke,
  type DesktopInvoke,
} from './desktopSync';
import type { SyncCore } from './syncTypes';

const SONG =
  '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n' +
  '{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n';
const copy = (text: string) => ({ text, draft: false, base: null });

let core: SyncCore;
beforeAll(async () => {
  core = await directCore();
});

describe('tauriInvoke / desktopCommands', () => {
  afterEach(() => {
    delete (globalThis as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
  });

  it('is null in a browser', () => {
    expect(tauriInvoke()).toBeNull();
  });

  it("calls Tauri's invoke with the command and its arguments", async () => {
    const seen: [string, unknown][] = [];
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (cmd: string, args?: unknown) => {
        seen.push([cmd, args]);
        return { wrote: true, size: 3 };
      },
    };
    const invoke = tauriInvoke() as DesktopInvoke;
    const c = desktopCommands(invoke);
    expect(await c.save('s1')).toEqual({ wrote: true, size: 3 });
    await c.importEdit('s1', 'a', 'b');
    await c.setRoot(null);
    await c.pickFolder();
    await c.setProfile('自宅', 'MrK');
    await c.setIncludeOwn(false);
    await c.devices();
    await c.registerOwn('db');
    await c.unregisterOwn('db');
    expect(seen).toEqual([
      ['sync_save', { song: 's1' }],
      ['sync_import_edit', { song: 's1', base: 'a', text: 'b' }],
      ['sync_set_root', { root: null }],
      ['sync_pick_folder', undefined],
      ['sync_set_profile', { name: '自宅', owner: 'MrK' }],
      ['sync_set_include_own', { on: false }],
      ['sync_devices', undefined],
      ['sync_register_own', { device: 'db' }],
      ['sync_unregister_own', { device: 'db' }],
    ]);
  });
});

describe('DesktopSync', () => {
  it('founds the song, saves it, and a second desktop opens it', async () => {
    const folder = fakeFolder();
    const a = new DesktopSync({
      commands: fakeDesktop(core, folder, 'da'),
      songId: 'song-1',
    });
    await a.start(copy(SONG));
    expect((await a.status()).isMainline).toBe(true);
    expect(a.savedText).toBeNull();
    expect(await a.save()).toBe(true);
    expect(await a.save()).toBe(false);
    expect(a.savedText).toBe(SONG);
    expect(a.stats.writes).toBe(1);
    expect(a.stats.lastFileSize).toBeGreaterThan(0);

    const b = new DesktopSync({
      commands: fakeDesktop(core, folder, 'db'),
      songId: 'song-1',
    });
    await b.start(copy(''));
    expect(await b.viewFor('')).toBe(SONG);
    // Not registered: the folder does not tell who owns a file.
    expect((await b.status()).isMainline).toBe(false);
  });

  it("brings the other desktop's edit into the editor on pull", async () => {
    const folder = fakeFolder();
    const a = new DesktopSync({
      commands: fakeDesktop(core, folder, 'da'),
      songId: 'song-1',
    });
    await a.start(copy(SONG));
    await a.save();
    const cb = fakeDesktop(core, folder, 'db');
    const b = new DesktopSync({ commands: cb, songId: 'song-1' });
    await b.start(copy(SONG));
    // a registers b as its own other device (C: a screen does this).
    await fakeRegister(a, 'db.main');
    await a.save();
    await b.pull();
    expect((await b.status()).isMainline).toBe(true);

    const edited = SONG.replace('[F]b', '[F]from b');
    await b.edit(edited);
    await b.save();
    await a.pull();
    expect(await a.viewFor(SONG)).toBe(edited);
    expect(await a.mainlineText()).toBe(edited);
  });

  it('keeps a draft typed before the song was opened as my edit', async () => {
    const folder = fakeFolder();
    const a = new DesktopSync({
      commands: fakeDesktop(core, folder, 'da'),
      songId: 'song-1',
    });
    await a.start(copy(SONG));
    await a.save();
    await a.dispose();

    const draft = SONG.replace('[C]a', '[C]draft');
    const again = new DesktopSync({
      commands: fakeDesktop(core, folder, 'da'),
      songId: 'song-1',
    });
    await again.start({ text: draft, draft: true, base: SONG });
    expect(await again.viewText()).toBe(draft);
    // Opened with its own file: it holds what was imported once saved.
    expect(await again.save()).toBe(true);
    expect(again.savedText).toBe(draft);
  });

  it('frees the project on the Rust side when disposed', async () => {
    const commands = fakeDesktop(core, fakeFolder(), 'da');
    const a = new DesktopSync({ commands, songId: 'song-1' });
    await a.start(copy(SONG));
    await a.dispose();
    expect(commands.calls.get('close')).toBe(1);
    await expect((async () => commands.viewText('song-1'))()).rejects.toThrow(
      /not open/,
    );
  });
});

describe('proposals (#173)', () => {
  async function pair() {
    const folder = fakeFolder();
    const a = new DesktopSync({
      commands: fakeDesktop(core, folder, 'da'),
      songId: 'song-1',
    });
    await a.start(copy(SONG));
    await a.save();
    const b = new DesktopSync({
      commands: fakeDesktop(core, folder, 'db'),
      songId: 'song-1',
    });
    await b.start(copy(SONG));
    return { a, b };
  }

  it('sends, declines with a message, then reverts on the member side', async () => {
    const { a, b } = await pair();
    const edited = SONG.replace('[F]b', '[F]by b');
    let mine = await b.proposals();
    expect(mine.isMainline).toBe(false);
    expect(mine.mine).toEqual([]);

    await b.edit(edited);
    mine = await b.proposals();
    expect(mine.mine).toHaveLength(1);
    expect(mine.mine[0]).toMatchObject({
      kind: 'changed',
      place: 'chart',
      label: 'B',
      state: 'unsent',
    });
    expect(mine.mine[0].proposed).toContain('[F]by b');
    expect(mine.mine[0].mainline).toContain('[F]b\n');

    // Nothing reaches the inbox until sent.
    await b.save();
    await a.pull();
    expect((await a.proposals()).inbox).toEqual([]);

    await b.send([mine.mine[0].id], 1000, edited);
    await b.save();
    await a.pull();
    const inbox = (await a.proposals()).inbox;
    expect(inbox).toHaveLength(1);
    expect(inbox[0].writer).toBe('db');

    const view = await a.decide(
      'db',
      [inbox[0].blocks[0].id],
      false,
      'また今度',
      2000,
      SONG,
    );
    expect(view).toBe(SONG);
    expect((await a.proposals()).inbox).toEqual([]);
    await a.save();

    await b.pull();
    mine = await b.proposals();
    expect(mine.mine[0].verdict).toMatchObject({
      decision: 'declined',
      message: 'また今度',
      by: 'p-1',
    });
    expect(mine.results).toHaveLength(1);
    // The member keeps the value until choosing 「本線に戻す」.
    expect(await b.viewText()).toBe(edited);
    expect(await b.revert([mine.mine[0].id], edited)).toBe(SONG);
    expect((await b.proposals()).mine).toEqual([]);
    // The result still says where the block is.
    expect((await b.proposals()).results[0]).toMatchObject({
      place: 'chart',
      label: 'B',
    });
  });

  it('adopts a sent block into the mainline and the editor', async () => {
    const { a, b } = await pair();
    const edited = SONG.replace('[C]a', '[C]by b');
    await b.edit(edited);
    const id = (await b.proposals()).mine[0].id;
    await b.send([id], 1, edited);
    await b.save();
    await a.pull();
    expect(await a.decide('db', [id], true, '', 2, SONG)).toBe(edited);
    expect(await a.mainlineText()).toBe(edited);
  });

  it('with 「自動で採用」 off a mainline device keeps its edits until put in', async () => {
    const { a } = await pair();
    await a.setAutoAdopt(false);
    const edited = SONG.replace('[C]a', '[C]later');
    await a.edit(edited);
    expect(await a.mainlineText()).toBe(SONG);
    const p = await a.proposals();
    expect(p.mine).toHaveLength(1);
    expect(p.inbox).toEqual([]); // my own layer is not my inbox
    await a.adoptMine([p.mine[0].id], 5, edited);
    expect(await a.mainlineText()).toBe(edited);
    expect((await a.proposals()).mine).toEqual([]);

    // Turned on again: what the layer has goes in at once.
    await a.setAutoAdopt(false);
    const more = edited.replace('[F]b', '[F]more');
    await a.edit(more);
    expect(await a.mainlineText()).toBe(edited);
    await a.setAutoAdopt(true);
    expect(await a.mainlineText()).toBe(more);
  });
});

/** Registers `writer` for the founder's person through the fake's commands. */
async function fakeRegister(s: DesktopSync, writer: string) {
  const o = (s as unknown as { o: { commands: { register: Function } } }).o;
  await o.commands.register('song-1', writer, 'p-1');
}
