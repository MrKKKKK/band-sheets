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

import type { SyncConflict, SyncProjectApi, SyncStatus } from './syncTypes';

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
      if (founded) await project.importText(start.text);
      else if (start.draft) {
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

  private async adoptIfMainline(): Promise<void> {
    const project = this.need();
    if ((await project.status()).isMainline) await project.adoptOwn();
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
   * Settles block `id`'s 案A/案B to `text` (one of its candidates, issue
   * #149) after importing `current`, the editor's text. Returns the view,
   * which becomes the base of the next edit (the editor shows it at once),
   * and whether it chose: `stale` when `text` is no longer a candidate of
   * `id` (an edit or another device settled or changed it meanwhile).
   */
  choose(
    id: string,
    text: string,
    current: string,
  ): Promise<{ view: string; result: ChooseResult }> {
    return this.run(async () => {
      await this.applyText(current);
      const project = this.need();
      const still = (await project.conflicts()).some(
        (c) => c.id === id && c.candidates.includes(text),
      );
      if (still) await project.choose(id, text);
      const view = await project.viewText();
      this.imported = view;
      return { view, result: still ? 'chosen' : 'stale' };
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
