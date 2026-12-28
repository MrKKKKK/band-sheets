/**
 * MIDI controls (#217): the desktop app wraps the screens in `MidiProvider`
 * (`components/MidiProvider`) with its `midi_*` commands. ONE long poll runs
 * for the whole app and hands each mapped press to the newest listener that
 * takes that action (`useMidiActions`: the viewer takes `viewer.*`, the
 * session mode `session.*`); a press nobody takes is dropped.
 * One poll for the app, not one per screen: a poll still waiting after its
 * screen unmounted would take the next press (the next song's viewer would
 * miss it). Outside the desktop app there is no provider and nothing runs.
 */
import { createContext, useContext, useEffect, useRef } from 'react';
import type { MidiAction, MidiCommands, MidiPhase } from '../lib/midi/midi';

/** `phase` matters only to an action that lasts while it is held. */
export type MidiListener = (action: MidiAction, phase: MidiPhase) => void;
export type MidiAccepts = (action: MidiAction) => boolean;

export interface MidiHub {
  commands: MidiCommands;
  listen(listener: MidiListener, accepts: MidiAccepts): () => void;
}

export const MidiContext = createContext<MidiHub | null>(null);

/** The desktop's MIDI commands (the settings page), or null. */
export function useMidi(): MidiCommands | null {
  return useContext(MidiContext)?.commands ?? null;
}

/**
 * Hands each mapped press `accepts` takes (default: every one) to
 * `onAction` while the caller is mounted. Both are read at the press, so
 * `accepts` may look at the current state (the session mode is on).
 */
export function useMidiActions(
  onAction: MidiListener,
  accepts: MidiAccepts = () => true,
): void {
  const hub = useContext(MidiContext);
  const handler = useRef({ onAction, accepts });
  useEffect(() => {
    handler.current = { onAction, accepts };
  });
  useEffect(() => {
    if (!hub) return;
    return hub.listen(
      (a, phase) => handler.current.onAction(a, phase),
      (a) => handler.current.accepts(a),
    );
  }, [hub]);
}
