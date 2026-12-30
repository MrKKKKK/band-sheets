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
  };
}

/** Why it cannot be done, in English for the AI. */
class Impossible extends Error {}

/** `text` with the files where the AI wants them. */
function withFiles(
  text: string,
  ask: AiImportAsk,
  files: readonly Omit<PlacedImport, 'track'>[],
  unnamed: string,
): { text: string; place: BarBeat } {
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
  const audio = song.timeline?.tracks.some(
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
  return { text: out, place };
}

export type AiImportState =
  | null
  /** `place` = bar.beat from the song's start. */
  | { phase: 'asking'; ask: AiImportAsk; place: BarBeat }
  | { phase: 'reading' | 'writing'; ask: AiImportAsk; files: ImportFile[] }
  | {
      phase: 'done';
      ask: AiImportAsk;
      imported: string[];
      leftOut: LeftOutFile[];
    }
  | {
      phase: 'failed';
      ask: AiImportAsk;
      reason: string;
      leftOut: LeftOutFile[];
    };

const STATUS_EVERY_MS = 150;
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
  unnamed,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
}: {
  commands: AiImportCommands;
  /** A track's name for a file without one. */
  unnamed: () => string;
  sleep?: (ms: number) => Promise<void>;
}) {
  let state: AiImportState = null;
  let gone = false;
  let started = false;
  /** The request seen last (the news repeat it). */
  let seen = 0;
  /** The import being done: the next question waits for its end. */
  let work: Promise<void> = Promise.resolve();
  const listeners = new Set<() => void>();
  const set = (next: AiImportState) => {
    if (gone) return;
    state = next;
    for (const l of [...listeners]) l();
  };
  const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** A new request: shown only when it could be done. */
  const take = async (ask: AiImportAsk) => {
    await work;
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
      const { place } = withFiles(text, ask, files, unnamed());
      set({ phase: 'asking', ask, place });
    } catch (e) {
      await end(reasonOf(e));
    }
  };

  const hear = async () => {
    let after: number | null = null;
    while (!gone) {
      try {
        const news: AiImportNews = await commands.next(after);
        if (gone) return;
        after = news.seq;
        const { ask } = news;
        // Nobody answered in time: the question goes.
        if (state?.phase === 'asking' && state.ask.id !== ask?.id) set(null);
        if (ask && ask.id !== seen) {
          seen = ask.id;
          await take(ask);
        } else if (!ask) seen = 0;
      } catch {
        await sleep(1000);
      }
    }
  };

  const run = async (ask: AiImportAsk) => {
    let leftOut: LeftOutFile[] = [];
    try {
      const update = (files: ImportFile[], phase: 'reading' | 'writing') =>
        set({ phase, ask, files });
      let batch = await commands.allow(ask.id);
      update(batch.files, 'reading');
      while (
        batch.files.some((f) => f.state === 'waiting' || f.state === 'reading')
      ) {
        await sleep(STATUS_EVERY_MS);
        batch = await commands.status(batch.batch);
        update(batch.files, 'reading');
      }
      const good = batch.files.filter(
        (f) => f.state === 'read' && !f.info.damage,
      );
      leftOut = batch.files.flatMap((f) =>
        good.includes(f)
          ? []
          : [
              {
                name: f.name,
                reason: f.state === 'failed' ? f.reason : 'damaged',
              },
            ],
      );
      if (good.length === 0) {
        const why = leftOut.map((f) => `${f.name}: ${f.reason}`).join(', ');
        throw new Impossible(`no file could be used (${why})`);
      }
      update(batch.files, 'writing');
      const stored = await commands.store(
        ask.id,
        good.map((f) => f.id),
      );
      if ('over' in stored)
        throw new Impossible('the files are too large for the PC’s memory');
      const files = stored.files.flatMap((f) =>
        f.state === 'stored'
          ? [{ name: f.name, info: f.info, blob: f.blob }]
          : [],
      );
      const imported = files.map((f) => f.name);
      for (let n = 1; ; n++) {
        const { revision, text } = await commands.song(ask.song);
        const next = withFiles(text, ask, files, unnamed()).text;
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
      set({ phase: 'done', ask, imported, leftOut });
    } catch (e) {
      const reason = reasonOf(e);
      await commands.end(ask.id, false, reason).catch(() => {});
      set({ phase: 'failed', ask, reason, leftOut });
    }
  };

  return {
    get: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Begins to listen: from now on AIs are offered the tool. */
    start(): void {
      if (started) return;
      started = true;
      void hear();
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
    /** The result was seen. */
    close(): void {
      if (state?.phase === 'done' || state?.phase === 'failed') set(null);
    },
    stop(): void {
      gone = true;
    },
  };
}
