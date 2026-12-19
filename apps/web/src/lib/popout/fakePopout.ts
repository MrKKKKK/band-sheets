/**
 * The popout commands and a `BroadcastChannel` in memory, for tests and
 * stories (D5-3c).
 */
import type { ChannelFactory, PopoutCommands } from './popout';

export interface FakePopout extends PopoutCommands {
  opened: boolean;
  onTop: boolean;
  fullscreen: boolean;
  /** The window was closed from outside (its ×). */
  closeFromOutside(): void;
}

export function createFakePopout(): FakePopout {
  const fake: FakePopout = {
    opened: false,
    onTop: false,
    fullscreen: false,
    open: async () => {
      fake.opened = true;
    },
    close: async () => {
      fake.opened = false;
      fake.fullscreen = false;
    },
    isOpen: async () => fake.opened,
    settings: async () => ({ onTop: fake.onTop, fullscreen: fake.fullscreen }),
    setOnTop: async (on) => {
      fake.onTop = on;
    },
    setFullscreen: async (on) => {
      if (!fake.opened) throw new Error('演奏パネルの窓が開いていません');
      fake.fullscreen = on;
    },
    closeFromOutside: () => {
      fake.opened = false;
    },
  };
  return fake;
}

/**
 * Channels that reach each other like `BroadcastChannel`s of one origin
 * (never the sender itself), delivered on a microtask.
 */
export function createFakeChannels(): ChannelFactory {
  type L = (e: MessageEvent) => void;
  const all = new Set<{ name: string; listeners: Set<L>; open: boolean }>();
  return (name) => {
    const me = { name, listeners: new Set<L>(), open: true };
    all.add(me);
    return {
      postMessage(message) {
        const data = structuredClone(message);
        for (const other of all) {
          if (other === me || other.name !== name) continue;
          queueMicrotask(() => {
            if (!other.open) return;
            for (const l of [...other.listeners])
              l(new MessageEvent('message', { data }));
          });
        }
      },
      addEventListener: (_type, l) => me.listeners.add(l),
      removeEventListener: (_type, l) => me.listeners.delete(l),
      close() {
        me.open = false;
        all.delete(me);
      },
    };
  };
}
