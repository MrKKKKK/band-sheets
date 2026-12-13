/**
 * MIDI controls (#217): the desktop app wraps the screens in `MidiProvider`
 * (`components/MidiProvider`) with its `midi_*` commands. ONE long poll runs
 * for the whole app and hands each mapped press to the screen listening now
 * (`useMidiActions`, the viewer); a press with nobody listening is dropped.
 * One poll for the app, not one per screen: a poll still waiting after its
 * screen unmounted would take the next press (the next song's viewer would
 * miss it). Outside the desktop app there is no provider and nothing runs.
 */
import { createContext, useContext, useEffect, useRef } from 'react';
import type { MidiAction, MidiCommands } from '../lib/midi/midi';

export type MidiListener = (action: MidiAction) => void;

export interface MidiHub {
  commands: MidiCommands;
  listen(listener: MidiListener): () => void;
}

export const MidiContext = createContext<MidiHub | null>(null);

/** The desktop's MIDI commands (the settings page), or null. */
export function useMidi(): MidiCommands | null {
  return useContext(MidiContext)?.commands ?? null;
}

/** Hands each mapped press to `onAction` while the caller is mounted. */
export function useMidiActions(onAction: (action: MidiAction) => void): void {
  const hub = useContext(MidiContext);
  const handler = useRef(onAction);
  useEffect(() => {
    handler.current = onAction;
  });
  useEffect(() => {
    if (!hub) return;
    return hub.listen((a) => handler.current(a));
  }, [hub]);
}
