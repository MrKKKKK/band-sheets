/**
 * The performance panel in a second window (D5-3c, #231; canvas
 * 「ICE デスクトップUI案」 › Popout): the `popout_*` commands of the Tauri
 * shell (`apps/desktop/src/popout.rs`) and the messages the two windows
 * send each other over a `BroadcastChannel` (same origin, so no command
 * carries them).
 *
 * The main window (`WorkspaceFrame`, the host) keeps the engine, the song's
 * sync and the MIDI poll; the panel (`screens/PopoutScreen`, `#/popout`)
 * shows what the host sends and asks it to seek.
 */
import type { MidiAction } from '../midi/midi';
import type { EngineSection } from '../engine/songParts';
import type { SetPlayContext } from '../setPlay';
import type { DesktopInvoke } from '../sync/desktopSync';

export const POPOUT_HASH = '#/popout';
export const POPOUT_CHANNEL = 'band-sheets:popout';

export interface PopoutCommands {
  /** Opens the window, or brings it to the front. */
  open(): Promise<void>;
  close(): Promise<void>;
  isOpen(): Promise<boolean>;
  /** 「常に手前」 as kept for this installation; whether it is full screen now. */
  settings(): Promise<{ onTop: boolean; fullscreen: boolean }>;
  setOnTop(on: boolean): Promise<void>;
  setFullscreen(on: boolean): Promise<void>;
}

export function desktopPopout(invoke: DesktopInvoke): PopoutCommands {
  const call = <T>(cmd: string, args?: Record<string, unknown>) =>
    invoke(`popout_${cmd}`, args) as Promise<T>;
  return {
    open: () => call('open'),
    close: () => call('close'),
    isOpen: () => call('is_open'),
    settings: () => call('settings'),
    setOnTop: (on) => call('set_on_top', { on }),
    setFullscreen: (on) => call('set_fullscreen', { on }),
  };
}

/** Where the host's transport is, as the panel shows it. */
export interface PopoutTransport {
  seconds: number;
  bpm: number;
  beats: number;
  playing: boolean;
  /** 「…が 5 秒後に始まります」: the setlist going on by itself; '' = not. */
  waiting?: string;
  /** What to know about the next song (`NextSongLine` `note`). */
  nextNote?: string;
  sections: EngineSection[];
  /** The section the playhead is in (-1 = none). */
  current: number;
  /** 0 … 1. */
  progress: number;
  key?: string;
  timeSig?: string;
}

/** A setlist as the panel shows it (D8-5). */
export interface PopoutSet {
  context: SetPlayContext;
  /** The line under the chart: 「次：…」 and what the pedal does. */
  next: string;
  pedal: string;
}

export type HostMessage =
  | {
      type: 'song';
      songId: string;
      title: string;
      text: string;
      /** The song plays as one of a setlist (D8-5). */
      set?: PopoutSet;
    }
  | { type: 'transport'; transport: PopoutTransport }
  /** A viewer action from a MIDI control (the host runs the one poll). */
  | { type: 'viewer'; action: MidiAction };

export type PanelMessage =
  /** The panel opened (or reloaded): send me the song and the transport. */
  | { type: 'hello' }
  | { type: 'seek'; tick: number }
  /** To the setlist's `at`-th song (D8-5). */
  | { type: 'go'; at: number }
  /** The panel is going away. */
  | { type: 'bye' };

export interface PopoutChannel<Send, Receive> {
  post(message: Send): void;
  /** Returns the unsubscribe. */
  listen(listener: (message: Receive) => void): () => void;
  close(): void;
}

/** A `BroadcastChannel` (tests pass their own). */
export type ChannelFactory = (name: string) => {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', l: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', l: (e: MessageEvent) => void): void;
  close(): void;
};

export const browserChannel: ChannelFactory = (name) =>
  new BroadcastChannel(name);

export function openChannel<Send, Receive>(
  name: string,
  isReceive: (m: unknown) => m is Receive,
  factory: ChannelFactory,
): PopoutChannel<Send, Receive> {
  const channel = factory(name);
  return {
    post: (message) => channel.postMessage(message),
    listen(listener) {
      const onMessage = (e: MessageEvent) => {
        if (isReceive(e.data)) listener(e.data);
      };
      channel.addEventListener('message', onMessage);
      return () => channel.removeEventListener('message', onMessage);
    },
    close: () => channel.close(),
  };
}

export const typeOf = (m: unknown): unknown =>
  typeof m === 'object' && m !== null ? (m as { type?: unknown }).type : null;

export function isHostMessage(m: unknown): m is HostMessage {
  const type = typeOf(m);
  return type === 'song' || type === 'transport' || type === 'viewer';
}

export function isPanelMessage(m: unknown): m is PanelMessage {
  const type = typeOf(m);
  if (type === 'seek') {
    const tick = (m as { tick?: unknown }).tick;
    return typeof tick === 'number' && Number.isFinite(tick) && tick >= 0;
  }
  if (type === 'go') {
    const at = (m as { at?: unknown }).at;
    return typeof at === 'number' && Number.isInteger(at) && at >= 1;
  }
  return type === 'hello' || type === 'bye';
}

/** The main window's end. */
export function hostChannel(factory: ChannelFactory = browserChannel) {
  return openChannel<HostMessage, PanelMessage>(
    POPOUT_CHANNEL,
    isPanelMessage,
    factory,
  );
}

/** The panel's end. */
export function panelChannel(factory: ChannelFactory = browserChannel) {
  return openChannel<PanelMessage, HostMessage>(
    POPOUT_CHANNEL,
    isHostMessage,
    factory,
  );
}
