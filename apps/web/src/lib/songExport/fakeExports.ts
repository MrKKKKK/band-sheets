/** The desktop's `export_*` commands in memory, for tests and stories. */
import {
  isOver,
  type ExportCommands,
  type ExportFailure,
  type ExportPicked,
  type ExportRequest,
  type ExportResult,
  type ExportTarget,
  type ExportView,
} from './songExport';

export const FAKE_RESULT: ExportResult = {
  frames: 48000 * 252,
  rate: 48000,
  bits: 24,
  size: 72_576_044,
  loudness: -13.8,
  samplePeak: -1.62,
  truePeak: -1.21,
  overs: 0,
  firstOver: null,
  latencyCapped: false,
  inserts: {},
};

export interface FakeExports extends ExportCommands {
  view: ExportView | null;
  /** What `target` answers. */
  kept: ExportTarget;
  /** The save dialog's next answers; then the kept path. */
  picks: (ExportPicked | null)[];
  readonly picked: number;
  readonly requests: ExportRequest[];
  readonly revealed: number;
  /** What `start` fails with, once. */
  failStart: string | null;
  set(change: Partial<ExportView>): void;
  finish(result?: Partial<ExportResult>): void;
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
      bits: 24,
      rate: 48000,
      path: 'C:\\Users\\me\\Music\\夜の坂道.wav',
    },
    picks: [],
    requests,
    failStart: null,
    get picked() {
      return picked;
    },
    get revealed() {
      return revealed;
    },
    target: async () => ({ ...fake.kept }),
    pick: async () => {
      picked += 1;
      const next = fake.picks.shift();
      const answer = next === undefined ? { path: fake.kept.path } : next;
      if (answer && 'path' in answer) fake.kept.path = answer.path;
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
      requests.push(request);
      last += 1;
      const of = (method: string) =>
        request.calls.filter((c) => c.method === method);
      fake.kept = { ...fake.kept, bits: request.bits, rate: request.rate };
      fake.view = {
        id: last,
        song: request.song,
        path: fake.kept.path,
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
    finish: (result = {}) =>
      fake.set({
        phase: 'done',
        progress: 1,
        elapsedMs: 11_000,
        result: { ...FAKE_RESULT, ...result },
      }),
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
