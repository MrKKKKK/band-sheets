/**
 * The MIDI ports the arrange view's MIDI tracks listen to (D11): this
 * installation's `trackMidi` from the audio settings, the ports there are
 * now and the ones that run the app. Read while the song has MIDI tracks
 * (`active`), every {@link TRACK_MIDI_EVERY_MS}: an instrument plugged in or
 * out shows by itself.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineCommands, TrackMidi } from '../lib/engine/engine';
import type { MidiCommands } from '../lib/midi/midi';
import { controlPorts, trackMidiFor } from '../lib/midi/trackMidi';

export const TRACK_MIDI_EVERY_MS = 3000;

export type TrackMidiEngine = Pick<
  EngineCommands,
  'audioSettings' | 'setTrackMidi'
>;
export type TrackMidiPorts = Pick<MidiCommands, 'inputs' | 'mappings'>;

export interface MidiPorts {
  /** The ports there are now. */
  ports: readonly string[];
  /** The ones whose controls run the app. */
  controls: readonly string[];
  /** Every choice kept, the last one at the end. */
  kept: readonly TrackMidi[];
}

export interface TrackMidis {
  /** As last read; null = not yet. */
  now: MidiPorts | null;
  /** The port `track` listens to; null = none. */
  deviceOf(track: string): string | null;
  /** `track` sounds in ICE while played (its R on). */
  liveOf(track: string): boolean;
  /**
   * Keeps `device` (null = none), and whether it sounds while played (left
   * out = as it was), for `track`; throws when it cannot.
   */
  set(track: string, device: string | null, live?: boolean): Promise<void>;
  /** Reads all of it again; null when it cannot be read. */
  read(): Promise<MidiPorts | null>;
}

export function useTrackMidi(
  engine: TrackMidiEngine | null,
  midi: TrackMidiPorts | null,
  songId: string | null,
  active: boolean,
): TrackMidis {
  const [now, setNow] = useState<MidiPorts | null>(null);
  // Counts the choices saved: an answer from before the latest is old.
  const saves = useRef(0);
  // The reads begun, and the latest shown: an older one never comes after.
  const reads = useRef({ begun: 0, shown: 0 });
  const read = useCallback(async (): Promise<MidiPorts | null> => {
    if (!engine || !midi) return null;
    const mine = ++reads.current.begun;
    try {
      const saved = saves.current;
      const [settings, { inputs }, mappings] = await Promise.all([
        engine.audioSettings(),
        midi.inputs(),
        midi.mappings(),
      ]);
      const next: MidiPorts = {
        ports: inputs,
        controls: controlPorts(mappings),
        kept: settings.trackMidi ?? [],
      };
      if (saves.current !== saved || mine < reads.current.shown) return next;
      reads.current.shown = mine;
      // The same again draws nothing.
      setNow((was) =>
        JSON.stringify(was) === JSON.stringify(next) ? was : next,
      );
      return next;
    } catch {
      return null;
    }
  }, [engine, midi]);
  useEffect(() => {
    if (!active) return;
    // One at a time: a slow answer never overtakes a later one.
    let live = true;
    let timer: number | undefined;
    const loop = async () => {
      await read();
      if (live)
        timer = window.setTimeout(() => void loop(), TRACK_MIDI_EVERY_MS);
    };
    void loop();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active, read]);
  const set = useCallback(
    async (track: string, device: string | null, live?: boolean) => {
      if (!engine || songId === null) throw new Error('no engine');
      const save = ++saves.current;
      try {
        const { trackMidi = [] } = await engine.setTrackMidi(
          songId,
          track,
          device,
          live,
        );
        if (saves.current !== save) return;
        // Also over a read that began while it was being saved.
        saves.current++;
        setNow((was) => was && { ...was, kept: trackMidi });
      } finally {
        // What is kept in the end, also when this one or the next failed.
        void read();
      }
    },
    [engine, songId, read],
  );
  return useMemo(
    () => ({
      now,
      deviceOf: (track) =>
        trackMidiFor(now?.kept, songId, track)?.device ?? null,
      liveOf: (track) => trackMidiFor(now?.kept, songId, track)?.live ?? false,
      set,
      read,
    }),
    [now, songId, set, read],
  );
}
