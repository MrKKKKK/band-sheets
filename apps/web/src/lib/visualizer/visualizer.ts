/**
 * The MIDI visualizer's window (#315, docs/midi-visualizer-design.md): the
 * commands of the Tauri shell it uses (`apps/desktop/src/visualizer.rs`, and
 * `midi_inputs` / `midi_play_*` in `midi.rs`) and what an instrument played
 * (the JSON of `band_sheets_core::play::Played`).
 */
import type { MidiDevices } from '../midi/midi';
import type { DesktopInvoke } from '../sync/desktopSync';

export const VISUALIZER_HASH = '#/visualizer';

export type Pad =
  | 'kick'
  | 'snare'
  | 'tom1'
  | 'tom2'
  | 'tom3'
  | 'hiHat'
  | 'crash1'
  | 'crash2'
  | 'ride'
  | 'splash'
  | 'china';

/** Where on the pad. */
export type Zone =
  'head' | 'rim' | 'sideStick' | 'bow' | 'edge' | 'cup' | 'foot';

/** `open` is 0 (closed) – 1 (open). */
export type Played =
  | {
      type: 'hit';
      /** None: the kit does not know this note. */
      pad?: Pad;
      zone?: Zone;
      velocity: number;
      note: number;
      open?: number;
      /** This is what the pad's last hit really was. */
      replaces?: boolean;
    }
  | { type: 'pedal'; open: number }
  | { type: 'choke'; pad: Pad }
  | { type: 'noteOn'; key: number; velocity: number }
  | { type: 'noteOff'; key: number }
  | { type: 'sustain'; depth: number };

/** `at` = µs of the app's clock. */
export type PlayedEvent = Played & { seq: number; at: number };

export interface Heard {
  /** Listening ended: open again. */
  closed: boolean;
  events: PlayedEvent[];
}

/** What a note is; without a pad it is ignored. */
export interface KitChange {
  note: number;
  pad?: Pad;
  /** None: the pad's usual one. */
  zone?: Zone;
}

export interface KitView {
  /** Every note the kit knows, by number. */
  notes: KitChange[];
  /** What was changed on this PC. */
  changes: KitChange[];
}

export type PlayedAs = 'drums' | 'keys';

export interface VisualizerCommands {
  settings(): Promise<{ onTop: boolean; fullscreen: boolean }>;
  setOnTop(on: boolean): Promise<void>;
  setFullscreen(on: boolean): Promise<void>;
  /** The input ports there are now (one plugged in since is opened). */
  inputs(): Promise<MidiDevices>;
  /** Listens to one port; answers the number `next` asks with. */
  open(device: string, playedAs: PlayedAs): Promise<number>;
  /** What came after the event `after` (long poll, ≤ 20 s). */
  next(listen: number, after: number): Promise<Heard>;
  /** What the notes of an instrument are. */
  kit(device: string): Promise<KitView>;
  /** `changes` are all of the instrument's from now on. */
  setKit(device: string, changes: readonly KitChange[]): Promise<KitView>;
  /** Ends that listening (not one begun since). */
  close(listen: number): Promise<void>;
}

export function desktopVisualizer(invoke: DesktopInvoke): VisualizerCommands {
  const call = <T>(cmd: string, args?: Record<string, unknown>) =>
    invoke(cmd, args) as Promise<T>;
  return {
    settings: () => call('visualizer_settings'),
    setOnTop: (on) => call('visualizer_set_on_top', { on }),
    setFullscreen: (on) => call('visualizer_set_fullscreen', { on }),
    inputs: () => call('midi_inputs'),
    open: (device, playedAs) => call('midi_play_open', { device, playedAs }),
    next: (listen, after) => call('midi_play_next', { listen, after }),
    kit: (device) => call('midi_kit', { device }),
    setKit: (device, changes) => call('midi_set_kit', { device, changes }),
    close: (listen) => call('midi_play_close', { listen }),
  };
}

/** Opens the visualizer's window, or brings it to the front (main window). */
export type OpenVisualizer = () => Promise<void>;

export function desktopOpenVisualizer(invoke: DesktopInvoke): OpenVisualizer {
  return () => invoke('visualizer_open') as Promise<void>;
}

/**
 * Ctrl+Shift+V opens the visualizer, except where text is typed: there it
 * pastes without formatting.
 */
export function isVisualizerKey(e: {
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
  target: EventTarget | null;
}): boolean {
  if (e.code !== 'KeyV' || !e.ctrlKey || !e.shiftKey) return false;
  if (e.altKey || e.metaKey || e.repeat) return false;
  return !(
    e.target instanceof Element &&
    e.target.closest('input, textarea, select, [contenteditable]')
  );
}
