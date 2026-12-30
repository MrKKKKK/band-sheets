/**
 * Writing the song to an audio file (#328, docs/export-design.md): the
 * desktop's `export_*` commands. One file at a time; where it goes is
 * chosen in the desktop's own dialog, the page never names a path.
 */
import type { EngineMethod, InsertEditor } from '../engine/engine';
import type { DesktopInvoke } from '../sync/desktopSync';

export type ExportBits = 16 | 24 | 32;
export type ExportRate = 44100 | 48000 | 96000;
export const EXPORT_BITS: readonly ExportBits[] = [16, 24, 32];
export const EXPORT_RATES: readonly ExportRate[] = [44100, 48000, 96000];

/** What was chosen last, and where the file would go. */
export interface ExportTarget {
  bits: ExportBits;
  rate: ExportRate;
  path: string;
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
  bits: number;
  /** Bytes. */
  size: number;
  /** LUFS, dBFS and dBTP before rounding to `bits`; null = silence. */
  loudness: number | null;
  samplePeak: number | null;
  truePeak: number | null;
  /** In how many places a sample is over 0 dBFS, and the first one's frame. */
  overs: number;
  firstOver: number | null;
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

export interface ExportRequest {
  song: string;
  bits: ExportBits;
  rate: ExportRate;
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
  pick(song: string, title: string): Promise<ExportPicked | null>;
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
    pick: (song, title) =>
      invoke('export_pick', { song, title }) as Promise<ExportPicked | null>,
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

/** What the master has to come down by, in dB, rounded up to 0.1. */
export function lowerBy(result: ExportResult): number {
  const over =
    levelOf(result) === 'clipped'
      ? (result.samplePeak ?? 0)
      : (result.truePeak ?? result.samplePeak ?? 0) + 1;
  return Math.max(0.1, Math.ceil(Math.round(over * 100) / 10) / 10);
}
