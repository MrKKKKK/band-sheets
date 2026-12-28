/**
 * Listens to one instrument for as long as the visualizer shows it (#315):
 * waits for it to be plugged in, opens it, long-polls what is played and
 * begins again when the listening ended (unplugged, 「機器を探す」, the PC
 * slept).
 */
import type { MidiDevices } from '../midi/midi';
import type { PlayedAs, PlayedEvent, VisualizerCommands } from './visualizer';

/** How often the ports are looked at. */
export const LOOK_MS = 2000;

export interface ListenState {
  inputs: string[];
  /** The port listened to; null = none there to listen to. */
  device: string | null;
  error?: string;
}

/**
 * The port to listen to: the one chosen, while it is there; without a
 * choice, for the drums, an aD5.
 */
export function pickDevice(
  inputs: readonly string[],
  chosen: string | null,
  playedAs: PlayedAs,
): string | null {
  if (chosen !== null) return inputs.includes(chosen) ? chosen : null;
  if (playedAs !== 'drums') return null;
  return inputs.find((name) => /ad5/i.test(name)) ?? null;
}

export function listenToDevice(options: {
  commands: Pick<VisualizerCommands, 'inputs' | 'open' | 'next' | 'close'>;
  playedAs: PlayedAs;
  chosen: string | null;
  onState(state: ListenState): void;
  onEvents(events: PlayedEvent[]): void;
  /** What was shown is over (a new listening begins, or none can). */
  onReset(): void;
  lookMs?: number;
}): () => void {
  const { commands, playedAs, chosen, onState, onEvents, onReset } = options;
  const lookMs = options.lookMs ?? LOOK_MS;
  let stopped = false;
  let wake = () => {};
  const pause = () =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, lookMs);
      wake = () => {
        clearTimeout(timer);
        done();
      };
    });
  const look = async (): Promise<string | null> => {
    let found: MidiDevices;
    try {
      found = await commands.inputs();
    } catch (e) {
      found = { inputs: [], error: String(e) };
    }
    const device = pickDevice(found.inputs, chosen, playedAs);
    if (!stopped)
      onState({
        inputs: found.inputs,
        device,
        ...(found.error ? { error: found.error } : {}),
      });
    return device;
  };
  const hear = async (device: string) => {
    const listen = await commands.open(device, playedAs);
    let over = false;
    // Looking also tells the app when the port goes away, which ends `next`.
    const looking = (async () => {
      while (!stopped && !over) {
        await pause();
        if (!stopped && !over) await look();
      }
    })();
    try {
      let after = 0;
      while (!stopped) {
        const heard = await commands.next(listen, after);
        if (stopped || heard.closed) return;
        if (heard.events.length === 0) continue;
        after = heard.events[heard.events.length - 1].seq;
        onEvents(heard.events);
      }
    } finally {
      over = true;
      wake();
      await looking;
    }
  };
  void (async () => {
    while (!stopped) {
      const device = await look();
      if (stopped) return;
      onReset();
      if (device !== null) {
        const began = Date.now();
        try {
          await hear(device);
        } catch {
          // Gone between looking and opening: look again.
        }
        // Ended at once: do not spin.
        if (Date.now() - began >= lookMs) continue;
      }
      if (!stopped) await pause();
    }
  })();
  return () => {
    stopped = true;
    wake();
    void commands.close().catch(() => {});
  };
}
