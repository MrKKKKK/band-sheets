/**
 * Writing the song to an audio file (#328, docs/export-design.md): the
 * desktop's `export_*` commands. One file at a time; where it goes is
 * chosen in the desktop's own dialog, the page never names a path. Or its
 * stems (§9): a file per channel in a folder of their own; or a setlist's
 * songs (§10): a file each in one folder, one after the other.
 */
import type { MidiExported, MidiExportRequest } from './exportMidi';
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

/** What stems can be: the others begin with a silence of their own. */
export const STEM_FORMATS = ['wav', 'flac'] as const;

/** What stems were written as last, and where they would go. */
export interface StemsTarget {
  format: (typeof STEM_FORMATS)[number];
  bits: ExportBits;
  rate: ExportRate;
  /** The new folder, with 「(2)」 when there is one of its name. */
  path: string;
  /** The last folder of that name that is there. */
  last: string | null;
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

/** One channel's file. */
export interface ExportStem extends Pick<
  ExportResult,
  'loudness' | 'samplePeak' | 'truePeak' | 'overs' | 'firstOver'
> {
  kind: StemKind;
  id: string;
  file: string;
  size: number;
}

export interface ExportStemsResult extends Pick<
  ExportResult,
  'frames' | 'rate' | 'format' | 'bits' | 'size' | 'latencyCapped' | 'inserts'
> {
  stems: ExportStem[];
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
  /** The file, or the stems' folder. */
  path: string;
  /** How many stems it is; 0 = one file. */
  stems: number;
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
  /** One of the two once it is done. */
  result: ExportResult | null;
  stemsResult: ExportStemsResult | null;
  failure: ExportFailure | null;
  /**
   * A setlist's songs (`song` = the setlist, `path` = their folder); empty =
   * no setlist. The phase and its progress are the song's being written.
   */
  songs: ExportSetSong[];
}

/**
 * How a setlist's song is written: `same` = the setlist plays it as it is
 * written, `silent` = in another key or tempo, so without its recordings,
 * `original` = as it is written, whatever the setlist says.
 */
export type SetPlayed = 'same' | 'silent' | 'original';

export interface ExportSetSong {
  song: string;
  /** Its place in the setlist, from 1. */
  number: number;
  title: string;
  played: SetPlayed;
  file: string;
  seconds: number;
  state: 'waiting' | 'writing' | 'done' | 'failed';
  /** Of an earlier run: this one leaves it as it is. */
  kept: boolean;
  elapsedMs: number;
  notes: ExportView['notes'];
  result: ExportResult | null;
  failure: ExportFailure | null;
  /** Seconds of the song a failed one had come to. */
  at: number | null;
}

/** A setlist's songs, all at once: they go on whatever the page shows. */
export interface ExportSetRequest extends ExportChoice {
  /** The setlist's id. */
  song: string;
  /** The folder's name. */
  folder: string;
  /** Songs of the last run that failed, into its folder. */
  again: boolean;
  songs: (Pick<ExportSetSong, 'song' | 'number' | 'title' | 'played'> &
    Pick<ExportRequest, 'endTick' | 'seconds' | 'calls'>)[];
}

/** Plugins this PC lacks, and blobs that have not come. */
export interface ExportLacks {
  plugins: string[];
  blobs: string[];
}

export interface ExportCall {
  method: EngineMethod;
  params: Record<string, unknown>;
}

export type StemKind = 'track' | 'part' | 'return';

/** The channels to write, a file each. */
export interface ExportStems {
  /** The folder's name. */
  folder: string;
  /** Into the folder that is there (`StemsTarget.last`, as it was shown). */
  overwrite: string | null;
  project: string;
  /** `name` = the file's, without its extension. */
  channels: { kind: StemKind; id: string; name: string }[];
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
  stems?: ExportStems;
}

export type ExportPicked =
  { path: string } | { refused: 'syncFolder' | 'exists' };

export type StemsPicked =
  Pick<StemsTarget, 'path' | 'last'> | { refused: 'syncFolder' };

export interface ExportCommands {
  target(song: string, title: string): Promise<ExportTarget>;
  /** 「名前を付けて保存」; null when it was closed. */
  pick(
    song: string,
    title: string,
    format: ExportFormat,
  ): Promise<ExportPicked | null>;
  /** `name` = the folder's. */
  stemsTarget(song: string, name: string): Promise<StemsTarget>;
  /** Where the stems' folder is made; null when it was closed. */
  pickStems(song: string, name: string): Promise<StemsPicked | null>;
  /** `name` = the setlist's folder, made new; `path` = where it goes. */
  setTarget(set: string, name: string): Promise<ExportTarget>;
  /** Where that folder is made; null when it was closed. */
  pickSet(set: string, name: string): Promise<ExportPicked | null>;
  /** Which of them are not here. */
  lacks(wanted: ExportLacks): Promise<ExportLacks>;
  startSet(request: ExportSetRequest): Promise<ExportView>;
  /** Writes to the place picked last. */
  start(request: ExportRequest): Promise<ExportView>;
  /** The file being written, or the last one until `dismiss`. */
  status(): Promise<ExportView | null>;
  /** `remove` = a setlist's songs that were written go too. */
  cancel(remove?: boolean): Promise<void>;
  dismiss(): Promise<void>;
  /** 「フォルダーを開く」. */
  reveal(): Promise<void>;
  /** Asks for the place and writes a `.mid`; null when that was closed. */
  midi(request: MidiExportRequest): Promise<MidiExported | null>;
  /** 「フォルダーを開く」 of the last `.mid`. */
  revealMidi(): Promise<void>;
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
    stemsTarget: (song, name) =>
      invoke('export_stems_target', { song, name }) as Promise<StemsTarget>,
    pickStems: (song, name) =>
      invoke('export_pick_stems', {
        song,
        name,
      }) as Promise<StemsPicked | null>,
    setTarget: (set, name) =>
      invoke('export_set_target', { set, name }) as Promise<ExportTarget>,
    pickSet: (set, name) =>
      invoke('export_pick_set', { set, name }) as Promise<ExportPicked | null>,
    lacks: (wanted) =>
      invoke('export_lacks', { wanted }) as Promise<ExportLacks>,
    startSet: (request) =>
      invoke('export_start_set', { request }) as Promise<ExportView>,
    start: (request) =>
      invoke('export_start', { request }) as Promise<ExportView>,
    status: () => invoke('export_status', {}) as Promise<ExportView | null>,
    cancel: (remove = false) =>
      invoke('export_cancel', { remove }) as Promise<void>,
    dismiss: () => invoke('export_dismiss', {}) as Promise<void>,
    reveal: () => invoke('export_reveal', {}) as Promise<void>,
    midi: (request) =>
      invoke('export_midi', { request }) as Promise<MidiExported | null>,
    revealMidi: () => invoke('export_midi_reveal', {}) as Promise<void>,
  };
}

