/** The `plugins_*` commands in memory, for tests and stories. */
import type {
  PathFormat,
  PluginCommands,
  PluginFile,
  PluginsStatus,
} from './plugins';

export const DEFAULT_PATHS = {
  vst3: ['C:\\Program Files\\Common Files\\VST3'],
  clap: ['C:\\Program Files\\Common Files\\CLAP'],
};

/** A few files of every kind the page shows. */
export const SAMPLE_FILES: PluginFile[] = [
  {
    path: 'C:\\Program Files\\Common Files\\VST3\\SYNCROOM VST.vst3',
    format: 'vst3',
    modified: 1,
    size: 1,
    state: 'ok',
    plugins: [
      {
        format: 'vst3',
        id: '0123456789ABCDEF0123456789ABCDEF',
        name: 'SYNCROOM VST',
        vendor: 'Yamaha',
        kind: 'effect',
      },
    ],
  },
  {
    path: 'C:\\Program Files\\Common Files\\CLAP\\Surge XT.clap',
    format: 'clap',
    modified: 1,
    size: 1,
    state: 'ok',
    plugins: [
      {
        format: 'clap',
        id: 'org.surge-synth-team.surge-xt',
        name: 'Surge XT',
        vendor: 'Surge Synth Team',
        kind: 'instrument',
      },
    ],
  },
  {
    path: 'C:\\Program Files\\Common Files\\VST3\\OldComp.vst3',
    format: 'vst3',
    modified: 1,
    size: 1,
    state: 'failed',
    reason: 'timeout',
  },
  {
    path: 'D:\\VST\\Something.dll',
    format: 'vst2',
    modified: 1,
    size: 1,
    state: 'vst2',
  },
];

export interface FakePlugins extends PluginCommands {
  /** How many searches were started. */
  scans: number;
  /** What `retry` makes of a file next (default: it loads with no change). */
  nextRetry: PluginFile | null;
  /** What the picker answers next (null = cancelled). */
  nextPick: string | null;
  /** Ends a running search with these files. */
  finishScan(files?: PluginFile[]): void;
}

export function createFakePlugins(
  options: {
    files?: PluginFile[];
    scannedAt?: number | null;
    /** A search ends by itself at once (default) or waits for `finishScan`. */
    manual?: boolean;
    error?: string | null;
  } = {},
): FakePlugins {
  const extra: Record<PathFormat, string[]> = { vst3: [], clap: [] };
  let files = options.files ?? [];
  let scanning: PluginsStatus['scanning'] = null;
  let scannedAt = options.scannedAt === undefined ? 1 : options.scannedAt;
  let found = files;
  const status = (): PluginsStatus => ({
    paths: {
      vst3: [
        ...DEFAULT_PATHS.vst3.map((path) => ({ path, default: true })),
        ...extra.vst3.map((path) => ({ path, default: false })),
      ],
      clap: [
        ...DEFAULT_PATHS.clap.map((path) => ({ path, default: true })),
        ...extra.clap.map((path) => ({ path, default: false })),
      ],
    },
    files: files.map((f) => ({ ...f })),
    scanning: scanning ? { ...scanning } : null,
    scannedAt,
    error: options.error ?? null,
  });
  const fake: FakePlugins = {
    scans: 0,
    nextRetry: null,
    nextPick: null,
    status: async () => status(),
    scan: async () => {
      if (!scanning) {
        fake.scans += 1;
        scanning = { done: 0, total: found.length };
        if (!options.manual) fake.finishScan(found);
      }
      return status();
    },
    finishScan: (next = found) => {
      files = next;
      found = next;
      scanning = null;
      scannedAt = Date.now();
    },
    retry: async (path) => {
      const at = files.findIndex((f) => f.path === path);
      if (at < 0) throw new Error(`見つかっていないファイルです: ${path}`);
      if (fake.nextRetry) {
        files = files.map((f, i) => (i === at ? fake.nextRetry! : f));
        fake.nextRetry = null;
      }
      return status();
    },
    addPath: async (format) => {
      const path = fake.nextPick;
      fake.nextPick = null;
      if (path && !extra[format].includes(path)) extra[format].push(path);
      return status();
    },
    removePath: async (format, path) => {
      extra[format] = extra[format].filter((p) => p !== path);
      return status();
    },
  };
  return fake;
}
