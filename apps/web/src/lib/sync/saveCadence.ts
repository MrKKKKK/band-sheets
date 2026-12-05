/**
 * When to write this device's file (docs/ice-decisions.md §7-3, issue #142):
 * `quietMs` after the last edit, but at least every `maxMs` while edits keep
 * coming; `flush()` writes at once (Ctrl+S, leaving the song, pagehide).
 */

export const SAVE_QUIET_MS = 3000;
export const SAVE_MAX_MS = 10000;
/** How often the other devices' files are checked while a song is open. */
export const PULL_EVERY_MS = 30000;

export class SaveCadence {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstEdit: number | null = null;
  private readonly run: () => void;
  private readonly quietMs: number;
  private readonly maxMs: number;

  constructor(run: () => void, quietMs = SAVE_QUIET_MS, maxMs = SAVE_MAX_MS) {
    this.run = run;
    this.quietMs = quietMs;
    this.maxMs = maxMs;
  }

  /** Whether a write is waiting. */
  get pending(): boolean {
    return this.firstEdit !== null;
  }

  /** An edit happened. */
  touch(): void {
    const now = Date.now();
    this.firstEdit ??= now;
    if (this.timer !== null) clearTimeout(this.timer);
    const left = this.maxMs - (now - this.firstEdit);
    this.timer = setTimeout(() => this.fire(), Math.min(this.quietMs, left));
  }

  /** Writes now if a write is waiting. */
  flush(): void {
    if (this.pending) this.fire();
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.firstEdit = null;
  }

  private fire(): void {
    this.cancel();
    this.run();
  }
}
