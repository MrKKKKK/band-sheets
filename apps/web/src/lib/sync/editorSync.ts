/**
 * The editor's side of device sync, shared by the web app on Drive
 * (`DeviceSync`, issues #142, #144) and the desktop app on a synced folder
 * (`DesktopSync`, issue #156). The editor shows my view (mainline + my
 * layer, `viewFor`); its edits go into my layer (`edit`); `save` writes my
 * device file, `pull` reads the other devices'. Where the files are is the
 * subclass's: it opens (or founds) the project, reads the others' files and
 * writes mine.
 *
 * Every operation runs in one queue, so the timers and the editor can call
 * in any order.
 */

import { withKept } from './midiVersions';
import type {
  SyncConflict,
  SyncInboxEntry,
  SyncMyProposal,
  SyncProjectApi,
  SyncStatus,
  SyncResult,
} from './syncTypes';

/** `choose`: settled, or the place had changed meanwhile. */
export type ChooseResult = 'chosen' | 'stale';

/** What the editor's sync works on: a project in the Worker, or in the desktop app. */
export type EditorProject = Pick<
  SyncProjectApi,
  | 'importText'
  | 'importEdit'
  | 'adoptOwn'
  | 'viewText'
  | 'mainlineText'
  | 'conflicts'
  | 'choose'
  | 'status'
  | 'markSketch'
  | 'promoteSketch'
  | 'sendBlocks'
  | 'unsendBlocks'
  | 'revert'
  | 'inbox'
  | 'decide'
  | 'myProposals'
  | 'myResults'
  | 'dispose'
>;

export interface SyncStats {
  writes: number;
  bytesWritten: number;
  /** Files downloaded (Drive only). */
  downloads: number;
  lastFileSize: number;
  unreadable: string[];
  /** Own devices registered on the mainline (Drive only). */
  registered: string[];
}

/** The proposals of the open song (#173), read together. */
export interface ProposalState {
  device: string;
  isMainline: boolean;
  /** Other layers' blocks sent and not decided yet (mainline devices act on them). */
  inbox: SyncInboxEntry[];
  /** My layer's changes, sent or not. */
  mine: SyncMyProposal[];
  /** Verdicts on what I last sent. */
  results: SyncResult[];
}

/** What the editor holds when sync starts. */
export interface StartText {
  /** The editor's text. */
  text: string;
  /**
   * The text holds edits not in the device files yet (a draft): imported as
   * an edit from `base`. False: the editor shows a copy of the song (the
   * `.bandsheet` text) and nothing is imported; the view replaces it.
   */
  draft: boolean;
  /**
   * The text the draft was edited from: the text last saved into the device
   * file (`savedText`), else the `.bandsheet` text it was opened from. Null:
   * unknown, my view is used (the draft's differences count as my edits).
   */
  base: string | null;
  /**
   * A song nobody has yet (not on Drive, not in the folder): if founded, my
   * edits go into the mainline while this editor is open, whatever the
   * 「自動で採用」 switch (#194).
   */
  newSong?: boolean;
}

/** `writeOwn`'s answer. */
export interface Written {
  wrote: boolean;
  /** My device file now holds everything imported (it exists and lacks nothing). */
  holds: boolean;
}

export abstract class EditorSync {
  private project: EditorProject | null = null;
  /**
   * The editor text the device files know: the base of the next edit (or the
   * view the editor was given). Null before `start`.
   */
  private imported: string | null = null;
  private savedImported: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;
  /**
   * A mainline device adopts my edits itself (the owner's 「自動で採用」).
   * Off: my edits stay in my layer until sent and adopted (#173).
   */
  private autoAdopt = true;
  /** A new song founded by this `start` (`StartText.newSong`, #194). */
  private making = false;
  readonly stats: SyncStats = {
    writes: 0,
    bytesWritten: 0,
    downloads: 0,
    lastFileSize: 0,
    unreadable: [],
    registered: [],
  };

  /** Opens the song's project, or founds it (`founded`: the editor's text is imported). */
  protected abstract openProject(): Promise<{
    project: EditorProject;
    founded: boolean;
  }>;
  /** Reads the other devices' files that changed. */
  protected abstract readOthers(): Promise<void>;
  /** Writes my device file if it lacks anything. */
  protected abstract writeOwn(): Promise<Written>;

