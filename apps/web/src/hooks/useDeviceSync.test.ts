import { act, renderHook, waitFor } from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { directCore } from '../core/testing/directCore';
import {
  fakeDesktop,
  fakeFolder,
  type FakeDesktop,
} from '../core/testing/fakeDesktop';
import { createFakeAuth } from '../lib/auth/fakeAuth';
import {
  createFakeDriveClient,
  type FakeDriveClient,
} from '../lib/drive/fakeDriveClient';
import {
  AUTO_ADOPT_KEY,
  DEVICE_SYNC_KEY,
  SYNC_DEVICE_KEY,
  createMemoryStorage,
  loadBase,
  loadIndex,
  loadSyncBase,
  type KeyValueStorage,
} from '../lib/storage';
import type { SyncCore, SyncProjectApi } from '../lib/sync/syncTypes';
import { useDeviceSync, type SyncOpen } from './useDeviceSync';
import { useDriveSession } from './useDriveSession';

const SONG = '{title: t}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n';

let core: SyncCore;
const loadCore = () => Promise.resolve(core);
/** Editor texts imported into the sync history (`importEdit` calls). */
let imports = 0;
const counting = (p: SyncProjectApi): SyncProjectApi => ({
  ...p,
  importEdit: (base, text) => {
    imports += 1;
    return p.importEdit(base, text);
  },
});
beforeAll(async () => {
  const direct = await directCore();
  core = {
    createProject: async (...a) => counting(await direct.createProject(...a)),
    openProject: async (...a) => counting(await direct.openProject(...a)),
  };
});
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});

const fresh = (text: string): SyncOpen => ({
  text,
  draft: false,
  driveText: null,
  fileId: null,
});

function device(
  drive: FakeDriveClient,
  init: Record<string, string>,
  open: SyncOpen | null,
  /**
   * 「自動で採用」 on: most of these tests follow the mainline's own changes
   * (off is the web app's default since #194, tested on its own).
   */
  autoAdopt = true,
) {
  const storage = createMemoryStorage(
    autoAdopt ? { [AUTO_ADOPT_KEY]: '1', ...init } : init,
  );
  const incoming: string[] = [];
  const auth = createFakeAuth('signedIn');
  const hook = renderHook(
    ({ open }: { open: SyncOpen | null }) => {
      const session = useDriveSession({
        auth,
        storage,
        client: drive,
        detectDevice: () => 'Windows PC',
      });
      return useDeviceSync(session, 'song-1', open, {
        loadCore,
        onIncoming: (t) => incoming.push(t),
      });
    },
    { initialProps: { open } },
  );
  return { storage, incoming, hook };
}

const deviceFiles = (drive: FakeDriveClient) =>
  drive.files().filter((f) => f.meta.appProperties?.kind === 'device');
const songFiles = (drive: FakeDriveClient) =>
  drive
    .files()
    .filter((f) => f.meta.appProperties?.songId && !f.meta.appProperties?.kind);
const textOf = (drive: FakeDriveClient, id: string) =>
  drive.files().find((f) => f.meta.id === id)?.text;

