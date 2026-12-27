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
  /** A rough sketch (#175): not on the song list until 「曲にする」. */
  isSketch: boolean;
}

/** A block of my view with more than one concurrent text (案A/案B). */
export interface SyncConflict {
  id: string;
  /**
   * Where the block is: song info, a chart section, a part's section…; in a
   * setlist (#178) `meta` (label = the directive's name), `song` (label =
   * the song id) or `line`; a timeline's `track` / `clip` (label = its id,
   * D6-1 #242), `mix` (label = the channel, D7-1) or `insert` (label = its
   * id, D7-3). An order item (#269) is `order` (label = the group: `form`,
   * `parts`, `part`, `tracks`, `inserts`, `songs`; part = the part's name or
   * the channel).
   */
  place:
    | 'meta'
    | 'chart'
    | 'section'
    | 'part'
    | 'end'
    | 'trivia'
    | 'song'
    | 'line'
    | 'track'
    | 'clip'
    | 'mix'
    | 'insert'
    | 'order';
  part?: string;
  label?: string;
  /** Distinct texts; the first is the one the view shows. */
  candidates: string[];
}

/** `reordered`: an order item (#269), the order of one group of blocks. */
export type SyncChangeKind = 'added' | 'changed' | 'removed' | 'reordered';

/**
 * A block a personal layer changes against the latest mainline, with both
 * texts and where it is (#173, crates/core `report::ProposalBlock`).
 */
export interface SyncProposalBlock {
  id: string;
  kind: SyncChangeKind;
  place: SyncConflict['place'];
  part?: string;
  label?: string;
  /** The mainline's text (null: the block is new). */
  mainline: string | null;
  /** The proposed text (null: a removal). */
  proposed: string | null;
  /**
   * An order item's blocks (those both have) by name, in the mainline's
   * order and in the proposed one; `mainline` / `proposed` hold the same
   * names one a line.
   */
  mainlineOrder?: string[];
  proposedOrder?: string[];
}

/** One layer's blocks waiting for a decision (the inbox). */
export interface SyncInboxEntry {
  writer: string;
  blocks: SyncProposalBlock[];
  /** An AI draft (#218: writer `<device>.ai-<n>`): what it says it is. */
  draft?: SyncDraftInfo;
}

/** An AI draft's own note (#218). `at` is ms since the epoch. */
export interface SyncDraftInfo {
  title: string;
  /** The AI client that wrote it (its MCP name, e.g. `claude-code`). */
  client: string;
  at: number;
}

/** Whether a block of my layer was sent 「本線に提案」. */
export type SyncSendState = 'unsent' | 'sent' | 'changedSinceSent';

/** The mainline's verdict on a block I sent (#171). */
export interface SyncVerdict {
  id: string;
  decision: 'adopted' | 'declined';
  /** The one-line reason, if one was given. */
  message: string | null;
  /** The person who decided. */
  by: string;
  /** Milliseconds since the Unix epoch. */
  at: number;
}

/** A verdict on a block I sent, with where the block is (#173). */
export interface SyncResult extends SyncVerdict {
  place: SyncConflict['place'];
  part?: string;
  label?: string;
}

/** A block of my layer, its send state and the verdict on what I sent. */
export interface SyncMyProposal extends SyncProposalBlock {
  state: SyncSendState;
  /** Only while `state` is `sent`. */
  verdict?: SyncVerdict;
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
  /** 「本線に提案」: marks blocks of my layer as sent. Returns how many. */
  /** Makes the song a rough sketch (#175, mainline devices). */
  markSketch(at: number): Promise<void>;
  /** 「曲にする」: true when it was a sketch. */
  promoteSketch(): Promise<boolean>;
  sendBlocks(ids: string[], at: number): Promise<number>;
  /** Takes the sent mark off blocks of my layer. */
  unsendBlocks(ids: string[]): Promise<void>;
  /** 「本線に戻す」: my layer takes the mainline's value for `ids`. */
  revert(ids: string[]): Promise<number>;
  /** Other layers' blocks sent and not decided yet. */
  inbox(): Promise<SyncInboxEntry[]>;
  /** Adopts or declines blocks of `writer`'s proposal (mainline devices only). */
  decide(
    writer: string,
    ids: string[],
    adopt: boolean,
    message: string,
    at: number,
  ): Promise<number>;
  /** My layer's changes against the latest mainline. */
  myProposals(): Promise<SyncMyProposal[]>;
  /** Verdicts on what I last sent (adopted ones included). */
  myResults(): Promise<SyncResult[]>;
  dispose(): Promise<void>;
}

/** A song, or a parent project (a setlist's `.bandset`, #178). */
export type SyncDocKind = 'song' | 'parent';

export interface SyncCore {
  createProject(
    device: string,
    person: string,
    projectId: string,
    /** Default 'song'. */
    kind?: SyncDocKind,
  ): Promise<SyncProjectApi>;
  openProject(
    device: string,
    projectJson: Uint8Array,
    ownFile?: Uint8Array,
  ): Promise<SyncProjectApi>;
}
