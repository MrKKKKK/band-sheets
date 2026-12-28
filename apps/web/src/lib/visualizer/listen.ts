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
  /** What was shown is over: a listening begins or has ended. */
  onReset(): void;
  lookMs?: number;
}): () => void {
  const { commands, playedAs, chosen, onState, onEvents, onReset } = options;
  const lookMs = options.lookMs ?? LOOK_MS;
  let stopped = false;
  /** The listening that runs now. */
  let current: number | null = null;
  let wake = () => {};
  const pause = () =>
    new Promise<void>((done) => {
      const timer = setTimeout(done, lookMs);
      wake = () => {
        clearTimeout(timer);
        done();
      };
    });
  const look = async (): Promise<ListenState> => {
    let found: MidiDevices;
    try {
      found = await commands.inputs();
    } catch (e) {
      found = { inputs: [], error: String(e) };
    }
    return {
      inputs: found.inputs,
      device: pickDevice(found.inputs, chosen, playedAs),
      ...(found.error ? { error: found.error } : {}),
    };
  };
  const tell = (state: ListenState) => {
    if (!stopped) onState(state);
  };
  const close = (listen: number) => void commands.close(listen).catch(() => {});
  const hear = async (state: ListenState, device: string) => {
    const listen = await commands.open(device, playedAs);
    if (stopped) {
      close(listen);
      return;
    }
    current = listen;
    tell(state);
    onReset();
    let over = false;
    // Looking also tells the app when the port goes away, which ends `next`.
    const looking = (async () => {
      while (!stopped && !over) {
        await pause();
        if (stopped || over) return;
        const now = await look();
        // Gone: `next` ends, and the loop below tells.
        if (!over && now.device !== null) tell(now);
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
      current = null;
      wake();
      if (!stopped) onReset();
      await looking;
    }
  };
  void (async () => {
    while (!stopped) {
      const state = await look();
      if (stopped) return;
      if (state.device === null) {
        tell(state);
      } else {
        const began = Date.now();
        try {
          await hear(state, state.device);
          // Ended at once: do not spin.
          if (Date.now() - began >= lookMs) continue;
        } catch (e) {
          tell({ ...state, device: null, error: String(e) });
        }
      }
      if (!stopped) await pause();
    }
  })();
  return () => {
    stopped = true;
    wake();
    if (current !== null) close(current);
  };
}