  protected run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(() => {
      if (this.disposed) throw new Error('device sync disposed');
      return fn();
    });
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * Opens the song's project, or founds it from `start.text` (the first
   * device to sync a song, issue #144's migration), reads every device file
   * and imports a draft.
   */
  start(start: StartText): Promise<void> {
    return this.run(async () => {
      if (this.project) return;
      const { project, founded } = await this.openProject();
      this.project = project;
      await this.readOthers();
      if (founded) {
        await project.importText(start.text);
        this.making = start.newSong === true;
        // The song's first version is the mainline's, whatever the switch
        // (#194): else it would start empty everywhere.
        await this.adoptIfMainline(true);
      } else if (start.draft) {
        const base = start.base ?? (await project.viewText());
        if (base !== start.text) await project.importEdit(base, start.text);
      }
      this.imported = start.text;
      await this.adoptIfMainline();
    });
  }

  protected need(): EditorProject {
    if (!this.project) throw new Error('device sync not started');
    return this.project;
  }

  /**
   * Whatever the switch (#194), my edits go in while I make a song founded
   * in this editor (else a new song would stay an empty template everywhere
   * until put in), and in a sketch, whose founder writes it in the mainline
   * (the sketch is the proposal, #175).
   */
  private async adoptIfMainline(always = false): Promise<void> {
    const project = this.need();
    const status = await project.status();
    if (!status.isMainline) return;
    if (always || this.autoAdopt || this.making || status.isSketch)
      await project.adoptOwn();
  }

  /** Turns 「自動で採用」 on or off (on adopts what my layer has now). */
  setAutoAdopt(on: boolean): Promise<void> {
    // In the queue: an edit queued before keeps the setting it was made with.
    return this.run(async () => {
      this.autoAdopt = on;
      if (this.project && this.imported !== null) await this.adoptIfMainline();
    });
  }

  private async applyText(text: string): Promise<void> {
    const project = this.need();
    if (this.imported === null) throw new Error('device sync not started');
    if (text === this.imported) return;
    await project.importEdit(this.imported, text);
    this.imported = text;
    await this.adoptIfMainline();
  }

  /** The editor's text changed. */
  edit(text: string): Promise<void> {
    return this.run(() => this.applyText(text));
  }

  /** Reads the other devices' files that changed. */
  pull(): Promise<void> {
    return this.run(() => this.readOthers());
  }

  /**
   * The view, when it differs from `current` and the editor has nothing
   * waiting to be imported (`current` is what the device files know); null
   * otherwise. An editor that shows it calls `accept` at once.
   */
  viewFor(current: string): Promise<string | null> {
    return this.run(async () => {
      if (current !== this.imported) return null;
      const view = await this.need().viewText();
      return view === current ? null : view;
    });
  }

  /**
   * The editor now shows `view` instead of `from` (`viewFor`): the base of
   * the next edit. Ignored when an edit was imported meanwhile.
   */
  accept(view: string, from: string): Promise<void> {
    return this.run(async () => {
      if (this.imported === from) this.imported = view;
    });
  }

  /**
   * The editor text my device file holds (after the last `save`), or null:
   * the base of a draft on the next open.
   */
  get savedText(): string | null {
    return this.savedImported;
  }

  /** Writes this device's file if it lacks anything. Returns whether it wrote. */
  save(): Promise<boolean> {
    return this.run(async () => {
      const imported = this.imported;
      const { wrote, holds } = await this.writeOwn();
      if (holds) this.savedImported = imported;
      return wrote;
    });
  }

  status(): Promise<SyncStatus> {
    return this.run(() => this.need().status());
  }

  viewText(): Promise<string> {
    return this.run(() => this.need().viewText());
  }

  mainlineText(): Promise<string> {
    return this.run(() => this.need().mainlineText());
  }

  conflicts(): Promise<SyncConflict[]> {
    return this.run(() => this.need().conflicts());
  }

  /**
   * Makes the song a rough sketch (#175) when this device writes the
   * mainline; returns whether it is one now.
   */
  markSketch(at: number): Promise<boolean> {
    return this.run(async () => {
      const project = this.need();
      const status = await project.status();
      if (status.isSketch) return true;
      if (!status.isMainline) return false;
      await project.markSketch(at);
      return true;
    });
  }

  /** 「曲にする」 (#175): true when it was a sketch. */
  promoteSketch(): Promise<boolean> {
    return this.run(() => this.need().promoteSketch());
  }

