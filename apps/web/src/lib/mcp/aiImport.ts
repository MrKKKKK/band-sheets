/**
 * Audio files an AI wants in a song (D12, docs/import-design.md §4): asks
 * the person, and does the work once they allow it. The desktop keeps the
 * request (`mcp_import_*`, apps/desktop/src/ai_import.rs) and reads no file
 * before that; here the place is looked up, the files that could be read are
 * stored, and their lines go into the song's mainline text, which becomes a
 * draft in the inbox. No React.
 */
import type {
  ImportBatch,
  ImportCommands,
  ImportDamage,
  ImportFile,
  ImportStored,
} from '../audioImport/audioImport';
import { addImports, type PlacedImport } from '../audioImport/place';
import { songToEngine } from '../engine/songParts';
import { placeOfAt } from '../engine/timeline';
import { parseSong } from '../parseSong';
import type { DesktopInvoke } from '../sync/desktopSync';
import type { BarBeat } from '../timeline';

/** What the AI asked for. */
export interface AiImportAsk {
  id: number;
  /** What the AI client calls itself. */
  client: string;
  song: string;
  songTitle: string;
  files: { name: string; folder: string }[];
  /** `bar` counts from this section's first bar; null = from the song's. */
  section: string | null;
  occurrence: number;
  bar: number;
  beat: number;
  /** An audio track's id (one file only); null = a new track each. */
  track: string | null;
  /** The draft's title. */
  title: string;
  allowed: boolean;
}

export interface AiImportNews {
  seq: number;
  ask: AiImportAsk | null;
  /** How long the question still stands; null once it is answered. */
  leftMs: number | null;
}

export interface LeftOutFile {
  name: string;
  /** The desktop's reason (`unsupported`, …) or `damaged`. */
  reason: string;
}

export interface AiImportCommands {
  /** The request there is: a long poll (null = as it is now). */
  next(after: number | null): Promise<AiImportNews>;
  /** The song's mainline as it is now. */
  song(song: string): Promise<{ revision: string; text: string }>;
  allow(id: number): Promise<ImportBatch>;
  status: ImportCommands['status'];
  store(id: number, files: number[]): Promise<ImportStored>;
  draft(
    id: number,
    draft: {
      revision: string;
      text: string;
      imported: string[];
      leftOut: LeftOutFile[];
    },
  ): Promise<void>;
  /** `reason` is told to the AI. */
  end(id: number, refused: boolean, reason: string): Promise<void>;
  /** The app's taskbar button flashes when the person is somewhere else. */
  attention(on: boolean): Promise<void>;
}

export function desktopAiImport(invoke: DesktopInvoke): AiImportCommands {
  return {
    next: (after) =>
      invoke('mcp_import_next', { after }) as Promise<AiImportNews>,
    song: (song) =>
      invoke('mcp_import_song', { song }) as Promise<{
        revision: string;
        text: string;
      }>,
    allow: (id) => invoke('mcp_import_allow', { id }) as Promise<ImportBatch>,
    status: (batch) =>
      invoke('import_status', { batch }) as Promise<ImportBatch>,
    store: (id, files) =>
      invoke('mcp_import_store', { id, files }) as Promise<ImportStored>,
    draft: (id, draft) =>
      invoke('mcp_import_draft', { id, ...draft }) as Promise<void>,
    end: (id, refused, reason) =>
      invoke('mcp_import_end', { id, refused, reason }) as Promise<void>,
    attention: (on) => invoke('mcp_import_attention', { on }) as Promise<void>,
  };
}

/** What the person is told when nothing went in; `files` = see each file. */
export type AiImportCause = 'files' | 'song' | 'place' | 'store' | 'other';

/** Why it cannot be done, in English for the AI. */
class Impossible extends Error {
  readonly why: AiImportCause;
  constructor(message: string, why: AiImportCause = 'place') {
    super(message);
    this.why = why;
  }
}

/** The person stopped it. */
class Stopped extends Error {}

