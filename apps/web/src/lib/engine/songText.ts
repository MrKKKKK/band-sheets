/**
 * The open song's text for the workspace's engine (D5-2, #231): the editor
 * writes every change here and the transport hook reads it, without React
 * state in between, so typing never re-renders the app around the editor.
 */
export interface SongTextSource {
  get(): string | null;
  /** Calls `listener` after each change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface SongTextStore extends SongTextSource {
  set(text: string | null): void;
}

export function createSongTextStore(): SongTextStore {
  let text: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => text,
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
