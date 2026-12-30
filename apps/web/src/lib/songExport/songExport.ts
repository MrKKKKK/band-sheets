/**
 * Writing the song to an audio file (#328, docs/export-design.md): the
 * desktop's `export_*` commands. One file at a time; where it goes is
 * chosen in the desktop's own dialog, the page never names a path.
 */
import type { EngineMethod, InsertEditor } from '../engine/engine';
import type { DesktopInvoke } from '../sync/desktopSync';

export type ExportBits = 16 | 24 | 32;
export type ExportRate = 44100 | 48000 | 96000;
export type ExportFormat = 'wav' | 'flac' | 'mp3' | 'aac';
export type ExportKbps = 128 | 192 | 256 | 320;

/** The kind of file. Both numbers are kept, whichever the format uses. */
export interface ExportChoice {
  format: ExportFormat;
  bits: ExportBits;
  kbps: ExportKbps;
  rate: ExportRate;
  /** To the target loudness; else as it is. */
  align: boolean;
  /** The target (LUFS), kept while it is not used. */
  lufs: number;
}

export const DEFAULT_LUFS = -14;
/** The targets offered by name; any other is typed. */
export const EXPORT_LUFS: readonly number[] = [DEFAULT_LUFS, -16, -9];
export const MIN_LUFS = -40;
export const MAX_LUFS = -5;

export const lufsOk = (lufs: number) => lufs >= MIN_LUFS && lufs <= MAX_LUFS;

/** What each format offers; `bits` or `kbps`, never both. */
export const EXPORT_FORMATS: Record<
  ExportFormat,
  {
    extension: string;
    bits?: readonly ExportBits[];
    kbps?: readonly ExportKbps[];
    rates: readonly ExportRate[];
  }
> = {
  wav: { extension: 'wav', bits: [16, 24, 32], rates: [44100, 48000, 96000] },
  flac: { extension: 'flac', bits: [16, 24], rates: [44100, 48000, 96000] },
  mp3: { extension: 'mp3', kbps: [128, 192, 256, 320], rates: [44100, 48000] },
  aac: { extension: 'm4a', kbps: [128, 192, 256, 320], rates: [44100, 48000] },
};

/** What was chosen last, and where the file would go. */
export interface ExportTarget extends ExportChoice {
  path: string;
}

/** Another format: what it lacks becomes the nearest it has. */
export function withFormat(
  target: ExportTarget,
  format: ExportFormat,
): ExportTarget {
  const { extension, bits, rates } = EXPORT_FORMATS[format];
  return {
    ...target,
    format,
    bits: !bits || bits.includes(target.bits) ? target.bits : 24,
    rate: rates.includes(target.rate) ? target.rate : 48000,
    path: target.path.replace(/\.[^.\\/]*$/, '') + `.${extension}`,
  };
}

export type ExportPhase =
  | 'preparing'
  | 'writing'
  /** The file is made from what was written, and measured. */
  | 'finishing'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface ExportResult {
  frames: number;
  rate: number;
  format: ExportFormat;
  /** One of the two, as the format has it. */
  bits: number | null;
  kbps: number | null;
  /** Bytes. */
  size: number;
  /** LUFS, dBFS and dBTP before the file was made; null = silence. */
  loudness: number | null;
  samplePeak: number | null;
  truePeak: number | null;
  /** In how many places a sample is over 0 dBFS, and the first one's frame. */
  overs: number;
  firstOver: number | null;
  /** The target loudness and the dB it took (null for silence). */
  lufs: number | null;
  gain: number | null;
  /** The peaks reached −1 dBTP before the target was. */
  capped: boolean;
  /** Some plugin is later than the delays can make up for. */
  latencyCapped: boolean;
  /** Inserts that stopped meanwhile, by project and chain. */
  inserts: Record<string, Record<string, Record<string, string>>>;
}

export type ExportInsertState = 'missing' | 'waiting' | 'stopped' | 'failed';

/** An insert that is passed by. */
export type ExportInsert = InsertEditor & { state: ExportInsertState };

export interface ExportFailure {
  reason:
    | 'plugin'
    | 'engine'
    | 'full'
    | 'cannotWrite'
    | 'empty'
    | 'tooLong'
    /** This PC cannot write the format. */
    | 'noEncoder'
    | 'other';
  message: string;
  insert: InsertEditor | null;
  /** Bytes the disk lacks, when known. */
  short: number | null;
}

