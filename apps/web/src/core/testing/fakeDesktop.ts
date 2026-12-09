/**
 * Unit tests only: the desktop app's `sync_*` commands (apps/desktop
 * src/sync.rs) played by the REAL core (`directCore`) over a sync root in
 * memory. Several fakes on one `FakeFolder` are several desktops syncing
 * one cloud folder.
 */
import type {
  DesktopCommands,
  DesktopDevice,
  DesktopSettings,
  DesktopSongSummary,
} from '../../lib/sync/desktopSync';
import type { SyncCore, SyncProjectApi } from '../../lib/sync/syncTypes';

export interface FakeCard {
  device: string;
  name: string;
  owner: string;
  person: string;
}

export interface FakeFolder {
  /** song → project.json and device files. */
  songs: Map<string, { project: Uint8Array; devices: Map<string, Uint8Array> }>;
  /** `.ice/devices/<device>.json` (device → card). */
  cards: Map<string, FakeCard>;
}

export function fakeFolder(): FakeFolder {
  return { songs: new Map(), cards: new Map() };
}

/** The core's `device_code` is Rust's; the fake only needs a stable look-alike. */
export function fakeCode(device: string): string {
  const up = device
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, 'X')
    .padEnd(6, 'X');
  return `D-${up.slice(-6, -2)}-${up.slice(-2)}`;
}

export interface FakeDesktop extends DesktopCommands {
  /** Calls per command name (without `sync_`). */
  calls: Map<string, number>;
  /** What the next `pickFolder` answers (default null = cancelled). */
  nextPick: string | null;
}

export function fakeDesktop(
  core: SyncCore,
  folder: FakeFolder,
  device: string,
  person = 'p-1',
): FakeDesktop {
  let settings: DesktopSettings = {
    root: 'C:/sync',
    device,
    person,
    name: `PC ${device}`,
    owner: '',
    own: [],
    includeOwnInNew: true,
  };
  const announce = () => {
    if (settings.root)
      folder.cards.set(device, {
        device,
        name: settings.name,
        owner: settings.owner,
        person: settings.person,
      });
  };
  announce();
  const info = (d: string): DesktopDevice => {
    const card = folder.cards.get(d);
    return {
      device: d,
      code: fakeCode(d),
      name: card?.name ?? null,
      owner: card?.owner ?? null,
    };
  };
  const summaryOf = async (p: SyncProjectApi): Promise<DesktopSongSummary> => {
    const st = await p.status();
    return {
      isMainline: st.isMainline,
      conflicts: (await p.conflicts()).length,
      proposals: st.isMainline ? (await p.inbox()).length : 0,
      hasNewerMainline: st.hasNewerMainline,
      mainlineWriters: st.mainlineWriters,
      sketch: st.isSketch,
    };
  };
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

  const fake: FakeDesktop = {
    calls,
    nextPick: null,
    settings: async () => (count('settings'), settings),
    setRoot: async (root) => {
      count('set_root');
      settings = { ...settings, root };
      open.clear();
      announce();
      return settings;
    },
    songs: async () => (count('songs'), [...folder.songs.keys()].sort()),
    list: async () => {
      count('list');
      const out = [];
      for (const song of [...folder.songs.keys()].sort()) {
        const p = open.get(song);
        if (p)
          out.push({
            song,
            text: await p.viewText(),
            summary: await summaryOf(p),
          });
        else {
          const fresh = await openFresh(song);
          out.push({
            song,
            text: await fresh.viewText(),
            summary: await summaryOf(fresh),
          });
          await fresh.dispose();
        }
      }
      return out;
    },
    open: async (song, kind) => {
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
        const p = await core.createProject(device, settings.person, song, kind);
        const project = (await p.takeCreatedProject())!;
        if (settings.includeOwnInNew)
          for (const d of settings.own)
            await p.register(`${d}.main`, settings.person);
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
    markSketch: (song, at) => (count('mark_sketch'), need(song).markSketch(at)),
    promoteSketch: (song) => (
      count('promote_sketch'),
      need(song).promoteSketch()
    ),
    send: (song, ids, at) => (count('send'), need(song).sendBlocks(ids, at)),
    unsend: (song, ids) => (count('unsend'), need(song).unsendBlocks(ids)),
    revert: (song, ids) => (count('revert'), need(song).revert(ids)),
    inbox: (song) => (count('inbox'), need(song).inbox()),
    decide: (song, writer, ids, adopt, message, at) => (
      count('decide'),
      need(song).decide(writer, ids, adopt, message, at)
    ),
    myProposals: (song) => (count('my_proposals'), need(song).myProposals()),
    myResults: (song) => (count('my_results'), need(song).myResults()),
    pickFolder: async () => (count('pick_folder'), fake.nextPick),
    setProfile: async (name, owner) => {
      count('set_profile');
      if (!name.trim()) throw new Error('names are 1–100 characters');
      settings = { ...settings, name: name.trim(), owner: owner.trim() };
      announce();
      return settings;
    },
    setIncludeOwn: async (on) => {
      count('set_include_own');
      settings = { ...settings, includeOwnInNew: on };
      return settings;
    },
    devices: async () => {
      count('devices');
      const known = new Set([device, ...settings.own]);
      return {
        me: { ...info(device), name: settings.name, owner: settings.owner },
        own: settings.own.map(info),
        unregistered: [...folder.cards.keys()]
          .filter((d) => !known.has(d))
          .sort()
          .map(info),
      };
    },
    registerOwn: async (other) => {
      count('register_own');
      if (other === device) throw new Error('this device');
      let songs = 0;
      for (const song of [...folder.songs.keys()].sort()) {
        const already = open.get(song);
        const p = already ?? (await openFresh(song));
        const st = await p.status();
        const writer = `${other}.main`;
        if (
          st.isMainline &&
          !st.mainlineWriters.some((w) => w.writer === writer)
        ) {
          await p.register(writer, settings.person);
          const bytes = await p.save();
          if (bytes) folder.songs.get(song)!.devices.set(device, bytes);
          songs += 1;
        }
        if (!already) await p.dispose();
      }
      if (!settings.own.includes(other))
        settings = { ...settings, own: [...settings.own, other] };
      return { songs };
    },
    // The web core has no `unregister`: the fake only forgets the device.
    unregisterOwn: async (other) => {
      count('unregister_own');
      settings = { ...settings, own: settings.own.filter((d) => d !== other) };
      return { songs: 0 };
    },
  };
  return fake;
}
