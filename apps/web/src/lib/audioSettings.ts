/**
 * The D5-1 audio settings and transport (#231) as the web app sees them.
 *
 * The contract (commands and fields) is the one on issue #231: session B
 * adds them to the desktop and to `lib/engine/` in D5-1a. Until that lands
 * the new types live here, as `EngineHello` / `EngineMeters` / `EngineCommands`
 * with the D5 fields added, and move into `lib/engine/engine.ts` afterwards.
 */
import type {
  EngineCommands,
  EngineHello,
  EngineMeters,
  EngineMethod,
  EngineStatus,
} from './engine/engine';
import type { DesktopInvoke } from './sync/desktopSync';
import type { MessageKey, Translate } from './i18n/i18n';

export type AudioDevice = {
  id: string;
  name: string;
  isDefault: boolean;
  sampleRates: number[];
  defaultSampleRate: number;
  channels: number;
  /** 'f32' | 'i16' | 'i32' | 'u16' | … */
  formats: string[];
};

export type AudioDevices = { outputs: AudioDevice[]; inputs: AudioDevice[] };

/** Saved per installation (`audio.json`); `null` = the default. */
export type AudioSettings = {
  output: string | null;
  input: string | null;
  sampleRate: number | null;
  bufferFrames: number | null;
};

export type AudioHello = EngineHello & {
  outputId?: string | null;
  /** The sample format in use. */
  format?: string;
  /** The chosen output was not found: the default is used. */
  fallback?: boolean;
  requestedBufferFrames?: number | null;
};

/** Bars are 1-based, `endBar` exclusive. */
export type LoopRange = { startBar: number; endBar: number };

export type AudioMeters = EngineMeters & {
  underruns10m?: number;
  click?: boolean;
  loop?: LoopRange | null;
};

export type AudioStatus = Omit<EngineStatus, 'hello' | 'meters'> & {
  hello: AudioHello | null;
  meters: AudioMeters | null;
};

export type AudioMethod =
  EngineMethod | 'transport.loop' | 'transport.click' | 'test.tone';

/** The engine commands D5-1 adds (`engine_devices`, …) on top of D4's. */
export interface AudioEngine extends Omit<
  EngineCommands,
  'start' | 'restart' | 'status' | 'call'
> {
  start(): Promise<AudioStatus>;
  restart(): Promise<AudioStatus>;
  status(): Promise<AudioStatus>;
  call(method: AudioMethod, params?: Record<string, unknown>): Promise<unknown>;
  devices(): Promise<AudioDevices>;
  audioSettings(): Promise<AudioSettings>;
  setAudio(settings: AudioSettings): Promise<AudioStatus>;
}

export function desktopAudio(invoke: DesktopInvoke): AudioEngine {
  return {
    start: () => invoke('engine_start') as Promise<AudioStatus>,
    restart: () => invoke('engine_restart') as Promise<AudioStatus>,
    status: () => invoke('engine_status') as Promise<AudioStatus>,
    call: (method, params) => invoke('engine_call', { method, params }),
    devices: () => invoke('engine_devices') as Promise<AudioDevices>,
    audioSettings: () =>
      invoke('engine_audio_settings') as Promise<AudioSettings>,
    setAudio: (settings) =>
      invoke('engine_set_audio', { settings }) as Promise<AudioStatus>,
  };
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  output: null,
  input: null,
  sampleRate: null,
  bufferFrames: null,
};

/** The buffer sizes offered (frames); `null` = the device's. */
export const BUFFER_CHOICES = [64, 128, 256, 512, 1024] as const;

/** Windows' shared-mode period: no callback gets shorter than this. */
export const SHARED_PERIOD_MS = 10;

/** 「48 kHz」 / 「44.1 kHz」. */
export function sampleRateLabel(rate: number): string {
  const k = rate / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)} kHz`;
}

/** The output latency in ms (one decimal), or null when it is not known. */
export function outputLatencyMs(
  frames: number | null | undefined,
  sampleRate: number | null | undefined,
): number | null {
  if (!frames || !sampleRate || !(sampleRate > 0)) return null;
  return Math.round((frames / sampleRate) * 10000) / 10;
}

/** The sample rates to offer for an output (its own, else the usual ones). */
export function rateChoices(device: AudioDevice | undefined): number[] {
  const rates = device?.sampleRates.length
    ? device.sampleRates
    : [44100, 48000, 96000];
  return [...new Set(rates)].sort((a, b) => a - b);
}

/** The device a setting names, or the default one when it names none. */
export function chosenDevice(
  devices: readonly AudioDevice[],
  id: string | null,
): AudioDevice | undefined {
  return (
    (id !== null ? devices.find((d) => d.id === id) : undefined) ??
    devices.find((d) => d.isDefault) ??
    devices[0]
  );
}

/**
 * A device's name in a select; Windows may list several with one name
 * (「ライン」), so those get their channels and rate.
 */
export function deviceLabel(
  device: AudioDevice,
  all: readonly AudioDevice[],
  t: Translate,
): string {
  const twins = all.filter((d) => d.name === device.name).length > 1;
  return twins
    ? t('audio.deviceDetail', {
        name: device.name,
        channels: device.channels,
        rate: sampleRateLabel(device.defaultSampleRate),
      })
    : device.name;
}

/** The engine state's words (the chip on the page and the status line). */
export const AUDIO_STATE_LABELS: Record<EngineStatus['state'], MessageKey> = {
  stopped: 'audio.state.stopped',
  starting: 'audio.state.starting',
  running: 'audio.state.running',
  restarting: 'audio.state.restarting',
  down: 'audio.state.down',
};

/**
 * Beats per bar from a time signature like 「6/8」 (4 when unknown or
 * outside the engine's `transport.tempo` range, 1–16).
 */
export function beatsPerBar(timeSig: string | undefined): number {
  const m = /^(\d{1,2})\/\d{1,2}$/.exec(timeSig?.trim() ?? '');
  const n = m ? Number(m[1]) : 4;
  return n >= 1 && n <= 16 ? n : 4;
}

export const TICKS_PER_BEAT = 960;

/** The transport's 「001.1.000」 (bar . beat . tick) from the seconds. */
export function barBeatTick(
  seconds: number,
  bpm: number,
  beats: number,
): string {
  const total = Math.max(0, (seconds * bpm) / 60) + 1e-9;
  const whole = Math.floor(total);
  const bar = Math.floor(whole / beats) + 1;
  const beat = (whole % beats) + 1;
  const tick = Math.min(
    TICKS_PER_BEAT - 1,
    Math.floor((total - whole) * TICKS_PER_BEAT),
  );
  return `${String(bar).padStart(3, '0')}.${beat}.${String(tick).padStart(3, '0')}`;
}

/** A loop the person typed (inclusive bars) as the engine's range, or null. */
export function loopRange(first: number, last: number): LoopRange | null {
  if (!Number.isInteger(first) || !Number.isInteger(last)) return null;
  if (first < 1 || last < first || last > 9999) return null;
  return { startBar: first, endBar: last + 1 };
}
