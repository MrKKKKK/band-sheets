/**
 * MIDI controls on the desktop (#217, D2): the `midi_*` commands of the
 * Tauri shell (`apps/desktop/src/midi.rs`) and the words the settings page
 * shows. The JSON mirrors `band_sheets_core::midi`.
 */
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

/** The viewer's actions a control can be mapped to (`midi::ACTIONS`). */
export type MidiAction = 'viewer.next' | 'viewer.prev' | 'viewer.togglePlay';

export const MIDI_ACTIONS: readonly { id: MidiAction; label: string }[] = [
  { id: 'viewer.next', label: '次へ（譜めくり・スクロール）' },
  { id: 'viewer.prev', label: '前へ' },
  { id: 'viewer.togglePlay', label: '自動スクロールの再生・一時停止' },
];

export function isMidiAction(action: string): action is MidiAction {
  return MIDI_ACTIONS.some((a) => a.id === action);
}

export interface MidiCommands {
  /** Opens every input port again (「機器を探す」) and lists them. */
  devices(): Promise<MidiDevices>;
  mappings(): Promise<MidiMappings>;
  /** Waits (≤ 60 s) for a control to move and maps the action to it; null = nothing moved or cancelled. */
  learn(action: MidiAction): Promise<MidiMapping | null>;
  cancelLearn(): Promise<void>;
  clear(action: MidiAction): Promise<MidiMappings>;
  /** The next mapped press, or null after ≤ 20 s without one. */
  nextAction(): Promise<string | null>;
}

export function desktopMidi(invoke: DesktopInvoke): MidiCommands {
  const call = <T>(cmd: string, args?: Record<string, unknown>) =>
    invoke(`midi_${cmd}`, args) as Promise<T>;
  return {
    devices: () => call('devices'),
    mappings: () => call('mappings'),
    learn: (action) => call('learn', { action }),
    cancelLearn: () => call('learn_cancel'),
    clear: (action) => call('clear', { action }),
    nextAction: () => call('next_action'),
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
