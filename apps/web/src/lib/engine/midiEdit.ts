/**
 * The desktop's open MIDI clips (D11, #340, docs/midi-design.md §3): the
 * notes are there, the page sends one `MidiEdit` per action and draws what
 * comes back.
 */
import type { DesktopInvoke } from '../sync/desktopSync';
import type { KitChange, KitView } from '../visualizer/visualizer';

/** `[id, at, len, key, velocity]`: ticks of the file; the id lasts while the clip is open. */
export type EditedNote = readonly [number, number, number, number, number];

export interface MidiEditView {
  edit: number;
  /** Counts every change. */
  rev: number;
  notes: readonly EditedNote[];
  /** How open (0–1) the hi-hat is at each of its hits: `[id, opening]`. */
  open: readonly (readonly [number, number])[];
  /** The ids of the notes the last change made. */
  made: readonly number[];
  undo: boolean;
  redo: boolean;
  /** Not in a file of the song yet. */
  unsaved: boolean;
  /** It goes on from what an app that died had not saved. */
  recovered: boolean;
}

/** A clip as its line in the song says. */
export interface MidiEditClip {
  song: string;
  clip: string;
  blob: string;
  in: number;
  len: number;
  kit?: string;
}

/** One action = one step of undo (the core's `midi_edit::Edit`). */
export type MidiEdit =
  | {
      op: 'add';
      notes: { at: number; len: number; key: number; velocity: number }[];
    }
  | { op: 'remove'; ids: number[] }
  | { op: 'move' | 'duplicate'; ids: number[]; ticks: number; keys: number }
  | { op: 'stretch'; ids: number[]; start: number; end: number }
  /** Hits onto other pads' keys, all of them `ticks` on. */
  | { op: 'keys'; values: [id: number, key: number][]; ticks: number }
  /** How open the hi-hat is, 0–1. */
  | { op: 'opening'; values: [id: number, open: number][] }
  | { op: 'velocity'; values: [id: number, velocity: number][] }
  | {
      op: 'quantize';
      /** Empty = every note of the clip. */
      ids: number[];
      /** Ticks from line to line. */
      grid: number;
      /** How far towards its line a note goes (%). */
      strength: number;
      /** Where the second line of a pair is (50–75 % of it). */
      swing: number;
      /** Where the song's bars begin, in the file's ticks. */
      bars: number[];
    }
  | { op: 'undo' | 'redo' };

/** What a drum track's notes are. */
export interface TrackKit extends KitView {
  /** For the track's line (`kit:`). */
  text: string;
  /** The notes that say themselves how open the hi-hat is: `[note, 0–1]`. */
  openings: readonly (readonly [number, number])[];
}

export interface MidiEditCommands {
  /** Reads a track's `kit:`; `changes`, when given, are all of its from now on. */
  kit(text: string, changes?: readonly KitChange[]): Promise<TrackKit>;
  /** The same clip with the same file is the one already open. */
  open(clip: MidiEditClip): Promise<MidiEditView | { waiting: true }>;
  change(edit: number, change: MidiEdit): Promise<MidiEditView>;
  /** Stores a file; `saved` once the song's line names it. */
  save(edit: number): Promise<{ blob: string; rev: number }>;
  saved(edit: number, blob: string): Promise<MidiEditView>;
  /** What was not saved stays on this PC, unless `discard`. */
  close(edit: number, discard?: boolean): Promise<unknown>;
}

export function desktopMidiEdit(invoke: DesktopInvoke): MidiEditCommands {
  return {
    kit: (text, changes) =>
      invoke('midi_track_kit', { text, changes }) as Promise<TrackKit>,
    open: (clip) =>
      invoke('midi_edit_open', { clip }) as ReturnType<
        MidiEditCommands['open']
      >,
    change: (edit, change) =>
      invoke('midi_edit_change', { edit, change }) as Promise<MidiEditView>,
    save: (edit) =>
      invoke('midi_edit_save', { edit }) as ReturnType<
        MidiEditCommands['save']
      >,
    saved: (edit, blob) =>
      invoke('midi_edit_saved', { edit, blob }) as Promise<MidiEditView>,
    close: (edit, discard) => invoke('midi_edit_close', { edit, discard }),
  };
}