export const isOver = (phase: ExportPhase) =>
  phase === 'done' || phase === 'failed' || phase === 'cancelled';

/** The writing's share of the whole, as the taskbar counts it. */
const writingShare = (view: ExportView) => (view.stems > 0 ? 0.75 : 0.9);

/** Of a setlist's run: how far it is. */
export interface SetProgress {
  /** Songs of this run: the one being written (from 1), and all. */
  now: number;
  count: number;
  /** 0–1 of all of them, by their lengths. */
  whole: number;
  /** Seconds it still takes, once that can be told. */
  remaining: number | null;
}

export function setProgress(view: ExportView): SetProgress {
  const songs = view.songs.filter((s) => !s.kept);
  const of = (s: ExportSetSong) =>
    s.state === 'waiting'
      ? 0
      : s.state === 'writing'
        ? (filePercent(view) ?? 0) / 100
        : 1;
  const all = songs.reduce((n, s) => n + s.seconds, 0);
  const whole =
    all > 0 ? songs.reduce((n, s) => n + s.seconds * of(s), 0) / all : 0;
  const over = songs.filter((s) => s.state === 'done' || s.state === 'failed');
  return {
    now: Math.min(songs.length, over.length + 1),
    count: songs.length,
    whole,
    remaining:
      whole > 0.03 && view.elapsedMs >= 2000
        ? ((view.elapsedMs / whole) * (1 - whole)) / 1000
        : null,
  };
}

/** How far the whole of it is, in %; null while a file is being prepared. */
export const wholePercent = (view: ExportView): number | null =>
  view.songs.length > 0
    ? Math.round(setProgress(view).whole * 100)
    : filePercent(view);

/** How far the file being written is, in %; null while it is prepared. */
export function filePercent(view: ExportView): number | null {
  const writing = writingShare(view);
  if (view.phase === 'writing')
    return Math.round(view.progress * writing * 100);
  if (view.phase === 'finishing')
    return Math.round((writing + view.progress * (1 - writing)) * 100);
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

/** The stems whose samples were cut off (32 bits keep them). */
export const clippedStems = (result: ExportStemsResult): ExportStem[] =>
  result.bits === 32 ? [] : result.stems.filter((s) => s.overs > 0);

/** `levelOf` whatever was written; null = it is not done. */
export function levelOfView(
  view: ExportView,
): ReturnType<typeof levelOf> | null {
  if (view.songs.length > 0) {
    const songs = view.songs.map(setSongLevel);
    return songs.includes('failed') || songs.includes('clipped')
      ? 'clipped'
      : songs.includes('risky') || songs.includes('short')
        ? 'risky'
        : 'ok';
  }
  if (view.stemsResult)
    return clippedStems(view.stemsResult).length > 0 ? 'clipped' : 'ok';
  return view.result && levelOf(view.result);
}

/** What became of a setlist's song; null = it was not written (yet). */
export function setSongLevel(
  song: ExportSetSong,
): 'ok' | 'short' | 'risky' | 'clipped' | 'failed' | null {
  if (song.state === 'failed') return 'failed';
  if (!song.result) return null;
  const level = levelOf(song.result);
  return level === 'ok' && shortBy(song.result) > 0 ? 'short' : level;
}

/** How much quieter than its target the file is, in LU; 0 = it is met. */
export function shortBy(result: ExportResult): number {
  if (!result.capped || result.lufs === null || result.loudness === null)
    return 0;
  return Math.max(0, Math.round((result.lufs - result.loudness) * 10) / 10);
}

/** 0.1 dB steps, up. */
const upTo01 = (db: number) =>
  Math.max(0.1, Math.ceil(Math.round(db * 100) / 10) / 10);

/** What a stem's fader has to come down by. */
export const lowerStemBy = (stem: ExportStem) => upTo01(stem.samplePeak ?? 0);

/** What the master has to come down by, in dB, rounded up to 0.1. */
export function lowerBy(result: ExportResult): number {
  const over =
    levelOf(result) === 'clipped'
      ? (result.samplePeak ?? 0)
      : (result.truePeak ?? result.samplePeak ?? 0) + 1;
  return upTo01(over);
}