/** `export_status`. */
export interface ExportView {
  id: number;
  /** The song's id. */
  song: string;
  path: string;
  phase: ExportPhase;
  /** 0–1 of the phase. */
  progress: number;
  elapsedMs: number;
  plugins: number;
  clips: number;
  /** What did not get into the file, or not as it should. */
  notes: {
    inserts: ExportInsert[];
    clips: { id: string; state: 'waiting' | 'failed' }[];
  };
  result: ExportResult | null;
  failure: ExportFailure | null;
}

export interface ExportCall {
  method: EngineMethod;
  params: Record<string, unknown>;
}

export interface ExportRequest extends ExportChoice {
  song: string;
  /** The chart's end in ticks. */
  endTick: number;
  /** About how long the song is (for the room it takes). */
  seconds: number;
  /** The song as the calls the playing engine would get. */
  calls: ExportCall[];
  /** Inserts to pass by. */
  skip: InsertEditor[];
}

export type ExportPicked =
  { path: string } | { refused: 'syncFolder' | 'exists' };

export interface ExportCommands {
  target(song: string, title: string): Promise<ExportTarget>;
  /** 「名前を付けて保存」; null when it was closed. */
  pick(
    song: string,
    title: string,
    format: ExportFormat,
  ): Promise<ExportPicked | null>;
  /** Writes to the place picked last. */
  start(request: ExportRequest): Promise<ExportView>;
  /** The file being written, or the last one until `dismiss`. */
  status(): Promise<ExportView | null>;
  cancel(): Promise<void>;
  dismiss(): Promise<void>;
  /** 「フォルダーを開く」. */
  reveal(): Promise<void>;
}

export function desktopExports(invoke: DesktopInvoke): ExportCommands {
  return {
    target: (song, title) =>
      invoke('export_target', { song, title }) as Promise<ExportTarget>,
    pick: (song, title, format) =>
      invoke('export_pick', {
        song,
        title,
        format,
      }) as Promise<ExportPicked | null>,
    start: (request) =>
      invoke('export_start', { request }) as Promise<ExportView>,
    status: () => invoke('export_status', {}) as Promise<ExportView | null>,
    cancel: () => invoke('export_cancel', {}) as Promise<void>,
    dismiss: () => invoke('export_dismiss', {}) as Promise<void>,
    reveal: () => invoke('export_reveal', {}) as Promise<void>,
  };
}

export const isOver = (phase: ExportPhase) =>
  phase === 'done' || phase === 'failed' || phase === 'cancelled';

/** The writing's share of the whole, as the taskbar counts it. */
const WRITING_SHARE = 0.9;

/** How far the whole file is, in %; null while it is being prepared. */
export function wholePercent(view: ExportView): number | null {
  if (view.phase === 'writing')
    return Math.round(view.progress * WRITING_SHARE * 100);
  if (view.phase === 'finishing')
    return Math.round(
      (WRITING_SHARE + view.progress * (1 - WRITING_SHARE)) * 100,
    );
  return null;
}

/**
 * `clipped`: samples were cut off in the file; `risky`: it is whole, but a
 * player or a conversion may clip it.
 */
export function levelOf(result: ExportResult): 'ok' | 'risky' | 'clipped' {
  if (result.overs > 0 && result.bits !== 32) return 'clipped';
  if (result.overs > 0 || (result.truePeak ?? -Infinity) > 0) return 'risky';
  return 'ok';
}

/** How much quieter than its target the file is, in LU; 0 = it is met. */
export function shortBy(result: ExportResult): number {
  if (!result.capped || result.lufs === null || result.loudness === null)
    return 0;
  return Math.max(0, Math.round((result.lufs - result.loudness) * 10) / 10);
}

/** What the master has to come down by, in dB, rounded up to 0.1. */
export function lowerBy(result: ExportResult): number {
  const over =
    levelOf(result) === 'clipped'
      ? (result.samplePeak ?? 0)
      : (result.truePeak ?? result.samplePeak ?? 0) + 1;
  return Math.max(0.1, Math.ceil(Math.round(over * 100) / 10) / 10);
}
