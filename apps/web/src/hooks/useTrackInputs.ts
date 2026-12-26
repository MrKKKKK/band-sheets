/**
 * The input channels the arrange view's tracks record (D6-3c,
 * docs/arrange-design.md §6, §8 5): this installation's `trackInputs` from
 * the audio settings, and the channels of the input chosen there (listed by
 * the engine, so only while it runs). Read again when `again` changes (the
 * inspector shows another track: the input may have been changed in the
 * settings meanwhile).
 */
import { useCallback, useEffect, useState } from 'react';
import {
  trackInputFor,
  type AudioDevice,
  type AudioSettings,
  type EngineCommands,
} from '../lib/engine/engine';

export type TrackInputCommands = Pick<
  EngineCommands,
  'audioSettings' | 'devices' | 'setTrackInput'
>;

export interface TrackInputs {
  /** The input the settings choose (else the default); null = not listed. */
  device: AudioDevice | null;
  /** The channel `track` records (1 unless one is kept). */
  channelOf(track: string): number;
  /** Keeps `channel` for `track`; throws when it cannot be saved. */
  set(track: string, channel: number): Promise<void>;
}

export function useTrackInputs(
  engine: TrackInputCommands | null,
  running: boolean,
  songId: string | null,
  again: unknown,
): TrackInputs {
  const [settings, setSettings] = useState<AudioSettings | null>(null);
  const [device, setDevice] = useState<AudioDevice | null>(null);
  useEffect(() => {
    if (!engine) return;
    let live = true;
    void (async () => {
      try {
        const read = await engine.audioSettings();
        if (!live) return;
        setSettings(read);
        if (!running) {
          setDevice(null);
          return;
        }
        const { inputs } = await engine.devices();
        if (!live) return;
        setDevice(
          inputs.find((d) => d.id === read.input) ??
            inputs.find((d) => d.isDefault) ??
            inputs[0] ??
            null,
        );
      } catch {
        if (live) setDevice(null);
      }
    })();
    return () => {
      live = false;
    };
  }, [engine, running, again]);

  const channelOf = useCallback(
    (track: string) =>
      settings && songId !== null ? trackInputFor(settings, songId, track) : 1,
    [settings, songId],
  );
  const set = useCallback(
    async (track: string, channel: number) => {
      if (!engine || songId === null) throw new Error('no engine');
      setSettings(
        await engine.setTrackInput(
          songId,
          track,
          channel === 1 ? null : channel,
        ),
      );
    },
    [engine, songId],
  );
  return { device, channelOf, set };
}
