/**
 * Which MIDI port a MIDI track listens to (D11, docs/midi-design.md; canvas
 * 「ICE デスクトップUI案」 › MidiInspTrack): this installation's choice, by the
 * port's name.
 */
import type { TrackMidi } from '../engine/engine';
import type { MidiSound } from '../timeline';
import type { MidiMappings } from './midi';

/** The ports whose controls run the app (設定 › MIDI): not played. */
export function controlPorts({ mappings }: MidiMappings): string[] {
  return [...new Set(mappings.flatMap((m) => m.device ?? []))];
}

/** The port `song`'s `track` listens to; null = none. */
export function trackMidiFor(
  kept: readonly TrackMidi[] | undefined,
  song: string | null,
  track: string,
): string | null {
  const mine = kept?.find((x) => x.song === song && x.track === track);
  return mine?.device ?? null;
}

/**
 * The port a new MIDI track begins with: the one chosen last that is there,
 * else the first there is; never one of `controls`.
 */
export function portForNewTrack(
  ports: readonly string[],
  controls: readonly string[],
  kept: readonly TrackMidi[] = [],
): string | null {
  const here = ports.filter((p) => !controls.includes(p));
  const last = kept.map((x) => x.device).findLast((d) => here.includes(d));
  return last ?? here[0] ?? null;
}

/** What a new track on `port` sounds as, by the port's name. */
export function soundOfPort(port: string | null): MidiSound {
  return port !== null && /ad5|drum|\btd-|\bdtx/i.test(port)
    ? 'drums'
    : 'chords';
}

/** The port ● did not find (`engine_record_start`'s failure), if that. */
export function awayInstrument(error: unknown): string | null {
  return /no MIDI input: (.*)$/s.exec(String(error))?.[1] ?? null;
}
