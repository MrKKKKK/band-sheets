/**
 * 「弾いた音を ICE で鳴らす」 (D11, #340, docs/midi-design.md §4): the armed
 * MIDI tracks whose switch is on sound while their instrument is played,
 * whatever view shows and whether or not a take runs. Only live playing:
 * recorded clips always sound.
 */
import { useEffect, useRef } from 'react';
import type { EngineMidiTrack } from '../lib/engine/midiTracks';
import type { WantedMidi } from '../lib/engine/takes';
import type { MidiCommands } from '../lib/midi/midi';
import {
  useTrackMidi,
  type TrackMidiEngine,
  type TrackMidis,
} from './useTrackMidi';

export function useMidiMonitor(o: {
  engine: TrackMidiEngine | null;
  midi: MidiCommands | null;
  songId: string | null;
  project: string;
  tracks: readonly EngineMidiTrack[] | undefined;
  armed: readonly string[];
  running: boolean;
  /** Starts the engine with the song: nothing sounds without it. */
  prepare(): Promise<void>;
}): Pick<TrackMidis, 'read'> {
  const { midi, project, running } = o;
  const armed = (o.tracks ?? []).filter((m) => o.armed.includes(m.id));
  const kept = useTrackMidi(o.engine, midi, o.songId, armed.length > 0);
  const wanted = armed.flatMap(({ id, sound, kit }): WantedMidi[] => {
    const device = kept.deviceOf(id);
    return device !== null && kept.liveOf(id)
      ? [{ project, track: id, device, sound, ...(kit ? { kit } : {}) }]
      : [];
  });
  const key = JSON.stringify(wanted);
  const prepare = useRef(o.prepare);
  useEffect(() => {
    prepare.current = o.prepare;
  });
  const on = wanted.length > 0;
  useEffect(() => {
    if (on && !running) prepare.current().catch(() => {});
    // Not again when it stops: its state says why.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on]);
  // One call at a time: an older list never comes after a newer one, or a
  // track whose R went off would go on sounding.
  const sent = useRef('[]');
  const calls = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!midi || sent.current === key) return;
    sent.current = key;
    calls.current = calls.current
      .then(() => midi.monitor(JSON.parse(key) as WantedMidi[]))
      .catch(() => {});
  }, [midi, key]);
  useEffect(
    () => () => {
      if (!midi || sent.current === '[]') return;
      sent.current = '[]';
      calls.current = calls.current
        .then(() => midi.monitor([]))
        .catch(() => {});
    },
    [midi],
  );
  return kept;
}
