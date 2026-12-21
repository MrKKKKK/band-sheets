/**
 * The open song as the arrange view draws it (D6-3a, docs/arrange-design.md
 * §1): read from the editor's text at once on every change (the editor is
 * hidden under the view, so changes are rare: a take, another device's
 * edit), not after the engine's pause in typing.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { parseSong } from '../lib/parseSong';
import type { Song } from '../lib/song';
import { songToEngine, type EngineSong } from '../lib/engine/songParts';
import type { SongTextSource } from '../lib/engine/songText';

export interface ArrangeSong {
  /** The text it was read from (edits are made against it). */
  text: string;
  song: Song;
  engine: EngineSong;
}

const NO_SOURCE = {
  get: () => null,
  subscribe: () => () => {},
};

/** null while there is no text (no song, or still loading) or it cannot be read. */
export function useArrangeSong(
  songText: Pick<SongTextSource, 'get' | 'subscribe'> | null,
): ArrangeSong | null {
  const source = songText ?? NO_SOURCE;
  const text = useSyncExternalStore(source.subscribe, source.get);
  return useMemo(() => {
    if (text === null) return null;
    try {
      const song = parseSong(text);
      return { text, song, engine: songToEngine(song) };
    } catch {
      return null;
    }
  }, [text]);
}
