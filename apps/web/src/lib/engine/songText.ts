/**
 * The open song's text for the workspace's engine (D5-2, #231): the editor
 * writes every change here and the transport hook reads it, without React
 * state in between, so typing never re-renders the app around the editor.
 *
 * The other way (D6-2, a recorded take): `edit` hands a change to the open
 * editor, which applies it to its current text as one edit (like another
 * device's change: shown at once, saved and synced as an edit).
 */
export interface SongTextSource {
  get(): string | null;
  /** Calls `listener` after each change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /**
   * Has the open editor apply `change` to its text; false when no editor
   * takes it (nothing changed).
   */
  edit(change: (text: string) => string): boolean;
}

/** The editor's side of `edit`. */
export type SongEditor = (change: (text: string) => string) => boolean;

export interface SongTextStore extends SongTextSource {
  set(text: string | null): void;
  /** The open editor registers (null when it goes). */
  setEditor(editor: SongEditor | null): void;
}

export function createSongTextStore(): SongTextStore {
  let text: string | null = null;
  let editor: SongEditor | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => text,
    edit: (change) => (editor ? editor(change) : false),
    setEditor: (next) => {
      editor = next;
    },
    set: (next) => {
      if (next === text) return;
      text = next;
      for (const l of [...listeners]) l();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