  /**
   * Settles block `id`'s 案A/案B to `text` (one of its candidates, issue
   * #149) after importing `current`, the editor's text. Returns the view,
   * which becomes the base of the next edit (the editor shows it at once),
   * and whether it chose: `stale` when `text` is no longer a candidate of
   * `id` (an edit or another device settled or changed it meanwhile).
   *
   * `keep` = 「両方残す」 (D11): other candidates of a MIDI clip that stay in
   * the song as muted clips, written together with the choice (`stale` when
   * one of them changed). They go where the choice goes: into the mainline
   * on a mainline device, whatever 「自動で採用」 says.
   */
  choose(
    id: string,
    text: string,
    current: string,
    keep: readonly string[] = [],
    at: number = Date.now(),
  ): Promise<{ view: string; result: ChooseResult }> {
    return this.run(async () => {
      await this.applyText(current);
      const project = this.need();
      const still = (await project.conflicts()).some(
        (c) =>
          c.id === id && [text, ...keep].every((x) => c.candidates.includes(x)),
      );
      if (still) {
        // Kept first: a failure between the two must not lose a version.
        await this.keepMuted(keep, at);
        await project.choose(id, text);
      }
      const view = await project.viewText();
      this.imported = view;
      return { view, result: still ? 'chosen' : 'stale' };
    });
  }

  private async keepMuted(keep: readonly string[], at: number) {
    if (keep.length === 0) return;
    const project = this.need();
    const before = await project.viewText();
    const { text, ids } = withKept(before, keep, await project.mainlineText());
    await project.importEdit(before, text);
    await this.adoptIfMainline();
    const { device, isMainline } = await project.status();
    if (!isMainline) return;
    const mine = (await project.myProposals())
      .filter(
        (p) =>
          p.kind === 'added' &&
          p.place === 'clip' &&
          ids.includes(p.label ?? ''),
      )
      .map((p) => p.id);
    if (mine.length === 0) return;
    await project.sendBlocks(mine, at);
    await project.decide(device, mine, true, '', at);
    // It was no proposal: no result to tell.
    await project.unsendBlocks(mine);
  }

  /** The inbox, my proposals and the verdicts on them. */
  proposals(): Promise<ProposalState> {
    return this.run(async () => {
      const project = this.need();
      const status = await project.status();
      return {
        device: status.device,
        isMainline: status.isMainline,
        inbox: status.isMainline ? await project.inbox() : [],
        mine: await project.myProposals(),
        results: await project.myResults(),
      };
    });
  }

  /**
   * Runs `fn` after importing `current` (the editor's text); returns the
   * view, which becomes the base of the next edit (the editor shows it).
   */
  private withView(
    current: string,
    fn: (project: EditorProject) => Promise<void>,
  ): Promise<string> {
    return this.run(async () => {
      await this.applyText(current);
      const project = this.need();
      await fn(project);
      const view = await project.viewText();
      this.imported = view;
      return view;
    });
  }

  /** 「本線に提案」: marks blocks of my layer as sent. */
  send(ids: string[], at: number, current: string): Promise<string> {
    return this.withView(current, async (p) => {
      await p.sendBlocks(ids, at);
    });
  }

  /** Takes the sent mark off blocks of my layer. */
  unsend(ids: string[], current: string): Promise<string> {
    return this.withView(current, (p) => p.unsendBlocks(ids));
  }

  /** 「本線に戻す」: my layer takes the mainline's value for `ids`. */
  revert(ids: string[], current: string): Promise<string> {
    return this.withView(current, async (p) => {
      await p.revert(ids);
    });
  }

  /** Adopts or declines blocks of `writer`'s proposal (mainline devices). */
  decide(
    writer: string,
    ids: string[],
    adopt: boolean,
    message: string,
    at: number,
    current: string,
  ): Promise<string> {
    return this.withView(current, async (p) => {
      await p.decide(writer, ids, adopt, message, at);
    });
  }

  /**
   * A mainline device with 「自動で採用」 off puts blocks of its own layer
   * into the mainline: sends and adopts them.
   */
  adoptMine(ids: string[], at: number, current: string): Promise<string> {
    return this.withView(current, async (p) => {
      const { device, isMainline } = await p.status();
      if (!isMainline) return;
      await p.sendBlocks(ids, at);
      await p.decide(device, ids, true, '', at);
    });
  }

  /** Waits for queued work, then frees the project. */
  dispose(): Promise<void> {
    const p = this.queue.then(async () => {
      this.disposed = true;
      await this.project?.dispose();
      this.project = null;
    });
    this.queue = p.catch(() => undefined);
    return p;
  }
}
