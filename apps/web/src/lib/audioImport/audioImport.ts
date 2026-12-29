/**
 * Importing audio files as clips (D12, #334; docs/import-design.md): the
 * desktop's `import_*` commands. The files the person picked or dropped are
 * a batch kept there; the page knows its number, each file's place in it
 * and name, never a path.
 */
import type { DesktopInvoke } from '../sync/desktopSync';

/** Where a file is damaged, in seconds (the first place of each kind). */
export interface ImportDamage {
  /** Something is missing: the rest comes too early. */
  shiftedAt?: number;
  /** Silent there, the rest in place. */
  holeAt?: number;
  /** It ends there. */
  cutAt?: number;
}

/** A file that was read. */
export interface ImportInfo {
  rate: number;
  channels: number;
  frames: number;
  /** dB for the clip (the file was over 0 dB). */
  gain: number;
  /** … over what a clip's gain can give back. */
  quieter: boolean;
  sourceChannels: number;
  /** An MP3 that may begin about 25 ms late. */
  delayUnknown: boolean;
  damage: ImportDamage | null;
}

export type ImportFile = { id: number; name: string } & (
  | { state: 'waiting' | 'cancelled' }
  | { state: 'reading'; progress: number }
  | { state: 'read' | 'storing'; info: ImportInfo }
  | { state: 'failed'; reason: string; message: string }
  | { state: 'stored'; info: ImportInfo; blob: string }
);

export interface ImportBatch {
  batch: number;
  files: ImportFile[];
}

/** Bytes: how much too much the files are, need, and all clips may take. */
export interface TooMuch {
  over: number;
  needs: number;
  limit: number;
}

export type ImportStored = TooMuch | { files: ImportFile[] };

/** The pointer in physical pixels of the page, and whether Alt is down. */
export interface DropPlace {
  x: number;
  y: number;
  alt: boolean;
}

export interface ImportDrag extends DropPlace {
  files: string[];
  folder: boolean;
}

export interface ImportDrops {
  seq: number;
  drag: ImportDrag | null;
  dropped: (DropPlace & { batch: ImportBatch; folder: boolean }) | null;
}

export interface ImportCommands {
  /** The file picker; null when it was closed. */
  pick(): Promise<ImportBatch | null>;
  start(batch: number): Promise<ImportBatch>;
  status(batch: number): Promise<ImportBatch>;
  /** 「やめる」: one file, or all. */
  cancel(batch: number, file?: number): Promise<ImportBatch>;
  /** Into `blobs/`: all of `files`, or none. */
  store(batch: number, files: number[]): Promise<ImportStored>;
  discard(batch: number): Promise<void>;
  /** What is dragged over the window: a long poll (null = as it is now). */
  drops(after: number | null): Promise<ImportDrops>;
}

export function desktopImports(invoke: DesktopInvoke): ImportCommands {
  return {
    pick: () => invoke('import_pick', {}) as Promise<ImportBatch | null>,
    start: (batch) => invoke('import_start', { batch }) as Promise<ImportBatch>,
    status: (batch) =>
      invoke('import_status', { batch }) as Promise<ImportBatch>,
    cancel: (batch, file) =>
      invoke('import_cancel', { batch, file }) as Promise<ImportBatch>,
    store: (batch, files) =>
      invoke('import_store', { batch, files }) as Promise<ImportStored>,
    discard: (batch) => invoke('import_discard', { batch }) as Promise<void>,
    drops: (after) => invoke('import_drops', { after }) as Promise<ImportDrops>,
  };
}
