/** The desktop's `export_*` commands in memory, for tests and stories. */
import type { MidiExported, MidiExportRequest } from './exportMidi';
import {
  EXPORT_FORMATS,
  isOver,
  withFormat,
  type ExportCommands,
  type ExportFailure,
  type ExportPicked,
  type ExportRequest,
  type ExportResult,
  type ExportLacks,
  type ExportSetRequest,
  type ExportSetSong,
  type ExportStemsResult,
  type ExportTarget,
  type ExportView,
  type StemsPicked,
  type StemsTarget,
} from './songExport';

export const FAKE_RESULT: ExportResult = {
  frames: 48000 * 252,
  rate: 48000,
  format: 'wav',
  bits: 24,
  kbps: null,
  size: 72_576_044,
  loudness: -13.8,
  samplePeak: -1.62,
  truePeak: -1.21,
  overs: 0,
  firstOver: null,
  lufs: null,
  gain: null,
  capped: false,
  latencyCapped: false,
  inserts: {},
};

export interface FakeExports extends ExportCommands {
  view: ExportView | null;
  /** What `target` answers. */
  kept: ExportTarget;
  keptStems: StemsTarget;
  /** The folder picker's next answers; then the kept folder. */
  stemPicks: (StemsPicked | null)[];
  /** The save dialog's next answers; then the kept path. */
  picks: (ExportPicked | null)[];
  readonly picked: number;
  readonly requests: ExportRequest[];
  readonly revealed: number;
  readonly midiRequests: MidiExportRequest[];
  /** The next answers of `midi`; then written, 100 notes a track. */
  midiAnswers: (MidiExported | null)[];
  /** What this PC lacks of what `lacks` is asked. */
  lacking: ExportLacks;
  readonly setRequests: ExportSetRequest[];
  /** The next song of the setlist begins, or the first one. */
  nextSong(): void;
  /** The song being written is done, or failed; then the next, or the end. */
  endSong(end?: {
    result?: Partial<ExportResult>;
    failure?: Partial<ExportFailure>;
    at?: number;
    notes?: ExportView['notes'];
  }): void;
  /** The last `cancel` took the written songs away too. */
  removed: boolean;
  /** What `start` fails with, once. */
  failStart: string | null;
  set(change: Partial<ExportView>): void;
  finish(result?: Partial<ExportResult>): void;
  /** `peaks` = dBFS by the channel's id, −6 for the others. */
  finishStems(peaks?: Record<string, number>): void;
  fail(failure: Partial<ExportFailure>): void;
}

