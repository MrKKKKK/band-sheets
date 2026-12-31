/**
 * The MIDI clip open in the piano roll (D11, #340): an editor per song. It
 * lives in the workspace's frame, so it stays open while another view shows.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { MidiEditCommands } from '../lib/engine/midiEdit';
import {
  createMidiEditor,
  type MidiEditor,
  type MidiEditorState,
} from '../lib/engine/midiEditor';
import type { PlayedEdit } from '../lib/engine/midiTracks';
import type { SongTextSource } from '../lib/engine/songText';
import { DEFAULT_QUANTIZE, type QuantizeSettings } from '../lib/pianoRoll';
import { isSaveShortcut } from '../lib/saveShortcut';

export interface OpenMidi {
  editor: MidiEditor;
  /** null = no clip is open. */
  state: MidiEditorState | null;
  quantize: QuantizeSettings;
  setQuantize(settings: QuantizeSettings): void;
  /** What a drum track's notes are. */
  trackKit: MidiEditCommands['kit'];
}

const NOTHING = { subscribe: () => () => {}, get: () => null };

export function useMidiEditor(
  commands: MidiEditCommands | null,
  songText: SongTextSource | null,
  songId: string | null,
): {
  midiEditor: OpenMidi | null;
  /** What plays in place of its clip's file; stable while the same. */
  played: PlayedEdit | null;
  /** A take runs: nothing is written into the song meanwhile. */
  setRecording(on: boolean): void;
} {
  const recording = useRef(false);
  const [editor, setEditor] = useState<MidiEditor | null>(null);
  useLayoutEffect(() => {
    if (!commands || !songText || songId === null) return;
    const next = createMidiEditor({
      commands,
      songText,
      song: songId,
      recording: () => recording.current,
    });
    setEditor(next);
    return () => {
      next.dispose();
      setEditor(null);
    };
  }, [commands, songText, songId]);
  const source = editor ?? NOTHING;
  const state = useSyncExternalStore<MidiEditorState | null>(
    source.subscribe,
    source.get,
  );
  useEffect(() => {
    if (!editor) return;
    const onKey = (e: KeyboardEvent) => {
      if (isSaveShortcut(e)) void editor.save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);
  const [quantize, setQuantize] = useState(DEFAULT_QUANTIZE);
  const midiEditor = useMemo(
    () =>
      editor && commands
        ? { editor, state, quantize, setQuantize, trackKit: commands.kit }
        : null,
    [editor, commands, state, quantize],
  );
  const clip = state?.clip;
  const { edit, rev, unsaved } = state?.view ?? {};
  const played = useMemo(
    () =>
      unsaved && clip !== undefined && edit !== undefined && rev !== undefined
        ? { clip, edit, rev }
        : null,
    [unsaved, clip, edit, rev],
  );
  return {
    midiEditor,
    played,
    setRecording: useMemo(
      () => (on: boolean) => {
        recording.current = on;
      },
      [],
    ),
  };
}
