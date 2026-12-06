/**
 * The sync layer as the web app sees it (issue #142): one song project of the
 * Rust core (`crates/core-wasm` `SyncProject`) behind a promise API, so the
 * Drive logic (`shadowSync.ts`) can be tested with a fake.
 */

export interface SyncPulled {
  /** Device files loaded (new or changed). */
  read: number;
  /** Device files that did not load (still arriving): tried again next pull. */
  unreadable: string[];
}

export interface SyncMainlineWriter {
  writer: string;
  person: string;
  founder: boolean;
}

export interface SyncStatus {
  device: string;
  isMainline: boolean;
  /** Pinned to a mainline version older than the latest (「新しいバージョンあり」). */
  hasNewerMainline: boolean;
  /** The pool has changes this device's file lacks. */
  needsSave: boolean;
  layers: string[];
  mainlineWriters: SyncMainlineWriter[];
}

/** A block of my view with more than one concurrent text (案A/案B). */
export interface SyncConflict {
  id: string;
  /** Where the block is: song info, a chart section, a part's section… */
  place: 'meta' | 'chart' | 'section' | 'part' | 'end' | 'trivia';
  part?: string;
  label?: string;
  /** Distinct texts; the first is the one the view shows. */
  candidates: string[];
}

export interface SyncProjectApi {
  /** `project.json` written by `createProject`, once. */
  takeCreatedProject(): Promise<Uint8Array | undefined>;
  /** Puts (or replaces) another device's file. */
  putFile(device: string, bytes: Uint8Array): Promise<void>;
  pull(): Promise<SyncPulled>;
  /** The editor's whole text into my personal layer. */
  importText(text: string): Promise<void>;
  /**
   * An editor edit from `base` (the text last imported) to `text`, keeping
   * what other devices changed meanwhile.
   */
  importEdit(base: string, text: string): Promise<void>;
  /** Adopts my own layer's changes (mainline devices only). */
  adoptOwn(): Promise<number>;
  register(writer: string, person: string): Promise<void>;
  /** Takes a writer off the mainline (mainline devices only). */
  unregister(writer: string): Promise<void>;
  /** This device's file to upload, or undefined when it lacks nothing. */
  save(): Promise<Uint8Array | undefined>;
  viewText(): Promise<string>;
  mainlineText(): Promise<string>;
  /** My view's 案A/案B blocks, in song order. */
  conflicts(): Promise<SyncConflict[]>;
  /** Settles block `id`'s 案A/案B to `text`, one of its candidates. */
  choose(id: string, text: string): Promise<void>;
  status(): Promise<SyncStatus>;
  dispose(): Promise<void>;
}

export interface SyncCore {
  createProject(
    device: string,
    person: string,
    projectId: string,
  ): Promise<SyncProjectApi>;
  openProject(
    device: string,
    projectJson: Uint8Array,
    ownFile?: Uint8Array,
  ): Promise<SyncProjectApi>;
}
