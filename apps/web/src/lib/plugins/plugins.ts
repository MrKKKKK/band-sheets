/**
 * The plugins on this device (D7-2, docs/mix-design.md §3 「探す」): the
 * desktop's `plugins_*` commands (apps/desktop/src/plugins.rs) and what the
 * settings page (設定 › プラグイン) shows of them. Every file is loaded by
 * the engine in a process of its own, so a plugin that crashes or hangs
 * only marks its file 「読み込みで止まった」.
 */
import type { MessageKey } from '../i18n/i18n';
import type { DesktopInvoke } from '../sync/desktopSync';

export type PluginFormat = 'vst3' | 'clap' | 'vst2';
export type PluginKind = 'effect' | 'instrument' | 'other';

export interface PluginInfo {
  format: PluginFormat;
  /** The VST3 class id or the CLAP plugin id. */
  id: string;
  name: string;
  vendor: string;
  kind: PluginKind;
}

/** What loading a file gave (`reason`: `timeout` / `crash` / `error`). */
export type PluginOutcome =
  | { state: 'ok'; plugins: PluginInfo[] }
  | { state: 'failed'; reason: string; detail?: string }
  | { state: 'vst2' };

export type PluginFile = {
  path: string;
  format: PluginFormat;
  modified: number;
  size: number;
} & PluginOutcome;

export interface PluginPlace {
  path: string;
  /** A standard folder: cannot be taken off. */
  default: boolean;
}

export interface PluginsStatus {
  paths: { vst3: PluginPlace[]; clap: PluginPlace[] };
  files: PluginFile[];
  /** While a search runs. */
  scanning: { done: number; total: number } | null;
  /** When the last search ended (ms since the epoch); null = never. */
  scannedAt: number | null;
  /** Why the last search could not list the folders. */
  error: string | null;
}

export type PathFormat = 'vst3' | 'clap';

export interface PluginCommands {
  status(): Promise<PluginsStatus>;
  /** Starts a search (nothing when one runs); answers at once. */
  scan(): Promise<PluginsStatus>;
  /** Loads one file again and waits for it. */
  retry(path: string): Promise<PluginsStatus>;
  /** The folder picker; cancelled = no change. */
  addPath(format: PathFormat): Promise<PluginsStatus>;
  removePath(format: PathFormat, path: string): Promise<PluginsStatus>;
}

export function desktopPlugins(invoke: DesktopInvoke): PluginCommands {
  return {
    status: () => invoke('plugins_status') as Promise<PluginsStatus>,
    scan: () => invoke('plugins_scan', {}) as Promise<PluginsStatus>,
    retry: (path) =>
      invoke('plugins_retry', { path }) as Promise<PluginsStatus>,
    addPath: (format) =>
      invoke('plugins_add_path', { format }) as Promise<PluginsStatus>,
    removePath: (format, path) =>
      invoke('plugins_remove_path', { format, path }) as Promise<PluginsStatus>,
  };
}

export type PluginRowState = 'usable' | 'failed' | 'vst2' | 'empty';

/** One line of the table: a plugin, or a file that gave none. */
export interface PluginRow {
  key: string;
  name: string;
  format: PluginFormat;
  kind: PluginKind | null;
  state: PluginRowState;
  file: PluginFile;
  plugin: PluginInfo | null;
}

/** The file's name without its folder (and without `.vst3` / `.clap`). */
export function fileLabel(path: string, keepExtension = false): string {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  return keepExtension ? name : name.replace(/\.(vst3|clap)$/i, '');
}

const collator = new Intl.Collator('ja', { numeric: true });

/** The table's lines, by name: each plugin of a file that loaded, and one
 * line for a file that failed, holds no plugin or is VST2. */
export function pluginRows(files: readonly PluginFile[]): PluginRow[] {
  const rows: PluginRow[] = [];
  for (const file of files) {
    if (file.state === 'ok' && file.plugins.length > 0) {
      file.plugins.forEach((plugin, i) =>
        rows.push({
          key: `${file.path}#${i}`,
          name: plugin.name || fileLabel(file.path),
          format: file.format,
          kind: plugin.kind,
          state: 'usable',
          file,
          plugin,
        }),
      );
    } else {
      rows.push({
        key: file.path,
        name: fileLabel(file.path, file.state === 'vst2'),
        format: file.format,
        kind: null,
        state:
          file.state === 'ok'
            ? 'empty'
            : file.state === 'failed'
              ? 'failed'
              : 'vst2',
        file,
        plugin: null,
      });
    }
  }
  return rows.sort(
    (a, b) => collator.compare(a.name, b.name) || a.key.localeCompare(b.key),
  );
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** The rows whose name (or vendor) holds `query`. */
export function filterRows(
  rows: readonly PluginRow[],
  query: string,
): PluginRow[] {
  const q = fold(query.trim());
  if (!q) return [...rows];
  return rows.filter(
    (r) => fold(r.name).includes(q) || fold(r.plugin?.vendor ?? '').includes(q),
  );
}

export const FORMAT_LABELS: Record<PluginFormat, string> = {
  vst3: 'VST3',
  clap: 'CLAP',
  vst2: 'VST2',
};

export const KIND_LABELS: Record<PluginKind, MessageKey> = {
  effect: 'plugins.kind.effect',
  instrument: 'plugins.kind.instrument',
  other: 'plugins.kind.other',
};

export const STATE_LABELS: Record<PluginRowState, MessageKey> = {
  usable: 'plugins.state.usable',
  failed: 'plugins.state.failed',
  vst2: 'plugins.state.vst2',
  empty: 'plugins.state.empty',
};

/** Why a file failed, as the page says it. */
export function failedReason(
  file: PluginFile,
): { key: MessageKey; detail: string } | null {
  if (file.state !== 'failed') return null;
  const detail = file.detail ?? '';
  switch (file.reason) {
    case 'timeout':
      return { key: 'plugins.reason.timeout', detail };
    case 'crash':
      return { key: 'plugins.reason.crash', detail };
    default:
      return { key: 'plugins.reason.error', detail };
  }
}
