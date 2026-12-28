/**
 * The input channels the arrange view's tracks record (D6-3c,
 * docs/arrange-design.md §6, §8 5): this installation's `trackInputs` from
 * the audio settings, and the channels of the input chosen there (listed by
 * the engine, so only while it runs), as many as its mode gives (#257).
 *
 * Read while a track's input shows (`tracks`: the chosen one and the armed
 * ones, #303): when they change, every
 * {@link TRACK_INPUTS_EVERY_MS} after (the settings dialog opens over the
 * view, so a new input chosen there comes in by itself) and on `refresh`
 * (the select is focused).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { chosenInput } from '../lib/engine/audioSettings';
import type {
  AudioDevice,
  AudioSettings,
  EngineCommands,
} from '../lib/engine/engine';
import {
  FIRST_INPUT,
  trackInputFor,
  type InputChoice,
} from '../lib/engine/trackInputs';

export const TRACK_INPUTS_EVERY_MS = 5000;

export type TrackInputCommands = Pick<
  EngineCommands,
  'audioSettings' | 'devices' | 'setTrackInput'
>;

/**
 * The input whose channels are listed: `stopped` = the engine does not run
 * (nothing can be listed), `reading` = not known yet, `none` = no input
 * found or it cannot be opened as chosen (or the list could not be read).
 */
export type TrackInputDevice =
  | { state: 'stopped' }
  | { state: 'reading' }
  | { state: 'none' }
  | { state: 'ready'; device: AudioDevice };

export interface TrackInputs {
  input: TrackInputDevice;
  /** The settings were read: `choiceOf` is what is kept. */
  known: boolean;
  /** What `track` records (channel 1 unless a choice is kept). */
  choiceOf(track: string): InputChoice;
  /** Keeps `choice` for `track`; throws when it cannot be saved. */
  set(track: string, choice: InputChoice): Promise<void>;
  /** Reads the settings and the input again. */
  refresh(): void;
}

export function useTrackInputs(
  engine: TrackInputCommands | null,
  running: boolean,
  songId: string | null,
  tracks: readonly string[],
): TrackInputs {
  const [settings, setSettings] = useState<AudioSettings | null>(null);
  // The input as last read, with whether the engine ran then.
  const [read, setRead] = useState<{
    running: boolean;
    device: AudioDevice | null;
  } | null>(null);
  // Counts the choices saved: an answer from before the latest is old.
  const saves = useRef(0);
  const [ask, setAsk] = useState(0);
  const shown = tracks.join(' ');
  useEffect(() => {
    if (!engine || !shown) return;
    let live = true;
    const readAll = async () => {
      try {
        const saved = saves.current;
        const next = await engine.audioSettings();
        if (!live) return;
        if (saves.current === saved) setSettings(next);
        if (!running) {
          setRead({ running: false, device: null });
          return;
        }
        const { inputs } = await engine.devices();
        if (!live) return;
        setRead({
          running: true,
          device: chosenInput(inputs, next) ?? null,
        });
      } catch {
        if (live) setRead({ running, device: null });
      }
    };
    void readAll();
    const every = setInterval(() => void readAll(), TRACK_INPUTS_EVERY_MS);
    return () => {
      live = false;
      clearInterval(every);
    };
  }, [engine, running, shown, ask]);

  // What was read for another engine state does not count.
  const input: TrackInputDevice =
    !engine || !running
      ? { state: 'stopped' }
      : !read || !read.running
        ? { state: 'reading' }
        : read.device
          ? { state: 'ready', device: read.device }
          : { state: 'none' };
  const choiceOf = useCallback(
    (id: string) =>
      settings && songId !== null
        ? trackInputFor(settings, songId, id)
        : FIRST_INPUT,
    [settings, songId],
  );
  const set = useCallback(
    async (id: string, { channel, stereo }: InputChoice) => {
      if (!engine || songId === null) throw new Error('no engine');
      const save = ++saves.current;
      const next = await engine.setTrackInput(
        songId,
        id,
        channel === 1 && !stereo ? null : channel,
        stereo,
      );
      if (saves.current !== save) return;
      // Also over a read that began while it was being saved.
      saves.current++;
      setSettings(next);
    },
    [engine, songId],
  );
  const refresh = useCallback(() => setAsk((n) => n + 1), []);
  return { input, known: settings !== null, choiceOf, set, refresh };
}
