/**
 * The MIDI clip that is open in the piano roll (D11, #340, docs/midi-design.md
 * §3), without React: one queue of commands, and its file. The file is made
 * `SAVE_MIDI_MS` after the first change, on `save` (Ctrl+S, the roll losing
 * the focus, a recording about to begin) and on `close`; the clip's line then
 * names it as one edit of the song's text. An app that dies before that gives
 * the clip back when it is opened again (the desktop's draft).
 */
import { parseSong } from '../parseSong';
import { clipLine, replaceLines, type TimelineClip } from '../timeline';
import type { SongTextSource } from './songText';
import type { MidiEdit, MidiEditCommands, MidiEditView } from './midiEdit';

export const SAVE_MIDI_MS = 10_000;
/** A clip whose file has not come is asked for again. */
export const MIDI_FILE_EVERY_MS = 5_000;

export interface MidiEditorState {
  /** The clip's id in the song. */
  clip: string;
  /** null = not open yet (`waiting`: its file has not come; `error`: it cannot be read). */
  view: MidiEditView | null;
  waiting: boolean;
  error: string;
  /** The last save failed: closing again leaves it as it is on this PC. */
  saveError: string;
  /** Another version of the clip came in while this one had changes. */
  replaced: boolean;
}

export interface MidiEditor {
  get(): MidiEditorState | null;
  subscribe(listener: () => void): () => void;
  open(clip: string): Promise<void>;
  /** null = not done (`onError` says why); the view otherwise. */
  change(change: MidiEdit): Promise<MidiEditView>;
  /** False when what was changed could not be written. */
  save(): Promise<boolean>;
  /** The same for a recording that is about to begin. */
  settle(): Promise<boolean>;
  /** False when it stays open, as it could not be saved. */
  close(): Promise<boolean>;
  dispose(): void;
}

/** The clip in the song's text, with the kit of its track. */
function clipIn(
  text: string | null,
  id: string,
): { clip: TimelineClip; kit?: string } | null {
  const timeline = text === null ? null : parseSong(text).timeline;
  const clip = timeline?.clips.find((c) => c.id === id && !c.duplicate);
  if (!clip) return null;
  const track = timeline?.tracks.find(
    (x) => x.id === clip.track && !x.duplicate,
  );
  return { clip, kit: track?.sound === 'drums' ? track.kit : undefined };
}