export function createFakeExports(): FakeExports {
  let last = 0;
  let picked = 0;
  let revealed = 0;
  const requests: ExportRequest[] = [];
  const setRequests: ExportSetRequest[] = [];
  const midiRequests: MidiExportRequest[] = [];
  /** Where the setlists' folders are made. */
  let setPlace: string | null = null;
  const setPath = (name: string) => setPlace ?? `C:\\Users\\me\\Music\\${name}`;
  const fake: FakeExports = {
    view: null,
    kept: {
      format: 'wav',
      bits: 24,
      kbps: 320,
      rate: 48000,
      align: false,
      lufs: -14,
      path: 'C:\\Users\\me\\Music\\夜の坂道.wav',
    },
    picks: [],
    keptStems: {
      format: 'wav',
      bits: 24,
      rate: 48000,
      path: 'C:\\Users\\me\\Music\\夜の坂道 ステム',
      last: null,
    },
    stemPicks: [],
    midiRequests,
    midiAnswers: [],
    requests,
    setRequests,
    lacking: { plugins: [], blobs: [] },
    removed: false,
    failStart: null,
    get picked() {
      return picked;
    },
    get revealed() {
      return revealed;
    },
    target: async () => ({ ...fake.kept }),
    pick: async (_song, _title, format) => {
      picked += 1;
      fake.kept = withFormat(fake.kept, format);
      const next = fake.picks.shift();
      const answer = next === undefined ? { path: fake.kept.path } : next;
      if (answer && 'path' in answer) fake.kept.path = answer.path;
      return answer;
    },
    stemsTarget: async () => ({ ...fake.keptStems }),
    pickStems: async () => {
      picked += 1;
      const next = fake.stemPicks.shift();
      const { path, last } = fake.keptStems;
      const answer = next === undefined ? { path, last } : next;
      if (answer && 'path' in answer)
        fake.keptStems = { ...fake.keptStems, ...answer };
      return answer;
    },
    start: async (request) => {
      if (fake.failStart) {
        const why = fake.failStart;
        fake.failStart = null;
        throw new Error(why);
      }
      if (fake.view && !isOver(fake.view.phase))
        throw new Error('another file is being written');
      const { stems } = request;
      if (stems && stems.channels.length === 0)
        throw new Error('not stems to write');
      requests.push(request);
      last += 1;
      const of = (method: string) =>
        request.calls.filter((c) => c.method === method);
      const { format, bits, kbps, rate, align, lufs } = request;
      let { path } = fake.kept;
      if (stems) {
        const { last } = fake.keptStems;
        path =
          last !== null && stems.overwrite === last
            ? last
            : fake.keptStems.path;
        const kept = format === 'flac' ? 'flac' : 'wav';
        fake.keptStems = { ...fake.keptStems, format: kept, bits, rate };
      } else {
        if (withFormat(fake.kept, format).path !== path)
          throw new Error('no place was chosen');
        fake.kept = { ...fake.kept, format, bits, kbps, rate, align, lufs };
      }
      fake.view = {
        id: last,
        song: request.song,
        path,
        stems: stems?.channels.length ?? 0,
        phase: 'preparing',
        progress: 0,
        elapsedMs: 0,
        plugins: of('insert.set').reduce(
          (n, c) => n + (c.params.inserts as unknown[]).length,
          0,
        ),
        clips: of('clip.set').length,
        notes: { inserts: [], clips: [] },
        result: null,
        stemsResult: null,
        failure: null,
        songs: [],
      };
      return { ...fake.view };
    },
    setTarget: async (_set, name) => ({ ...fake.kept, path: setPath(name) }),
    pickSet: async (_set, name) => {
      picked += 1;
      const next = fake.picks.shift();
      if (next === undefined) return { path: setPath(name) };
      if (next && 'path' in next) setPlace = next.path;
      return next;
    },
    lacks: async (wanted) => ({
      plugins: wanted.plugins.filter((p) => fake.lacking.plugins.includes(p)),
      blobs: wanted.blobs.filter((b) => fake.lacking.blobs.includes(b)),
    }),
    startSet: async (request) => {
      if (fake.view && !isOver(fake.view.phase))
        throw new Error('another file is being written');
      setRequests.push(request);
      last += 1;
      const old = request.again && fake.view ? fake.view : null;
      const { extension } = EXPORT_FORMATS[request.format];
      const songs = request.songs.map((s): ExportSetSong => ({
        song: s.song,
        number: s.number,
        title: s.title,
        played: s.played,
        file: `${String(s.number).padStart(2, '0')} ${s.title}.${extension}`,
        seconds: s.seconds,
        state: 'waiting',
        kept: false,
        elapsedMs: 0,
        notes: { inserts: [], clips: [] },
        result: null,
        failure: null,
        at: null,
      }));
      const { format, bits, kbps, rate, align, lufs } = request;
      fake.kept = { ...fake.kept, format, bits, kbps, rate, align, lufs };
      fake.view = {
        id: last,
        song: request.song,
        path: old?.path ?? setPath(request.folder),
        stems: 0,
        phase: 'preparing',
        progress: 0,
        elapsedMs: 0,
        plugins: 0,
        clips: 0,
        notes: { inserts: [], clips: [] },
        result: null,
        stemsResult: null,
        failure: null,
        songs: old
          ? old.songs.map(
              (was) =>
                songs.find((s) => s.number === was.number) ?? {
                  ...was,
                  kept: true,
                },
            )
          : songs,
      };
      fake.nextSong();
      return { ...fake.view };
    },
    nextSong: () => {
      const songs = fake.view?.songs ?? [];
      const n = songs.findIndex((s) => s.state === 'waiting');
      if (n < 0) return fake.set({ phase: 'done', progress: 1 });
      fake.set({
        phase: 'preparing',
        progress: 0,
        songs: songs.map((s, i) => (i === n ? { ...s, state: 'writing' } : s)),
      });
    },
    endSong: ({ result, failure, at, notes } = {}) => {
      const { format, bits, kbps, rate, align, lufs } = fake.kept;
      const whole = EXPORT_FORMATS[format].bits !== undefined;
      fake.set({
        elapsedMs: (fake.view?.elapsedMs ?? 0) + 9_000,
        songs: (fake.view?.songs ?? []).map((s) =>
          s.state !== 'writing'
            ? s
            : {
                ...s,
                elapsedMs: 9_000,
                notes: notes ?? s.notes,
                ...(failure
                  ? {
                      state: 'failed',
                      at: at ?? null,
                      failure: {
                        reason: 'other',
                        message: '',
                        insert: null,
                        short: null,
                        ...failure,
                      },
                    }
                  : {
                      state: 'done',
                      result: {
                        ...FAKE_RESULT,
                        format,
                        bits: whole ? bits : null,
                        kbps: whole ? null : kbps,
                        rate,
                        frames: Math.round(s.seconds * rate),
                        ...(align
                          ? { lufs, gain: lufs - -13.8, loudness: lufs }
                          : {}),
                        ...result,
                      },
                    }),
              },
        ),
      });
      fake.nextSong();
    },
    status: async () => (fake.view ? { ...fake.view } : null),
    cancel: async (remove = false) => {
      fake.removed = remove;
      if (fake.view && !isOver(fake.view.phase))
        fake.set({ phase: 'cancelled' });
    },
    dismiss: async () => {
      if (fake.view && isOver(fake.view.phase)) fake.view = null;
    },
    reveal: async () => {
      revealed += 1;
    },
    midi: async (request) => {
      midiRequests.push(request);
      const next = fake.midiAnswers.shift();
      if (next !== undefined) return next;
      return {
        path: `C:\\Users\\me\\Music\\${request.name}.mid`,
        tracks: request.tracks.length,
        notes: request.tracks.length * 100,
        waiting: [],
        failed: [],
      };
    },
    revealMidi: async () => {
      revealed += 1;
    },
    set: (change) => {
      if (fake.view) fake.view = { ...fake.view, ...change };
    },
    finish: (result = {}) => {
      const { format, bits, kbps, rate, align, lufs } = fake.kept;
      const whole = EXPORT_FORMATS[format].bits !== undefined;
      fake.set({
        phase: 'done',
        progress: 1,
        elapsedMs: 11_000,
        result: {
          ...FAKE_RESULT,
          format,
          bits: whole ? bits : null,
          kbps: whole ? null : kbps,
          rate,
          ...(align ? { lufs, gain: lufs - -13.8, loudness: lufs } : {}),
          ...result,
        },
      });
    },
    finishStems: (peaks = {}) => {
      const { format, bits, rate } = fake.keptStems;
      const channels = requests.at(-1)?.stems?.channels ?? [];
      const { extension } = EXPORT_FORMATS[format];
      const size = 72_576_044;
      const { frames, latencyCapped, inserts } = FAKE_RESULT;
      const stemsResult: ExportStemsResult = {
        frames,
        rate,
        format,
        bits,
        size: size * channels.length,
        latencyCapped,
        inserts,
        stems: channels.map(({ kind, id, name }) => {
          const peak = peaks[id] ?? -6;
          return {
            kind,
            id,
            file: `${name}.${extension}`,
            size,
            loudness: peak - 12,
            samplePeak: peak,
            truePeak: peak + 0.3,
            overs: peak > 0 ? 2 : 0,
            firstOver: peak > 0 ? rate * 10 : null,
          };
        }),
      };
      fake.set({ phase: 'done', progress: 1, elapsedMs: 14_000, stemsResult });
      // There now: the next folder is another one.
      const { path } = fake.keptStems;
      if (fake.view?.path === path) {
        const n = Number(/ \((\d+)\)$/.exec(path)?.[1] ?? 1) + 1;
        const base = path.replace(/ \(\d+\)$/, '');
        fake.keptStems.last = path;
        fake.keptStems.path = `${base} (${n})`;
      }
    },
    fail: (failure) =>
      fake.set({
        phase: 'failed',
        failure: {
          reason: 'other',
          message: '',
          insert: null,
          short: null,
          ...failure,
        },
      }),
  };
  return fake;
}
