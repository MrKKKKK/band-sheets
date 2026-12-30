/** The desktop's `export_*` commands in memory, for tests and stories. */
import {
  EXPORT_FORMATS,
  isOver,
  withFormat,
  type ExportCommands,
  type ExportFailure,
  type ExportPicked,
  type ExportRequest,
  type ExportResult,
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
    requests,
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
      };
      return { ...fake.view };
    },
    status: async () => (fake.view ? { ...fake.view } : null),
    cancel: async () => {
      if (fake.view && !isOver(fake.view.phase))
        fake.set({ phase: 'cancelled' });
    },
    dismiss: async () => {
      if (fake.view && isOver(fake.view.phase)) fake.view = null;
    },
    reveal: async () => {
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
