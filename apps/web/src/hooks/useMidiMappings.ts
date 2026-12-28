/**
 * What this installation's MIDI controls are mapped to (#217), read while
 * `active` (a change of it, such as the settings closing, reads them
 * again); empty outside the desktop app.
 */
import { useEffect, useState } from 'react';
import type { MidiMapping } from '../lib/midi/midi';
import { useMidi } from './useMidiActions';

const NONE: readonly MidiMapping[] = [];

export function useMidiMappings(active: boolean): readonly MidiMapping[] {
  const midi = useMidi();
  const [mappings, setMappings] = useState(NONE);
  useEffect(() => {
    if (!midi || !active) return;
    let gone = false;
    midi
      .mappings()
      .then((m) => {
        if (!gone) setMappings(m.mappings);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [midi, active]);
  return mappings;
}