/** `text` with the files where the AI wants them. */
function withFiles(
  text: string,
  ask: AiImportAsk,
  files: readonly Omit<PlacedImport, 'track'>[],
  unnamed: string,
): { text: string; place: BarBeat; trackName: string | null } {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const { section, occurrence, bar, beat, track } = ask;
  const place =
    section === null
      ? { bar, beat }
      : placeOfAt(engine, { label: section, n: occurrence, bar, beat });
  if (!place)
    throw new Impossible(
      `the song has no bar ${bar} in section "${section}" (occurrence ${occurrence})`,
    );
  const size = engine.barSizes[place.bar - 1] ?? engine.barSizes.at(-1);
  if (beat > (size?.num ?? 4))
    throw new Impossible(`bar ${bar} has no beat ${beat}`);
  const audio = song.timeline?.tracks.find(
    (t) => t.id === track && t.kind === 'audio' && !t.duplicate,
  );
  if (track !== null && !audio)
    throw new Impossible(`the song has no audio track "${track}"`);
  const out = addImports(
    text,
    files.map((f) => ({ ...f, track })),
    place,
    unnamed,
  );
  if (out === null)
    throw new Impossible('the song text has a section that is not closed');
  if (typeof out !== 'string')
    throw new Impossible(`the song has room for only ${out.left} ${out.kind}`);
  return { text: out, place, trackName: audio?.name ?? null };
}

/** What became of a file; `reason` null = it is in the draft. */
export interface AiImportResult {
  name: string;
  /** The desktop's (`unsupported`, …) or `damaged`. */
  reason: string | null;
  message: string;
  damage: ImportDamage | null;
}

export type AiImportState =
  | null
  | {
      phase: 'asking';
      ask: AiImportAsk;
      /** bar.beat from the song's start. */
      place: BarBeat;
      /** The track it goes to; null = a new one each. */
      trackName: string | null;
      /** When it counts as refused (`now`'s clock). */
      until: number;
    }
  /** Nobody answered in time. */
  | { phase: 'expired'; ask: AiImportAsk }
  | { phase: 'reading' | 'writing'; ask: AiImportAsk; files: ImportFile[] }
  | { phase: 'done'; ask: AiImportAsk; files: AiImportResult[] }
  | {
      phase: 'failed';
      ask: AiImportAsk;
      cause: AiImportCause;
      /** The error behind it, for `store` and `other`. */
      detail: string;
      files: AiImportResult[];
    };

const STATUS_EVERY_MS = 150;
/** The desktop's clock and the page's need not agree to the second. */
const LATE_BY_MS = 5000;
/** The song can change while the draft is written. */
const DRAFT_TRIES = 3;
const ANY_BLOB = `${'0'.repeat(64)}.wav`;
const ANY_INFO = {
  rate: 48000,
  channels: 2,
  frames: 1,
  gain: 0,
  quieter: false,
  sourceChannels: 2,
  delayUnknown: false,
  damage: null,
};

export type AiImports = ReturnType<typeof createAiImports>;

