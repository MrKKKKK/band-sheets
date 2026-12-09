/**
 * Desktop sync (issue #156): in the desktop app (Tauri), the song projects
 * live in a sync root, a folder that Google Drive for desktop (or Dropbox,
 * OneDrive) syncs, and the core runs natively on the app's Rust side
 * (apps/desktop/src/sync.rs). The page calls its `sync_*` commands through
 * Tauri IPC; they send the same JSON as the web Worker (crates/core
 * `report`).
 *
 * Layout: `<root>/<songId>/project.json`, `<root>/<songId>/devices/<device>.bin`,
 * and each device's card `<root>/.ice/devices/<device>.json`. No
 * `.bandsheet` export. The folder does not tell who owns a file (decided
 * 2026-12-05): one's other devices are registered by hand after comparing
 * their code (`registerOwn`, decided 2026-12-06).
 */

import { isSetId } from '../setlist';
import { EditorSync, type EditorProject, type Written } from './editorSync';
import type {
  SyncConflict,
  SyncDocKind,
  SyncInboxEntry,
  SyncMainlineWriter,
  SyncMyProposal,
  SyncPulled,
  SyncStatus,
  SyncResult,
} from './syncTypes';

/** Tauri's `invoke`. */
export type DesktopInvoke = (
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

interface TauriInternals {
  invoke: DesktopInvoke;
}

/** The desktop app's `invoke`, or null in a browser. */
export function tauriInvoke(): DesktopInvoke | null {
  const internals = (
    globalThis as { __TAURI_INTERNALS__?: Partial<TauriInternals> }
  ).__TAURI_INTERNALS__;
  const invoke = internals?.invoke;
  return typeof invoke === 'function' ? invoke.bind(internals) : null;
}

export interface DesktopSettings {
  /** The sync root; null until one is chosen. */
  root: string | null;
  device: string;
  person: string;
  /** This device's name for people (「自宅のデスクトップ」). */
  name: string;
  /** The owner's name, shown with the mainline writers. */
  owner: string;
  /** The owner's other devices, registered (device ids). */
  own: string[];
  /** 「新しく作る曲にも、自分の端末をすべて本線の書き手として入れる」 */
  includeOwnInNew: boolean;
}

/** One song's standing in the list (crates/core `report::SongSummary`). */
export interface DesktopSongSummary {
  /** 「本線を書ける」, else 「提案だけ送れる」. */
  isMainline: boolean;
  /** Blocks with 案A/案B in my view. */
  conflicts: number;
  /** Layers with blocks waiting in the inbox (mainline devices only, #171). */
  proposals: number;
  hasNewerMainline: boolean;
  mainlineWriters: SyncMainlineWriter[];
  /** A rough sketch (#175): shown apart from the songs. */
  sketch: boolean;
}

export interface DesktopSong {
  song: string;
  /** My view of it; null when its files cannot be read now. */
  text: string | null;
  /** With `text`. */
  summary?: DesktopSongSummary | null;
}

/** A device as the settings screen shows it. */
export interface DesktopDevice {
  device: string;
  /** `D-XXXX-XX`, for people to compare by eye. */
  code: string;
  /** From its card in the sync folder (null: no card read). */
  name: string | null;
  owner: string | null;
}

export interface DesktopDevices {
  me: DesktopDevice;
  /** The owner's other devices, registered. */
  own: DesktopDevice[];
  /** Devices with a card that are neither (a new device, or a member's). */
  unregistered: DesktopDevice[];
}

export interface DesktopOpened {
  founded: boolean;
  ownFile: boolean;
}

export interface DesktopSaved {
  wrote: boolean;
  size: number | null;
}

/** The `sync_*` commands, typed. */
export interface DesktopCommands {
  settings(): Promise<DesktopSettings>;
  setRoot(root: string | null): Promise<DesktopSettings>;
  /** Song ids in the root (cheap: no file is read). */
  songs(): Promise<string[]>;
  /** Every song in the root with my view of it. */
  list(): Promise<DesktopSong[]>;
  /** Opens (or founds) a song, or (`'parent'`) a setlist (#188). */
  open(song: string, kind?: SyncDocKind): Promise<DesktopOpened>;
  close(song: string): Promise<void>;
  pull(song: string): Promise<SyncPulled>;
  importText(song: string, text: string): Promise<void>;
  importEdit(song: string, base: string, text: string): Promise<void>;
  adoptOwn(song: string): Promise<number>;
  choose(song: string, id: string, text: string): Promise<void>;
  register(song: string, writer: string, person: string): Promise<void>;
  save(song: string): Promise<DesktopSaved>;
  viewText(song: string): Promise<string>;
  mainlineText(song: string): Promise<string>;
  conflicts(song: string): Promise<SyncConflict[]>;
  status(song: string): Promise<SyncStatus>;
  markSketch(song: string, at: number): Promise<void>;
  promoteSketch(song: string): Promise<boolean>;
  send(song: string, ids: string[], at: number): Promise<number>;
  unsend(song: string, ids: string[]): Promise<void>;
  revert(song: string, ids: string[]): Promise<number>;
  inbox(song: string): Promise<SyncInboxEntry[]>;
  decide(
    song: string,
    writer: string,
    ids: string[],
    adopt: boolean,
    message: string,
    at: number,
  ): Promise<number>;
  myProposals(song: string): Promise<SyncMyProposal[]>;
  myResults(song: string): Promise<SyncResult[]>;
  /** The OS folder picker; null when cancelled. Changes nothing. */
  pickFolder(): Promise<string | null>;
  /** This device's name and its owner's (rewrites its card). */
  setProfile(name: string, owner: string): Promise<DesktopSettings>;
  setIncludeOwn(on: boolean): Promise<DesktopSettings>;
  devices(): Promise<DesktopDevices>;
  /** Registers `device` as mine on every song I write the mainline of. */
  registerOwn(device: string): Promise<{ songs: number }>;
  /** 「本線から外す」 on every such song. */
  unregisterOwn(device: string): Promise<{ songs: number }>;
}

export function desktopCommands(invoke: DesktopInvoke): DesktopCommands {
  const call = <T>(cmd: string, args?: Record<string, unknown>) =>
    invoke(`sync_${cmd}`, args) as Promise<T>;
  return {
    settings: () => call('settings'),
    setRoot: (root) => call('set_root', { root }),
    songs: () => call('songs'),
    list: () => call('list'),
    open: (song, kind) => call('open', { song, kind: kind ?? null }),
    close: (song) => call('close', { song }),
    pull: (song) => call('pull', { song }),
    importText: (song, text) => call('import_text', { song, text }),
    importEdit: (song, base, text) => call('import_edit', { song, base, text }),
    adoptOwn: (song) => call('adopt_own', { song }),
    choose: (song, id, text) => call('choose', { song, id, text }),
    register: (song, writer, person) =>
      call('register', { song, writer, person }),
    save: (song) => call('save', { song }),
    viewText: (song) => call('view_text', { song }),
    mainlineText: (song) => call('mainline_text', { song }),
    conflicts: (song) => call('conflicts', { song }),
    status: (song) => call('status', { song }),
    markSketch: (song, at) => call('mark_sketch', { song, at }),
    promoteSketch: (song) => call('promote_sketch', { song }),
    send: (song, ids, at) => call('send', { song, ids, at }),
    unsend: (song, ids) => call('unsend', { song, ids }),
    revert: (song, ids) => call('revert', { song, ids }),
    inbox: (song) => call('inbox', { song }),
    decide: (song, writer, ids, adopt, message, at) =>
      call('decide', { song, writer, ids, adopt, message, at }),
    myProposals: (song) => call('my_proposals', { song }),
    myResults: (song) => call('my_results', { song }),
    pickFolder: () => call('pick_folder'),
    setProfile: (name, owner) => call('set_profile', { name, owner }),
    setIncludeOwn: (on) => call('set_include_own', { on }),
    devices: () => call('devices'),
    registerOwn: (device) => call('register_own', { device }),
    unregisterOwn: (device) => call('unregister_own', { device }),
  };
}

export interface DesktopSyncOptions {
  commands: DesktopCommands;
  songId: string;
}

/** One song's sync in the desktop app: the files are the Rust side's. */
export class DesktopSync extends EditorSync {
  private readonly o: DesktopSyncOptions;
  private hasOwnFile = false;

  constructor(o: DesktopSyncOptions) {
    super();
    this.o = o;
  }

  protected async openProject(): Promise<{
    project: EditorProject;
    founded: boolean;
  }> {
    const { commands: c, songId: s } = this.o;
    // A setlist is a parent project, kept in the folder's .ice/parents/.
    const opened = await c.open(s, isSetId(s) ? 'parent' : undefined);
    this.hasOwnFile = opened.ownFile;
    const project: EditorProject = {
      importText: (text) => c.importText(s, text),
      importEdit: (base, text) => c.importEdit(s, base, text),
      adoptOwn: () => c.adoptOwn(s),
      viewText: () => c.viewText(s),
      mainlineText: () => c.mainlineText(s),
      conflicts: () => c.conflicts(s),
      choose: (id, text) => c.choose(s, id, text),
      status: () => c.status(s),
      markSketch: (at) => c.markSketch(s, at),
      promoteSketch: () => c.promoteSketch(s),
      sendBlocks: (ids, at) => c.send(s, ids, at),
      unsendBlocks: (ids) => c.unsend(s, ids),
      revert: (ids) => c.revert(s, ids),
      inbox: () => c.inbox(s),
      decide: (writer, ids, adopt, message, at) =>
        c.decide(s, writer, ids, adopt, message, at),
      myProposals: () => c.myProposals(s),
      myResults: () => c.myResults(s),
      dispose: () => c.close(s),
    };
    return { project, founded: opened.founded };
  }

  protected async readOthers(): Promise<void> {
    const pulled = await this.o.commands.pull(this.o.songId);
    this.stats.unreadable = pulled.unreadable;
  }

  protected async writeOwn(): Promise<Written> {
    const { wrote, size } = await this.o.commands.save(this.o.songId);
    if (wrote) {
      this.hasOwnFile = true;
      this.stats.writes += 1;
      this.stats.bytesWritten += size ?? 0;
      this.stats.lastFileSize = size ?? 0;
    }
    return { wrote, holds: this.hasOwnFile };
  }
}
