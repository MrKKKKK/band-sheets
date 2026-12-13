import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import {
  MidiContext,
  type MidiHub,
  type MidiListener,
} from '../../hooks/useMidiActions';
import { isMidiAction, type MidiCommands } from '../../lib/midi/midi';

/**
 * Runs the app's ONE MIDI long poll (#217, see `hooks/useMidiActions`) and
 * gives each mapped press to the newest listener (the screen on top).
 * `commands` null (not the desktop app) = nothing runs.
 */
export function MidiProvider({
  commands,
  children,
}: {
  commands: MidiCommands | null;
  children: ReactNode;
}) {
  const listeners = useRef<MidiListener[]>([]);
  const hub = useMemo<MidiHub | null>(
    () =>
      commands && {
        commands,
        listen(listener) {
          listeners.current = [...listeners.current, listener];
          return () => {
            listeners.current = listeners.current.filter((l) => l !== listener);
          };
        },
      },
    [commands],
  );
  useEffect(() => {
    if (!commands) return;
    let stopped = false;
    const loop = async () => {
      let failures = 0;
      while (!stopped) {
        try {
          const action = await commands.nextAction();
          failures = 0;
          if (stopped || !action || !isMidiAction(action)) continue;
          listeners.current.at(-1)?.(action);
        } catch (e) {
          // No MIDI (or no shell): back off, give up after a few tries.
          console.warn('[midi]', e);
          if (++failures >= 3) return;
          await new Promise((r) => setTimeout(r, 1000 * failures));
        }
      }
    };
    void loop();
    return () => {
      stopped = true;
    };
  }, [commands]);
  return <MidiContext.Provider value={hub}>{children}</MidiContext.Provider>;
}
