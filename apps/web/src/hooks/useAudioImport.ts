/**
 * The open song's imports (D12): an `Importer` per song, so another song
 * gives up what is being read, and says so there.
 */
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ImportCommands } from '../lib/audioImport/audioImport';
import {
  createImporter,
  type Importer,
  type ImportNotice,
  type ImportState,
} from '../lib/audioImport/importer';
import type { SongTextSource } from '../lib/engine/songText';

export interface AudioImports {
  commands: ImportCommands;
  importer: Importer;
  state: ImportState;
}

const NOTHING = { subscribe: () => () => {}, get: () => null };

export function useAudioImport({
  commands,
  songText,
  songId,
  title,
  recording,
  prepare,
  unnamed,
}: {
  commands: ImportCommands | null;
  songText: SongTextSource | null;
  songId: string | null;
  title: string;
  recording: boolean;
  prepare(): Promise<void>;
  unnamed: string;
}): AudioImports | null {
  // Layout effects: nothing the importer waits for comes in between.
  const latest = useRef({ recording, prepare, unnamed });
  useLayoutEffect(() => {
    latest.current = { recording, prepare, unnamed };
  });
  const [importer, setImporter] = useState<Importer | null>(null);
  const titleRef = useRef(title);
  const left = useRef<ImportNotice | null>(null);
  useLayoutEffect(() => {
    if (!commands || !songText || songId === null) return;
    const next = createImporter({
      commands,
      songText,
      prepare: () => latest.current.prepare(),
      recording: () => latest.current.recording,
      unnamed: () => latest.current.unnamed,
    });
    if (left.current) next.notify(left.current);
    left.current = null;
    setImporter(next);
    return () => {
      const count = next.dispose();
      // The title is still the song's that is left.
      if (count > 0)
        left.current = { kind: 'left', title: titleRef.current, count };
      setImporter(null);
    };
  }, [commands, songText, songId]);
  // After the effect above: a song switch reads the last title first.
  useLayoutEffect(() => {
    titleRef.current = title;
  });
  const source = importer ?? NOTHING;
  const state = useSyncExternalStore<ImportState | null>(
    source.subscribe,
    source.get,
  );
  return commands && importer && state ? { commands, importer, state } : null;
}
