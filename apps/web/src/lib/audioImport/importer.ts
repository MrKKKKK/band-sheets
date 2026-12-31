/**
 * An open song's imports (D12, docs/import-design.md §2–§3): reads the files
 * a batch at a time, stores the good ones together and writes them into the
 * song as one edit. No React: `hooks/useAudioImport` shows its state, and
 * the arrange view draws it.
 *
 * - `job` = the batch being read, waiting for a recording to end, or stored.
 * - `rows` = how the files went. A damaged one stays (`asking`) until the
 *   person says 「それでも置く」 or 「やめる」, over the next imports, too.
 * - Nothing is written while a take is being recorded.
 */
import type { SongTextSource } from '../engine/songText';
import type { BarBeat } from '../timeline';
import type {
  ImportBatch,
  ImportCommands,
  ImportFile,
  ImportInfo,
  TooMuch,
} from './audioImport';
import { parseSong } from '../parseSong';
import { songToEngine } from '../engine/songParts';
import {
  limitOf,
  placeImports,
  replaceMidi,
  sortByName,
  tempoDiffers,
  type ImportLimit,
  type PlacedClip,
  type PlacedImport,
} from './place';

export interface ImportTarget {
  /** The audio track dropped on (one file); null = a new track each. */
  track: string | null;
  place: BarBeat;
}

/** What a MIDI file became in the song. */
export interface MidiRow {
  clips: readonly PlacedClip[];
  /** The song's tempo then, when the file's is another. */
  songTempo: number | null;
  /** By the song's bars, or by the file's seconds. */
  as: 'beats' | 'seconds';
  /** It is being changed from one to the other. */
  busy: boolean;
}

export interface ImportRow {
  key: string;
  batch: number;
  id: number;
  name: string;
  target: ImportTarget;
  state: 'asking' | 'placing' | 'placed' | 'failed';
  info?: ImportInfo;
  midi?: MidiRow;
  /** The desktop's reason, or `notWritten`. */
  reason?: string;
  message?: string;
}

export interface ImportJob {
  batch: number;
  target: ImportTarget;
  files: ImportFile[];
  phase: 'reading' | 'recording' | 'storing';
  /** Its frames are drawn (not for what is over at once). */
  shown: boolean;
}

export type ImportNotice =
  | ({ kind: 'memory'; count: number } & TooMuch)
  | { kind: 'limit'; limit: ImportLimit }
  | { kind: 'folder' }
  | { kind: 'noRoot' }
  | { kind: 'failed'; error: string }
  /** Another song was opened while `title`'s files were read. */
  | { kind: 'left'; title: string; count: number };

export interface ImportState {
  job: ImportJob | null;
  rows: readonly ImportRow[];
  /** The band's undo: puts back what the imports wrote. */
  canUndo: boolean;
  notice: ImportNotice | null;
  /** The results (or the notice's details) are open. */
  open: boolean;
}

/** How often a batch being read is asked about. */
export const STATUS_EVERY_MS = 80;
/** What is over sooner shows no frames; frames shown stay this long. */
export const SHOW_AFTER_MS = 300;
export const SHOW_LEAST_MS = 600;