describe('useDeviceSync', () => {
  it('does nothing when switched off', async () => {
    const drive = createFakeDriveClient();
    const { hook } = device(drive, { [DEVICE_SYNC_KEY]: '0' }, fresh(SONG));
    expect(hook.result.current.active).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    hook.unmount();
    expect(drive.calls).toEqual([]);
  });

  it('starts a new song on its first edit, saves it and exports the .bandsheet', async () => {
    const drive = createFakeDriveClient();
    const { hook, storage } = device(drive, {}, fresh(SONG));
    expect(hook.result.current.active).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(drive.calls).toEqual([]); // untouched: no files

    const edited = SONG.replace('[C]a', '[C]a2');
    act(() => hook.result.current.noteEdit(edited));
    await waitFor(() =>
      expect(hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => hook.result.current.flush());
    await waitFor(() => expect(songFiles(drive)).toHaveLength(1));
    await waitFor(() =>
      expect(hook.result.current.saveState.kind).toBe('saved'),
    );
    expect(deviceFiles(drive)).toHaveLength(1);
    expect(textOf(drive, songFiles(drive)[0].meta.id)).toBe(edited);
    expect(loadBase(storage, 'song-1')?.text).toBe(edited);
    expect(loadSyncBase(storage, 'song-1')).toBe(edited);
    expect(storage.getItem(SYNC_DEVICE_KEY)).toMatch(/^w[a-z0-9]{12}$/);
  });

  it('keeps edits in my layer by default (#194): a new song goes in while it is made, later edits wait to be put in', async () => {
    const drive = createFakeDriveClient();
    const a = device(drive, {}, fresh(SONG), false);
    expect(a.hook.result.current.autoAdopt).toBe(false);
    act(() => a.hook.result.current.noteEdit(SONG));
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(songFiles(drive)).toHaveLength(1));
    const fileId = songFiles(drive)[0].meta.id;
    // Made here: what I type while making it goes in.
    const made = SONG.replace('[C]a', '[C]made');
    act(() => a.hook.result.current.noteEdit(made));
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(textOf(drive, fileId)).toBe(made));
    a.hook.unmount();

    // Opened again on this device: my edits stay in my layer.
    const b = device(
      drive,
      Object.fromEntries(a.storage.data),
      {
        text: made,
        draft: false,
        driveText: made,
        fileId,
      },
      false,
    );
    await waitFor(() =>
      expect(b.hook.result.current.saveState.kind).toBe('saved'),
    );
    const edited = SONG.replace('[C]a', '[C]mine');
    act(() => b.hook.result.current.noteEdit(edited));
    act(() => b.hook.result.current.flush());
    await waitFor(() =>
      expect(b.hook.result.current.proposals?.mine).toHaveLength(1),
    );
    expect(b.hook.result.current.proposals?.isMainline).toBe(true);
    expect(textOf(drive, fileId)).toBe(made); // the export is the mainline
    expect(loadSyncBase(b.storage, 'song-1')).toBe(edited); // in my layer

    // Turned on: what my layer has goes in.
    act(() => b.hook.result.current.setAutoAdopt(true));
    await waitFor(() => expect(textOf(drive, fileId)).toBe(edited));
    expect(b.storage.getItem(AUTO_ADOPT_KEY)).toBe('1');
    await waitFor(() =>
      expect(b.hook.result.current.proposals?.mine).toHaveLength(0),
    );
    b.hook.unmount();
  });

  it('imports the typing of one save as one change, not per keystroke', async () => {
    const drive = createFakeDriveClient();
    const { hook } = device(drive, {}, fresh(SONG));
    act(() => hook.result.current.noteEdit(SONG.replace('[C]a', '[C]a!')));
    await waitFor(() =>
      expect(hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => hook.result.current.flush());
    await waitFor(() => expect(deviceFiles(drive)).toHaveLength(1));
    await waitFor(() =>
      expect(hook.result.current.saveState.kind).toBe('saved'),
    );

    imports = 0;
    let text = SONG;
    for (let i = 0; i < 20; i++) {
      text = text.replace('[C]a', '[C]ab');
      const typed = text;
      act(() => hook.result.current.noteEdit(typed));
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(imports).toBe(0); // nothing imported while typing
    act(() => hook.result.current.flush());
    await waitFor(() =>
      expect(textOf(drive, songFiles(drive)[0].meta.id)).toBe(text),
    );
    expect(imports).toBe(1);
    hook.unmount();
  });

  it('leaving the song saves and exports the last edit', async () => {
    const drive = createFakeDriveClient();
    const { hook } = device(drive, {}, fresh(SONG));
    act(() => hook.result.current.noteEdit(SONG.replace('[C]a', '[C]a2')));
    // Started (the first save waits for the cadence).
    await waitFor(() =>
      expect(hook.result.current.saveState.kind).toBe('saved'),
    );
    const last = SONG.replace('[C]a', '[C]last');
    act(() => hook.result.current.noteEdit(last));
    hook.unmount();
    await waitFor(() =>
      expect(songFiles(drive).map((f) => f.text)).toEqual([last]),
    );
  });

  it('imports a .bandsheet written outside device sync (no syncHash), not one it exported', async () => {
    const drive = createFakeDriveClient();
    // An older project (e.g. #142's shadow sync) holds SONG.
    const a = device(drive, {}, fresh(SONG));
    act(() => a.hook.result.current.noteEdit(SONG));
    await waitFor(() =>
      expect(a.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(songFiles(drive)).toHaveLength(1));
    a.hook.unmount();
    const fileId = songFiles(drive)[0].meta.id;
    const exported = songFiles(drive)[0].meta.appProperties?.syncHash;
    expect(exported).toMatch(/^[0-9a-f]{8}$/);

    // Then saved the M7 way: newer text, the hash no longer matches.
    const newer = SONG.replace('[C]a', '[C]saved by M7');
    drive.externalUpdate(fileId, newer);
    const b = device(
      drive,
      {},
      {
        text: newer,
        draft: false,
        driveText: newer,
        fileId,
        driveHash: exported,
      },
    );
    await waitFor(() =>
      expect(b.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => b.hook.result.current.flush());
    // b is not registered yet, so its import stays in its layer; the
    // editor keeps the newer text instead of being given the old view.
    await new Promise((r) => setTimeout(r, 100));
    expect(b.incoming).toEqual([]);
    b.hook.unmount();
  });

  it("gives the editor another device's change", async () => {
    const drive = createFakeDriveClient();
    const a = device(drive, {}, fresh(SONG));
    const toA = SONG.replace('[C]a', '[C]from a');
    act(() => a.hook.result.current.noteEdit(toA));
    await waitFor(() =>
      expect(a.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(songFiles(drive)).toHaveLength(1));
    const fileId = songFiles(drive)[0].meta.id;

    // b opens the exported .bandsheet; a registers b, b sees a's text.
    const b = device(
      drive,
      {},
      {
        text: toA,
        draft: false,
        driveText: toA,
        fileId,
      },
    );
    await waitFor(() =>
      expect(b.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => b.hook.result.current.flush());
    await waitFor(() => expect(deviceFiles(drive)).toHaveLength(2));
    act(() => window.dispatchEvent(new Event('focus'))); // both pull
    await waitFor(() =>
      expect(a.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => a.hook.result.current.flush());
    await new Promise((r) => setTimeout(r, 50));

    // a changes the song again: b's editor gets it without typing.
    const again = toA.replace('[C]from a', '[C]again');
    act(() => a.hook.result.current.noteEdit(again));
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(textOf(drive, fileId)).toBe(again));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(b.incoming).toContain(again));
    b.hook.unmount();
    a.hook.unmount();
  });

  it('chooses a version: the editor shows it at once and the conflict goes', async () => {
    const drive = createFakeDriveClient();
    const a = device(drive, {}, fresh(SONG));
    act(() => a.hook.result.current.noteEdit(SONG));
    await waitFor(() =>
      expect(a.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => a.hook.result.current.flush());
    await waitFor(() => expect(songFiles(drive)).toHaveLength(1));
    const fileId = songFiles(drive)[0].meta.id;
    const b = device(
      drive,
      {},
      { text: SONG, draft: false, driveText: SONG, fileId },
    );
    await waitFor(() =>
      expect(b.hook.result.current.saveState.kind).toBe('saved'),
    );
    act(() => b.hook.result.current.flush());
    await waitFor(() => expect(deviceFiles(drive)).toHaveLength(2));
    act(() => window.dispatchEvent(new Event('focus'))); // a registers b
    await new Promise((r) => setTimeout(r, 50));
    act(() => a.hook.result.current.flush());
    await new Promise((r) => setTimeout(r, 50));
    act(() => window.dispatchEvent(new Event('focus'))); // b reads that

    // Both mainline devices change one section at once.
    const fromA = SONG.replace('[C]a', '[C]from a');
    const fromB = SONG.replace('[C]a', '[C]from b');
    act(() => a.hook.result.current.noteEdit(fromA));
    act(() => b.hook.result.current.noteEdit(fromB));
    act(() => a.hook.result.current.flush());
    act(() => b.hook.result.current.flush());
    await new Promise((r) => setTimeout(r, 100));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() =>
      expect(a.hook.result.current.conflicts).toHaveLength(1),
    );

    const [c] = a.hook.result.current.conflicts;
    const theirs = c.candidates.find((t) => t.includes('from b'))!;
    let result = '';
    await act(async () => {
      result = await a.hook.result.current.choose(c.id, theirs);
    });
    expect(result).toBe('chosen');
    expect(a.incoming.at(-1)).toBe(fromB);
    expect(a.hook.result.current.conflicts).toEqual([]);
    b.hook.unmount();
    a.hook.unmount();
  });
});

describe('useDeviceSync in the desktop app (#156)', () => {
  function desktopDevice(
    commands: FakeDesktop,
    open: SyncOpen | null,
    songId = 'song-1',
  ) {
    const storage: KeyValueStorage = createMemoryStorage();
    const incoming: string[] = [];
    // The desktop app has no Drive client id: not signed in.
    const auth = createFakeAuth('unconfigured');
    const drive = createFakeDriveClient();
    const hook = renderHook(
      ({ open }: { open: SyncOpen | null }) => {
        const session = useDriveSession({
          auth,
          storage,
          client: drive,
          detectDevice: () => 'Windows PC',
        });
        return useDeviceSync(session, songId, open, {
          loadCore,
          desktop: commands,
          onIncoming: (t) => incoming.push(t),
        });
      },
      { initialProps: { open } },
    );
    return { storage, incoming, hook, drive };
  }

  it('saves into the sync folder without Drive and lists the saved text', async () => {
    const folder = fakeFolder();
    const a = desktopDevice(fakeDesktop(core, folder, 'da'), fresh(SONG));
    expect(a.hook.result.current.active).toBe(true);
    // The desktop writes the mainline: 「自動で採用」 is on by default (#194).
    expect(a.hook.result.current.autoAdopt).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(folder.songs.size).toBe(0); // untouched: no files

    const edited = SONG.replace('[C]a', '[C]a2');
    act(() => a.hook.result.current.noteEdit(edited));
    act(() => a.hook.result.current.flush());
    await waitFor(() =>
      expect(folder.songs.get('song-1')?.devices.has('da')).toBe(true),
    );
    await waitFor(() =>
      expect(a.hook.result.current.saveState.kind).toBe('saved'),
    );
    expect(a.drive.calls).toEqual([]);
    expect(loadBase(a.storage, 'song-1')?.text).toBe(edited);
    expect(loadIndex(a.storage).songs[0]).toMatchObject({
      songId: 'song-1',
      inFolder: true,
    });
    a.hook.unmount();
  });

  it('opens a song already in the folder and takes the other desktop edits', async () => {
    const folder = fakeFolder();
    const ca = fakeDesktop(core, folder, 'da');
    const a = desktopDevice(ca, fresh(SONG));
    act(() => a.hook.result.current.noteEdit(SONG));
    act(() => a.hook.result.current.flush());
    await waitFor(() =>
      expect(folder.songs.get('song-1')?.devices.has('da')).toBe(true),
    );

    // The second desktop opens the listed song (its base text, no draft).
    const b = desktopDevice(fakeDesktop(core, folder, 'db'), {
      text: SONG,
      draft: false,
      driveText: SONG,
      fileId: null,
    });
    await waitFor(() =>
      expect(b.hook.result.current.saveState.kind).toBe('saved'),
    );

    const fromA = SONG.replace('[C]a', '[C]from a');
    act(() => a.hook.result.current.noteEdit(fromA));
    act(() => a.hook.result.current.flush());
    await waitFor(() =>
      expect(loadBase(a.storage, 'song-1')?.text).toBe(fromA),
    );
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(b.incoming).toEqual([fromA]));
    a.hook.unmount();
    b.hook.unmount();
  });
});
