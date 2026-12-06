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

/** Registers `writer` for the founder's person through the fake's commands. */
async function fakeRegister(s: DesktopSync, writer: string) {
  const o = (s as unknown as { o: { commands: { register: Function } } }).o;
  await o.commands.register('song-1', writer, 'p-1');
}