export interface ImporterDeps {
  commands: ImportCommands;
  songText: SongTextSource;
  /** The engine has the song's clips (their memory is counted). */
  prepare(): Promise<void>;
  recording(): boolean;
  /** A track's name for a file without one. */
  unnamed(): string;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

const IDLE: ImportState = {
  job: null,
  rows: [],
  canUndo: false,
  notice: null,
  open: false,
};

export type Importer = ReturnType<typeof createImporter>;

export function createImporter(deps: ImporterDeps) {
  const { commands, songText } = deps;
  const now = deps.now ?? (() => performance.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let state = IDLE;
  let gone = false;
  let undo: {
    before: string;
    after: string;
    /** The rows it wrote. */
    keys: readonly string[];
  } | null = null;
  const listeners = new Set<() => void>();
  // One batch is stored at a time (the clips' memory is checked before).
  let storing: Promise<unknown> = Promise.resolve();

  const get = () => state;
  const set = (change: Partial<ImportState>) => {
    if (gone) return;
    state = { ...state, ...change };
    for (const l of [...listeners]) l();
  };
  const setJob = (change: Partial<ImportJob>) => {
    if (state.job) set({ job: { ...state.job, ...change } });
  };
  const setRow = (key: string, change: Partial<ImportRow> | null) =>
    set({
      rows: state.rows.flatMap((r) =>
        r.key !== key ? [r] : change ? [{ ...r, ...change }] : [],
      ),
    });
  const forget = (batch: number) => {
    commands.discard(batch).catch(() => {});
  };
  /** The batch goes once none of its files waits for an answer. */
  const forgetAnswered = (batch: number) => {
    const open = (s: ImportRow['state']) => s === 'asking' || s === 'placing';
    if (!state.rows.some((r) => r.batch === batch && open(r.state)))
      forget(batch);
  };
  const recordingOver = async () => {
    while (!gone && deps.recording()) await sleep(STATUS_EVERY_MS);
  };

  const stopText = songText.subscribe(() => {
    const text = songText.get();
    if (undo && text !== undo.after) {
      undo = null;
      set({ canUndo: false });
    }
  });

  /** What the rows of the MIDI files say, by key. */
  const midiRows = new Map<string, MidiRow>();
  const songTempo = (text: string) => songToEngine(parseSong(text)).tempo;

  /** One edit with these files; a limit, or false when nothing took it. */
  const write = (
    files: readonly PlacedImport[],
    place: BarBeat,
    keys: readonly string[],
  ): true | false | ImportLimit => {
    type Out = ReturnType<typeof placeImports>;
    let out: Out = null;
    let before = '';
    // `stopText` would drop it on the change this makes.
    const last = undo;
    undo = null;
    const taken = songText.edit((text) => {
      before = text;
      out = placeImports(text, files, place, deps.unnamed());
      return out && 'text' in out ? out.text : text;
    });
    // TypeScript does not see the callback's assignment.
    const result = out as Out;
    if (!taken || !result || !('text' in result)) {
      undo = last;
      return taken && result && 'kind' in result ? result : false;
    }
    const tempo = songTempo(before);
    files.forEach(({ info }, i) => {
      if (info.midi)
        midiRows.set(keys[i], {
          clips: result.midi[i],
          songTempo: tempoDiffers(info.midi, tempo) ? tempo : null,
          as: 'beats',
          busy: false,
        });
    });
    // A damaged file put after the others: undone with them.
    const more = last?.after === before ? last : null;
    undo = {
      before: more?.before ?? before,
      after: result.text,
      keys: [...(more?.keys ?? []), ...keys],
    };
    set({ canUndo: true });
    return true;
  };

  type Outcome = { written: readonly number[] } | 'notWritten' | ImportNotice;
  const nothing: Outcome = { written: [] };
  /** Stores files of a batch that were read and writes them into the song. */
  const place = (
    batch: number,
    ids: readonly number[],
    target: ImportTarget,
    phase: (p: ImportJob['phase']) => void,
    /** Not given up meanwhile. */
    wanted: (id: number) => boolean,
  ): Promise<Outcome> => {
    const run = async (): Promise<Outcome> => {
      if (deps.recording()) phase('recording');
      await recordingOver();
      if (gone) return nothing;
      phase('storing');
      // Given up while the recording went on.
      const seen = await commands.status(batch);
      // `stored`: it did not fit in the song when it was tried before.
      const left = ids.filter((id) => {
        const s = seen.files.find((f) => f.id === id)?.state;
        return wanted(id) && (s === 'read' || s === 'stored');
      });
      if (left.length === 0 || gone) return nothing;
      // The names' order is the tracks' order.
      const order = sortByName(seen.files.filter((f) => left.includes(f.id)));
      // Now that it is known how many tracks the MIDI files hold.
      const text = songText.get();
      const limit =
        text === null
          ? null
          : limitOf(
              parseSong(text),
              order.flatMap((f) =>
                'info' in f ? [{ info: f.info, track: target.track }] : [],
              ),
            );
      if (limit) return { kind: 'limit', limit };
      // Without an engine nothing plays: its memory is checked when it does.
      await deps.prepare().catch(() => {});
      if (gone) return nothing;
      const toStore = order.flatMap((f) => (f.state === 'read' ? [f.id] : []));
      const stored =
        toStore.length > 0
          ? await commands.store(batch, toStore)
          : { files: [] };
      if ('over' in stored)
        return { kind: 'memory', count: left.length, ...stored };
      if (deps.recording()) phase('recording');
      await recordingOver();
      if (gone) return nothing;
      phase('storing');
      const ready = order.flatMap((f) => {
        const s = stored.files.find((x) => x.id === f.id) ?? f;
        return s.state === 'stored' && wanted(s.id) ? [s] : [];
      });
      if (ready.length === 0) return nothing;
      const written = write(
        ready.map(({ name, info, blob }) => ({
          name,
          info,
          blob,
          track: target.track,
        })),
        target.place,
        ready.map((f) => `${batch}-${f.id}`),
      );
      if (written === true) return { written: ready.map((f) => f.id) };
      return written === false
        ? 'notWritten'
        : { kind: 'limit', limit: written };
    };
    // Said at once, also while another batch waits for the recording.
    if (deps.recording()) phase('recording');
    const result = storing
      .then(run)
      .catch((e: unknown): Outcome => ({ kind: 'failed', error: String(e) }));
    storing = result;
    return result;
  };

  /** `batch` is still the one being read. */
  const current = (batch: number) => !gone && state.job?.batch === batch;

  const settled = (files: readonly ImportFile[]) =>
    files.every((f) => f.state !== 'waiting' && f.state !== 'reading');

  /** Reads a batch and puts it at `target`. */
  const begin = async (batch: ImportBatch, target: ImportTarget) => {
    if (gone || state.job) {
      forget(batch.batch);
      return;
    }
    const began = now();
    let shownAt: number | null = null;
    const show = () => {
      if (shownAt !== null || !current(batch.batch)) return;
      shownAt = now();
      setJob({ shown: true });
    };
    set({
      job: {
        batch: batch.batch,
        target,
        files: sortByName(batch.files),
        phase: 'reading',
        shown: false,
      },
      // How the files before went is over; what waits for an answer stays.
      rows: state.rows.filter(
        (r) => r.state === 'asking' || r.state === 'placing',
      ),
      canUndo: false,
      notice: null,
      open: false,
    });
    undo = null;
    const over = (change: Partial<ImportState>) => {
      set({ job: null, ...change });
      forgetAnswered(batch.batch);
    };
    let files: ImportFile[];
    try {
      let seen = await commands.start(batch.batch);
      for (;;) {
        if (!current(batch.batch)) return;
        files = sortByName(seen.files);
        setJob({ files });
        if (settled(files)) break;
        await sleep(STATUS_EVERY_MS);
        if (now() - began >= SHOW_AFTER_MS) show();
        seen = await commands.status(batch.batch);
      }
    } catch (e) {
      if (!current(batch.batch)) return;
      const error = String(e);
      over({
        notice: error.includes('no sync folder')
          ? { kind: 'noRoot' }
          : { kind: 'failed', error },
      });
      return;
    }
    const good = files.flatMap((f) =>
      f.state === 'read' && !f.info.damage ? [f.id] : [],
    );
    const outcome: Outcome =
      good.length === 0
        ? nothing
        : await place(
            batch.batch,
            good,
            target,
            (phase) => {
              if (!current(batch.batch)) return;
              setJob({ phase });
              if (phase === 'recording') show();
            },
            (id) =>
              current(batch.batch) &&
              get().job?.files.find((f) => f.id === id)?.state !== 'cancelled',
          );
    if (!current(batch.batch)) return;
    if (shownAt !== null) {
      const rest = SHOW_LEAST_MS - (now() - shownAt);
      if (rest > 0) await sleep(rest);
      if (!current(batch.batch)) return;
    }
    if (typeof outcome === 'object' && 'kind' in outcome) {
      // All of them, or none.
      forget(batch.batch);
      set({ job: null, notice: outcome });
      return;
    }
    // Given up meanwhile (while a recording went on).
    const cancelled = new Set(
      (get().job?.files ?? []).flatMap((f) =>
        f.state === 'cancelled' ? [f.id] : [],
      ),
    );
    const rows = files.flatMap((f): ImportRow[] => {
      const row = {
        key: `${batch.batch}-${f.id}`,
        batch: batch.batch,
        id: f.id,
        name: f.name,
        target,
      };
      if (cancelled.has(f.id)) return [];
      if (f.state === 'failed')
        return [
          { ...row, state: 'failed', reason: f.reason, message: f.message },
        ];
      if (f.state !== 'read') return [];
      const { info } = f;
      if (info.damage) return [{ ...row, state: 'asking', info }];
      return typeof outcome === 'object' && outcome.written.includes(f.id)
        ? [{ ...row, state: 'placed', info, midi: midiRows.get(row.key) }]
        : [{ ...row, state: 'failed', reason: 'notWritten' }];
    });
    const all = [...state.rows, ...rows];
    over({ rows: all, open: rows.some((r) => !plain(r)) });
  };

  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    begin,
    /** Says why files were not taken (the picker's; a drop is told before). */
    refuse(batch: ImportBatch, notice: ImportNotice | null) {
      forget(batch.batch);
      if (notice) set({ notice });
    },
    notify(notice: ImportNotice) {
      set({ notice });
    },
    /** 「やめる」 on a file being read, or on all of them. */
    async cancel(id?: number) {
      const job = state.job;
      if (!job || job.phase === 'storing') return;
      if (id === undefined) {
        set({ job: null });
        forgetAnswered(job.batch);
        return;
      }
      try {
        const seen = await commands.cancel(job.batch, id);
        if (state.job?.batch !== job.batch || state.job.phase === 'storing')
          return;
        // One that was stored already is only not written; it stays so here.
        const over = new Set(
          state.job.files.flatMap((f) =>
            f.state === 'cancelled' ? [f.id] : [],
          ),
        ).add(id);
        const files = sortByName(seen.files).map((f): ImportFile =>
          over.has(f.id) ? { id: f.id, name: f.name, state: 'cancelled' } : f,
        );
        if (files.every((f) => f.state === 'cancelled')) {
          set({ job: null });
          forgetAnswered(job.batch);
        } else setJob({ files });
      } catch {
        // Over already.
      }
    },
    /** A damaged file: 「それでも置く」 or 「やめる」. */
    async answer(key: string, put: boolean) {
      const row = state.rows.find((r) => r.key === key);
      if (row?.state !== 'asking') return;
      if (!put) {
        commands.cancel(row.batch, row.id).catch(() => {});
        setRow(key, null);
        forgetAnswered(row.batch);
        if (state.rows.length === 0) set({ open: false });
        return;
      }
      setRow(key, { state: 'placing' });
      const outcome = await place(
        row.batch,
        [row.id],
        row.target,
        () => {},
        () => true,
      );
      if (gone) return;
      if (typeof outcome === 'object' && 'kind' in outcome) {
        // Still there: it can be tried again.
        setRow(key, { state: 'asking' });
        set({ notice: outcome });
        return;
      }
      setRow(
        key,
        outcome !== 'notWritten' && outcome.written.length > 0
          ? { state: 'placed' }
          : { state: 'failed', reason: 'notWritten' },
      );
      forgetAnswered(row.batch);
    },
    /**
     * A MIDI file whose tempo is not the song's: 「秒のまま」, or by the bars
     * again. False = its clips are not as they were written any more, or it
     * could not be done.
     */
    async retime(key: string, as: MidiRow['as']): Promise<boolean> {
      const row = state.rows.find((r) => r.key === key);
      const midi = row?.midi;
      const info = row?.info?.midi;
      const text = songText.get();
      if (!row || !midi || !info || midi.busy || text === null) return false;
      if (gone || deps.recording()) return false;
      if (midi.as === as) return true;
      setRow(key, { midi: { ...midi, busy: true } });
      let done: PlacedClip[] | null = null;
      const tempo = songTempo(text);
      try {
        const beats = midiRows.get(key)!.clips.map((c) => c.blob);
        const files =
          as === 'beats'
            ? beats.map((blob) => ({ blob, end: info.end }))
            : await commands.midiSeconds(beats, info.tempos, tempo);
        // Dismissed, or undone, meanwhile.
        if (gone || !state.rows.some((r) => r.key === key)) return false;
        const last = undo?.keys.includes(key) ? undo : null;
        const after = last?.after;
        let taken = false;
        if (!deps.recording())
          taken = songText.edit((now) => {
            // Another tempo meanwhile: not the seconds asked for.
            const next =
              songTempo(now) === tempo || as === 'beats'
                ? replaceMidi(now, midi.clips, files, row.target.place)
                : null;
            if (!next) return now;
            done = next.clips;
            // Still taken back with the import.
            if (last?.after === now) last.after = next.text;
            return next.text;
          });
        if (!taken) {
          done = null;
          if (last) last.after = after!;
        }
      } catch {
        // Said by the caller.
      }
      setRow(key, {
        midi: done
          ? { ...midi, clips: done, as, songTempo: tempo, busy: false }
          : { ...midi, busy: false },
      });
      return done !== null;
    },
    /** 「元に戻す」: everything the last import wrote, at once. */
    undo(): boolean {
      const last = undo;
      if (!last) return false;
      undo = null;
      let done = false;
      const taken = songText.edit((text) => {
        done = text === last.after;
        return done ? last.before : text;
      });
      if (!taken) {
        undo = last;
        return false;
      }
      const rows = done
        ? state.rows.filter((r) => !last.keys.includes(r.key))
        : state.rows;
      set({ canUndo: false, rows, open: state.open && rows.length > 0 });
      return done;
    },
    setOpen(open: boolean) {
      set({ open });
    },
    /** Takes the notice, or how the files went, off the band. */
    dismiss() {
      if (state.notice) {
        set({ notice: null, open: state.open && state.rows.length > 0 });
        return;
      }
      if (state.rows.some((r) => r.state === 'asking' || r.state === 'placing'))
        return;
      undo = null;
      set({ rows: [], canUndo: false, open: false });
    },
    /** The song is left: gives up what is read; answers how many files. */
    dispose(): number {
      if (gone) return 0;
      gone = true;
      stopText();
      const { job, rows } = state;
      const batches = new Set(rows.map((r) => r.batch));
      if (job) batches.add(job.batch);
      for (const batch of batches) forget(batch);
      return job?.files.filter((f) => f.state !== 'cancelled').length ?? 0;
    },
  };
}

/** Placed, with nothing to say about it. */
export function plain(row: ImportRow): boolean {
  return row.state === 'placed' && !tells(row);
}

/** There is something to know about how it was placed. */
export function tells(row: ImportRow): boolean {
  return notesOf(row.info).length > 0 || (row.midi?.songTempo ?? null) !== null;
}

export type ImportNote = 'channels' | 'delay' | 'quieter';

/** What a placed file's row tells besides. */
export function notesOf(info: ImportInfo | undefined): ImportNote[] {
  if (!info) return [];
  return [
    ...(info.sourceChannels > 2 ? (['channels'] as const) : []),
    ...(info.delayUnknown ? (['delay'] as const) : []),
    ...(info.quieter ? (['quieter'] as const) : []),
  ];
}