export function createMidiEditor({
  commands,
  songText,
  song,
  recording,
}: {
  commands: MidiEditCommands;
  songText: SongTextSource;
  song: string;
  /** While a take runs nothing is written into the song. */
  recording(): boolean;
}): MidiEditor {
  let state: MidiEditorState | null = null;
  let gone = false;
  /** The clip as it was opened last, as JSON; its file. */
  let asked = '';
  let blob = '';
  let queue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: MidiEditorState | null) => {
    state = next;
    for (const l of [...listeners]) l();
  };
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };
  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const later = (work: () => unknown, ms: number) => {
    timer ??= setTimeout(() => {
      timer = null;
      void work();
    }, ms);
  };

  const wantedOf = (id: string) => {
    const found = clipIn(songText.get(), id);
    if (!found) return null;
    const { clip, kit } = found;
    return {
      song,
      clip: id,
      blob: clip.blob,
      in: clip.in ?? 0,
      len: clip.len ?? 0,
      ...(kit ? { kit } : {}),
    };
  };
  /** Opens it as its line says now (again: its range changed). */
  const openNow = async (id: string) => {
    const wanted = wantedOf(id);
    if (gone || state?.clip !== id) return;
    if (!wanted) {
      // Its line is gone: what was changed stays on this PC.
      const edit = state.view?.edit;
      stopTimer();
      set(null);
      if (edit !== undefined) await commands.close(edit).catch(() => {});
      return;
    }
    // Also while the other file has not come yet.
    const replaced =
      (Boolean(state.view?.unsaved) && wanted.blob !== blob) ||
      (state.view === null && state.replaced);
    asked = JSON.stringify(wanted);
    blob = wanted.blob;
    // A save that waited was the last file's.
    stopTimer();
    const empty = { clip: id, saveError: '', replaced };
    try {
      const view = await commands.open(wanted);
      if (gone && 'edit' in view)
        await commands.close(view.edit).catch(() => {});
      if (gone || state?.clip !== id) return;
      if ('waiting' in view) {
        set({ ...empty, view: null, waiting: true, error: '' });
        later(() => run(() => openNow(id)), MIDI_FILE_EVERY_MS);
        return;
      }
      set({ ...empty, view, waiting: false, error: '' });
      if (view.unsaved) later(save, SAVE_MIDI_MS);
    } catch (e) {
      if (gone || state?.clip !== id) return;
      set({ ...empty, view: null, waiting: false, error: String(e) });
    }
  };

  const saveNow = async (settling = false): Promise<boolean> => {
    const now = state;
    if (gone || !now?.view?.unsaved) return true;
    if (recording() && !settling) {
      later(save, SAVE_MIDI_MS);
      return false;
    }
    stopTimer();
    const { edit } = now.view;
    const before = { blob, asked };
    try {
      const file = await commands.save(edit);
      if (gone) return false;
      let written = false;
      blob = file.blob;
      asked = JSON.stringify({ ...JSON.parse(asked), blob });
      songText.edit((text) => {
        const clip = clipIn(text, now.clip)?.clip;
        if (clip?.blob !== before.blob) return text;
        const next =
          clip.blob === file.blob
            ? text
            : replaceLines(text, [
                [clip.line, clipLine({ ...clip, blob: file.blob })],
              ]);
        written = next !== null;
        return next ?? text;
      });
      if (!written) {
        ({ blob, asked } = before);
        throw new Error('the clip is not in the song');
      }
      const view = await commands.saved(edit, file.blob);
      if (!gone && state?.clip === now.clip)
        set({ ...state, view, saveError: '' });
      return true;
    } catch (e) {
      if (!gone && state?.clip === now.clip) {
        set({ ...state, saveError: String(e) });
        later(save, SAVE_MIDI_MS);
      }
      return false;
    }
  };
  const save = () => run(() => saveNow());
  const closeNow = async (): Promise<boolean> => {
    const failed = Boolean(state?.saveError);
    if (!(await saveNow()) && !failed) return false;
    const edit = state?.view?.edit;
    stopTimer();
    set(null);
    if (edit !== undefined) await commands.close(edit).catch(() => {});
    return true;
  };

  const unsubscribe = songText.subscribe(() => {
    if (!state || JSON.stringify(wantedOf(state.clip)) === asked) return;
    const id = state.clip;
    void run(async () => {
      if (JSON.stringify(wantedOf(id)) !== asked) await openNow(id);
    });
  });

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: (clip) =>
      run(async () => {
        if (gone || (state?.clip === clip && !state.error)) return;
        if (state && !(await closeNow())) return;
        set({
          clip,
          view: null,
          waiting: false,
          error: '',
          saveError: '',
          replaced: false,
        });
        await openNow(clip);
      }),
    change: (change) =>
      run(async () => {
        if (gone || !state?.view) throw new Error('the clip is not open');
        const view = await commands.change(state.view.edit, change);
        if (!gone && state) {
          set({ ...state, view, replaced: false });
          if (view.unsaved) later(save, SAVE_MIDI_MS);
        }
        return view;
      }),
    save,
    settle: () => run(() => saveNow(true)),
    close: () => run(closeNow),
    dispose: () => {
      gone = true;
      stopTimer();
      unsubscribe();
      const edit = state?.view?.edit;
      state = null;
      if (edit !== undefined)
        void run(() => commands.close(edit).catch(() => {}));
    },
  };
}