export function createAiImports({
  commands,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  now = Date.now,
}: {
  commands: AiImportCommands;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}) {
  let state: AiImportState = null;
  /** A track's name for a file without one. */
  let unnamed = '';
  /** Which `start` listens; null = none. */
  let listening: object | null = null;
  /** The request the person stopped while its files were read. */
  let stopped = 0;
  /** The request seen last (the news repeat it). */
  let seen = 0;
  /** The import being done: the next question waits for its end. */
  let work: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();
  const set = (next: AiImportState) => {
    const asked = state?.phase === 'asking';
    state = next;
    if (asked !== (next?.phase === 'asking'))
      void commands.attention(!asked).catch(() => {});
    for (const l of [...listeners]) l();
  };
  const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** A new request: shown only when it could be done. */
  const take = async (ask: AiImportAsk, leftMs: number | null, me: object) => {
    const until = now() + (leftMs ?? 0);
    await work;
    // Stopped meanwhile: who listens now takes it.
    if (listening !== me) return;
    // Over already (the desktop says so in its next news) is no matter.
    const end = (reason: string) =>
      commands.end(ask.id, false, reason).catch(() => {});
    if (ask.allowed) {
      // Another page's (this one was loaded again): its work is lost.
      await end('the app was reloaded meanwhile');
      return;
    }
    try {
      const { text } = await commands.song(ask.song);
      const files = ask.files.map(({ name }) => ({
        name,
        info: ANY_INFO,
        blob: ANY_BLOB,
      }));
      const { place, trackName } = withFiles(text, ask, files, unnamed);
      if (listening !== me) return;
      set({ phase: 'asking', ask, place, trackName, until });
    } catch (e) {
      if (listening !== me) return;
      await end(reasonOf(e));
    }
  };

  const hear = async (me: object) => {
    let after: number | null = null;
    while (listening === me) {
      try {
        const news: AiImportNews = await commands.next(after);
        if (listening !== me) return;
        after = news.seq;
        const { ask } = news;
        // It ended without the person: in time, or the app was not heard.
        if (state?.phase === 'asking' && state.ask.id !== ask?.id)
          set(
            now() >= state.until - LATE_BY_MS
              ? { phase: 'expired', ask: state.ask }
              : null,
          );
        if (ask && ask.id !== seen) {
          seen = ask.id;
          await take(ask, news.leftMs, me);
        } else if (!ask) seen = 0;
      } catch {
        await sleep(1000);
      }
    }
  };

  const run = async (ask: AiImportAsk) => {
    let results: AiImportResult[] = [];
    const step = (files: ImportFile[], phase: 'reading' | 'writing') => {
      if (stopped === ask.id) throw new Stopped();
      set({ phase, ask, files });
    };
    const as = <T>(why: AiImportCause, work: Promise<T>): Promise<T> =>
      work.catch((e: unknown) => {
        throw new Impossible(reasonOf(e), why);
      });
    try {
      let batch = await commands.allow(ask.id);
      step(batch.files, 'reading');
      while (
        batch.files.some((f) => f.state === 'waiting' || f.state === 'reading')
      ) {
        await sleep(STATUS_EVERY_MS);
        batch = await commands.status(batch.batch);
        step(batch.files, 'reading');
      }
      const good = batch.files.filter(
        (f) => f.state === 'read' && !f.info.damage,
      );
      results = batch.files.map((f) => ({
        name: f.name,
        reason: good.includes(f)
          ? null
          : f.state === 'failed'
            ? f.reason
            : 'damaged',
        message: f.state === 'failed' ? f.message : '',
        damage: f.state === 'read' ? f.info.damage : null,
      }));
      const leftOut = results.flatMap(({ name, reason }) =>
        reason === null ? [] : [{ name, reason }],
      );
      if (good.length === 0) {
        const why = leftOut.map((f) => `${f.name}: ${f.reason}`).join(', ');
        throw new Impossible(`no file could be used (${why})`, 'files');
      }
      step(batch.files, 'writing');
      const stored = await as(
        'store',
        commands.store(
          ask.id,
          good.map((f) => f.id),
        ),
      );
      if ('over' in stored)
        throw new Impossible(
          'the files are too large for the PC’s memory',
          'store',
        );
      const files = stored.files.flatMap((f) =>
        f.state === 'stored'
          ? [{ name: f.name, info: f.info, blob: f.blob }]
          : [],
      );
      const imported = files.map((f) => f.name);
      for (let n = 1; ; n++) {
        const { revision, text } = await as('song', commands.song(ask.song));
        const next = withFiles(text, ask, files, unnamed).text;
        try {
          await commands.draft(ask.id, {
            revision,
            text: next,
            imported,
            leftOut,
          });
          break;
        } catch (e) {
          if (n === DRAFT_TRIES) throw e;
        }
      }
      set({ phase: 'done', ask, files: results });
    } catch (e) {
      if (stopped === ask.id) return;
      const reason = reasonOf(e);
      await commands.end(ask.id, false, reason).catch(() => {});
      set({
        phase: 'failed',
        ask,
        cause: e instanceof Impossible ? e.why : 'other',
        detail: reason,
        files: results,
      });
    }
  };

  return {
    get: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * Begins to listen: from now on AIs are offered the tool. `name` = a
     * track's for a file without one.
     */
    start(name: string): void {
      unnamed = name;
      if (listening) return;
      // One that was being looked up when it stopped is looked up again.
      seen = state?.ask.id ?? 0;
      listening = {};
      void hear(listening);
    },
    /** `id` = the request the person saw: another may have come since. */
    async allow(id: number): Promise<void> {
      if (state?.phase !== 'asking' || state.ask.id !== id) return;
      const { ask } = state;
      set({ phase: 'reading', ask, files: [] });
      work = run(ask);
      await work;
    },
    async refuse(id: number): Promise<void> {
      if (state?.phase !== 'asking' || state.ask.id !== id) return;
      const { ask } = state;
      set(null);
      await commands
        .end(ask.id, true, 'the person did not allow it')
        .catch(() => {});
    },
    /** 「やめる」 while the files are read: nothing is stored yet. */
    async cancel(id: number): Promise<void> {
      if (state?.phase !== 'reading' || state.ask.id !== id) return;
      stopped = id;
      set(null);
      await commands.end(id, true, 'the person stopped it').catch(() => {});
    },
    /** The result was seen. */
    close(): void {
      const phase = state?.phase;
      if (phase === 'done' || phase === 'failed' || phase === 'expired')
        set(null);
    },
    /** No longer listens (`start` begins again); an import goes on. */
    stop(): void {
      listening = null;
      if (state?.phase === 'asking')
        void commands.attention(false).catch(() => {});
    },
  };
}
