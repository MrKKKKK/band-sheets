/** The visualizer's commands in memory, for tests and stories (#315). */
import type { Heard, Played, VisualizerCommands } from './visualizer';

export interface FakeVisualizer extends VisualizerCommands {
  ports: string[];
  /** The port listened to now. */
  listening: string | null;
  onTop: boolean;
  fullscreen: boolean;
  play(...played: Played[]): void;
  /** Ends the listening, as when the port goes away. */
  end(): void;
}

export function createFakeVisualizer(ports: string[]): FakeVisualizer {
  let begun = 0;
  let seq = 0;
  let waiting: ((heard: Heard) => void) | null = null;
  let events: Heard['events'] = [];
  const answer = (heard: Heard) => {
    waiting?.(heard);
    waiting = null;
  };
  const fake: FakeVisualizer = {
    ports,
    listening: null,
    onTop: false,
    fullscreen: false,
    settings: async () => ({ onTop: fake.onTop, fullscreen: fake.fullscreen }),
    setOnTop: async (on) => {
      fake.onTop = on;
    },
    setFullscreen: async (on) => {
      fake.fullscreen = on;
    },
    inputs: async () => {
      if (fake.listening && !fake.ports.includes(fake.listening)) fake.end();
      return { inputs: [...fake.ports] };
    },
    open: async (device) => {
      if (!fake.ports.includes(device)) throw new Error(`no port ${device}`);
      fake.end();
      fake.listening = device;
      events = [];
      seq = 0;
      return ++begun;
    },
    next: (listen, after) =>
      new Promise((resolve) => {
        if (listen !== begun || !fake.listening) {
          resolve({ closed: true, events: [] });
          return;
        }
        waiting = resolve;
        events = events.filter((e) => e.seq > after);
        if (events.length > 0) answer({ closed: false, events: [...events] });
      }),
    close: async (listen) => {
      if (listen === begun) fake.end();
    },
    play: (...played) => {
      if (!fake.listening) return;
      // The app's clock is not the page's.
      const at = Math.round((performance.now() + 5000) * 1000);
      for (const p of played) events.push({ ...p, seq: ++seq, at });
      answer({ closed: false, events: [...events] });
    },
    end: () => {
      fake.listening = null;
      answer({ closed: true, events: [] });
    },
  };
  return fake;
}
