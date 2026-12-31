/**
 * MIDI controls on the desktop (#217, D2): the `midi_*` commands of the
 * Tauri shell (`apps/desktop/src/midi.rs`) and the words the settings page
 * shows. The JSON mirrors `band_sheets_core::midi`.
 */
import type { MessageKey } from '../i18n/i18n';
import type { WantedMidi } from '../engine/takes';
import type { DesktopInvoke } from '../sync/desktopSync';

export type TriggerKind = 'note' | 'cc' | 'program';

export interface MidiTrigger {
  kind: TriggerKind;
  /** Note, controller or program number, 0–127. */
  number: number;
  /** 1–16. */
  channel: number;
}

export interface MidiMapping {
  action: string;
  trigger: MidiTrigger;
  /** The input port it was learned on; absent = any port. */
  device?: string;
}

export interface MidiMappings {
  version: number;
  mappings: MidiMapping[];
}

export interface MidiDevices {
  inputs: string[];
  error?: string;
}

/** The viewer's actions (they also work in the session mode's viewer). */
export type ViewerMidiAction =
  'viewer.next' | 'viewer.prev' | 'viewer.togglePlay';

/**
 * The session mode's actions (D5-3b, #231): a mute toggles every part of
 * that instrument, so one control works in every song.
 */
export type SessionMidiAction =
  | 'session.mute.drums'
  | 'session.mute.bass'
  | 'session.mute.chords'
  | 'session.mute.lead'
  | 'session.click'
  | 'session.scene.withoutMine'
  | 'session.scene.rhythm'
  | 'session.scene.lead'
  | 'session.scene.all'
  | 'session.nextSection'
  | 'session.prevSection'
  | SetMidiAction;

/** Moving through a setlist's songs (D8-5, #240). */
export type SetMidiAction = 'session.nextSong' | 'session.prevSong';

/** Push to talk (D8-4, #283): open while its control is held. */
export const TALK_ACTION = 'session.talk';

/** An action a control can be mapped to (the core's `midi::ACTIONS`). */
export type MidiAction =
  ViewerMidiAction | SessionMidiAction | typeof TALK_ACTION;

/**
 * What the control did. `up` comes only for the talk action; `toggle` is a
 * press without a release (a program change).
 */
export type MidiPhase = 'down' | 'up' | 'toggle';

export interface MidiPress {
  action: string;
  phase: MidiPhase;
}

/** Where an action works: the settings page's tabs (canvas SetMidi). */
export type MidiActionGroup = 'session' | 'all';

export const MIDI_ACTIONS: readonly {
  id: MidiAction;
  label: MessageKey;
  group: MidiActionGroup;
}[] = [
  {
    id: 'session.mute.drums',
    label: 'midi.action.muteDrums',
    group: 'session',
  },
  { id: 'session.mute.bass', label: 'midi.action.muteBass', group: 'session' },
  {
    id: 'session.mute.chords',
    label: 'midi.action.muteChords',
    group: 'session',
  },
  { id: 'session.mute.lead', label: 'midi.action.muteLead', group: 'session' },
  { id: 'session.click', label: 'midi.action.click', group: 'session' },
  {
    id: 'session.scene.withoutMine',
    label: 'midi.action.sceneWithoutMine',
    group: 'session',
  },
  {
    id: 'session.scene.rhythm',
    label: 'midi.action.sceneRhythm',
    group: 'session',
  },
  {
    id: 'session.scene.lead',
    label: 'midi.action.sceneLead',
    group: 'session',
  },
  { id: 'session.scene.all', label: 'midi.action.sceneAll', group: 'session' },
  { id: TALK_ACTION, label: 'midi.action.talk', group: 'session' },
  {
    id: 'session.nextSection',
    label: 'midi.action.nextSection',
    group: 'session',
  },
  {
    id: 'session.prevSection',
    label: 'midi.action.prevSection',
    group: 'session',
  },
  { id: 'session.nextSong', label: 'midi.action.nextSong', group: 'session' },
  { id: 'session.prevSong', label: 'midi.action.prevSong', group: 'session' },
  { id: 'viewer.next', label: 'midi.action.viewerNext', group: 'all' },
  { id: 'viewer.prev', label: 'midi.action.viewerPrev', group: 'all' },
  {
    id: 'viewer.togglePlay',
    label: 'midi.action.viewerTogglePlay',
    group: 'all',
  },
];

export function isMidiAction(action: string): action is MidiAction {
  return MIDI_ACTIONS.some((a) => a.id === action);
}

export function isViewerAction(action: string): action is ViewerMidiAction {
  return isMidiAction(action) && action.startsWith('viewer.');
}

/** The ones a press runs once; push to talk is its own (`useSyncroom`). */
export function isSessionAction(action: string): action is SessionMidiAction {
  return (
    isMidiAction(action) &&
    action.startsWith('session.') &&
    action !== TALK_ACTION
  );
}

/** 次 / 前の曲 (the frame's own: `runSessionAction` knows one song). */
export function isSetAction(action: string): action is SetMidiAction {
  return action === 'session.nextSong' || action === 'session.prevSong';
}

export interface MidiCommands {
  /** Opens every input port again (「機器を探す」) and lists them. */
  devices(): Promise<MidiDevices>;
  /** The ports there are now; the ones open already stay as they are. */
  inputs(): Promise<MidiDevices>;
  mappings(): Promise<MidiMappings>;
  /** Waits (≤ 60 s) for a control to move and maps the action to it; null = nothing moved or cancelled. */
  learn(action: MidiAction): Promise<MidiMapping | null>;
  cancelLearn(): Promise<void>;
  clear(action: MidiAction): Promise<MidiMappings>;
  /** The next mapped press (or release), or null after ≤ 20 s without one. */
  nextAction(): Promise<MidiPress | null>;
  /**
   * The MIDI tracks that sound in ICE while played, all of them each time
   * (D11); the engine has their `midi.set`.
   */
  monitor(tracks: readonly WantedMidi[]): Promise<void>;
}

export function desktopMidi(invoke: DesktopInvoke): MidiCommands {
  const call = <T>(cmd: string, args?: Record<string, unknown>) =>
    invoke(`midi_${cmd}`, args) as Promise<T>;
  return {
    devices: () => call('devices'),
    inputs: () => call('inputs'),
    mappings: () => call('mappings'),
    learn: (action) => call('learn', { action }),
    cancelLearn: () => call('learn_cancel'),
    clear: (action) => call('clear', { action }),
    nextAction: () => call('next_action'),
    monitor: (tracks) => call('monitor', { tracks }),
  };
}

const NOTE_NAMES = [
  'C',
  'C#',
  'D',
  'D#',
  'E',
  'F',
  'F#',
  'G',
  'G#',
  'A',
  'A#',
  'B',
];

/** 「CC 64 · ch1」 / 「ノート C3（60） · ch10」 / 「プログラム 5 · ch1」 (C3 = 60). */
export function triggerLabel(t: MidiTrigger): string {
  const ch = `ch${t.channel}`;
  if (t.kind === 'cc') return `CC ${t.number} · ${ch}`;
  if (t.kind === 'program') return `プログラム ${t.number} · ${ch}`;
  const name = `${NOTE_NAMES[t.number % 12]}${Math.floor(t.number / 12) - 2}`;
  return `ノート ${name}（${t.number}） · ${ch}`;
}
