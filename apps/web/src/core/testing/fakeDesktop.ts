/**
 * Unit tests only: the desktop app's `sync_*` commands (apps/desktop
 * src/sync.rs) played by the REAL core (`directCore`) over a sync root in
 * memory. Several fakes on one `FakeFolder` are several desktops syncing
 * one cloud folder.
 */
import type {
  DesktopCommands,
  DesktopSettings,
} from '../../lib/sync/desktopSync';
import type { SyncCore, SyncProjectApi } from '../../lib/sync/syncTypes';

export interface FakeFolder {
  /** song → project.json and device files. */
  songs: Map<string, { project: Uint8Array; devices: Map<string, Uint8Array> }>;
}

export function fakeFolder(): FakeFolder {
  return { songs: new Map() };
}

export interface FakeDesktop extends DesktopCommands {
  /** Calls per command name (without `sync_`). */
  calls: Map<string, number>;
}

export function fakeDesktop(
  core: SyncCore,
  folder: FakeFolder,
  device: string,
  person = 'p-1',
): FakeDesktop {
  let settings: DesktopSettings = { root: 'C:/sync', device, person };
  const open = new Map<string, SyncProjectApi>();
  const calls = new Map<string, number>();
  const count = (name: string) => calls.set(name, (calls.get(name) ?? 0) + 1);

  const putOthers = async (song: string, p: SyncProjectApi) => {
    for (const [d, bytes] of folder.songs.get(song)?.devices ?? [])
      if (d !== device) await p.putFile(d, bytes);
  };
  const openFresh = async (song: string) => {
    const files = folder.songs.get(song)!;
    const p = await core.openProject(
      device,
      files.project,
      files.devices.get(device),
    );
    await putOthers(song, p);
    await p.pull();
    return p;
  };
  const need = (song: string) => {
    const p = open.get(song);
    if (!p) throw new Error(`song "${song}" is not open`);
    return p;
  };

  return {
    calls,
    settings: async () => (count('settings'), settings),
    setRoot: async (root) => {
      count('set_root');
      settings = { ...settings, root };
      open.clear();
      return settings;
    },
    songs: async () => (count('songs'), [...folder.songs.keys()].sort()),
    list: async () => {
      count('list');
      const out = [];
      for (const song of [...folder.songs.keys()].sort()) {
        const p = open.get(song);
        if (p) out.push({ song, text: await p.viewText() });
        else {
          const fresh = await openFresh(song);
          out.push({ song, text: await fresh.viewText() });
          await fresh.dispose();
        }
      }
      return out;
    },
    open: async (song) => {
      count('open');
      const already = open.get(song);
      if (already) {
        await putOthers(song, already);
        await already.pull();
        return {
          founded: false,
          ownFile: folder.songs.get(song)!.devices.has(device),
        };
      }
      if (!folder.songs.has(song)) {
        const p = await core.createProject(device, person, song);
        const project = (await p.takeCreatedProject())!;
        folder.songs.set(song, { project, devices: new Map() });
        open.set(song, p);
        return { founded: true, ownFile: false };
      }
      open.set(song, await openFresh(song));
      return {
        founded: false,
        ownFile: folder.songs.get(song)!.devices.has(device),
      };
    },
    close: async (song) => {
      count('close');
      await open.get(song)?.dispose();
      open.delete(song);
    },
    pull: async (song) => {
      count('pull');
      const p = need(song);
      await putOthers(song, p);
      return p.pull();
    },
    importText: (song, text) => (
      count('import_text'),
      need(song).importText(text)
    ),
    importEdit: (song, base, text) => (
      count('import_edit'),
      need(song).importEdit(base, text)
    ),
    adoptOwn: (song) => (count('adopt_own'), need(song).adoptOwn()),
    choose: (song, id, text) => (count('choose'), need(song).choose(id, text)),
    register: (song, writer, p) => (
      count('register'),
      need(song).register(writer, p)
    ),
    save: async (song) => {
      count('save');
      const bytes = await need(song).save();
      const devices = folder.songs.get(song)!.devices;
      if (bytes) devices.set(device, bytes);
      return {
        wrote: bytes !== undefined,
        size: devices.get(device)?.byteLength ?? null,
      };
    },
    viewText: (song) => (count('view_text'), need(song).viewText()),
    mainlineText: (song) => (count('mainline_text'), need(song).mainlineText()),
    conflicts: (song) => (count('conflicts'), need(song).conflicts()),
    status: (song) => (count('status'), need(song).status()),
  };
}
