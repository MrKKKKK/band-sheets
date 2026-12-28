/** The visualizer's commands in memory, for tests and stories (#315). */
import { ZONES } from './kit';
import type {
  Heard,
  KitChange,
  Played,
  VisualizerCommands,
} from './visualizer';

/** Some of a kit's notes. */
const KIT: KitChange[] = [
  { note: 36, pad: 'kick', zone: 'head' },
  { note: 38, pad: 'snare', zone: 'head' },
  { note: 43, pad: 'tom3', zone: 'head' },
];

export interface FakeVisualizer extends VisualizerCommands {
  ports: string[];
  /** The port listened to now. */
  listening: string | null;
  onTop: boolean;
  fullscreen: boolean;
  /** The changed notes, by port. */
  changes: Record<string, KitChange[]>;
  /** A hit of a note that was changed is read as that. */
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
  const view = (device: string) => {
    const changes = fake.changes[device] ?? [];
    const same = KIT.filter((n) => !changes.some((c) => c.note === n.note));
    const notes = [...same, ...changes].sort((a, b) => a.note - b.note);
    return { notes, changes };
  };
  const fake: FakeVisualizer = {
    ports,
    changes: {},
    kit: async (device) => view(device),
    setKit: async (device, changes) => {
      fake.changes[device] = changes.map((c) =>
        c.pad ? { ...c, zone: c.zone ?? ZONES[c.pad][0] } : c,
      );
      return view(device);
    },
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
      const changes = fake.changes[fake.listening] ?? [];
      for (const p of played) {
        const c =
          p.type === 'hit' ? changes.find((n) => n.note === p.note) : undefined;
        if (c && !c.pad) continue;
        events.push({ ...p, ...c, seq: ++seq, at });
      }
      answer({ closed: false, events: [...events] });
    },
    end: () => {
      fake.listening = null;
      answer({ closed: true, events: [] });
    },
  };
  return fake;
}
