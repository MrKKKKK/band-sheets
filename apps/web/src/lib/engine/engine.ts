/**
 * The audio engine (D4 spike, #226) as the desktop app's audio page sees
 * it: `engine_*` commands (apps/desktop/src/engine.rs) over the separate
 * `ice-engine` process. Only commands and meter values travel; the sound
 * stays in the engine.
 */
import type { DesktopInvoke } from '../sync/desktopSync';

export type EngineState =
  'stopped' | 'starting' | 'running' | 'restarting' | 'down';

/** The engine's `engine.hello`: its output. */
export interface EngineHello {
  name: string;
  version: string;
  protocol: number;
  host: string;
  device: string;
  sampleRate: number;
  channels: number;
  bufferFrames: number | null;
  /** Why it has no output (it still runs and answers). */
  error: string | null;
  maxProjects: number;
}

/** `engine.meters`: peaks (0 … 1) since the last one, and the transport. */
export interface EngineMeters {
  playing: boolean;
  seconds: number;
  callbacks: number;
  /** Frames of the last audio callback (the real buffer size). */
  bufferFrames: number;
  underruns: number;
  outputLost: boolean;
  master: [number, number];
  projects: Record<string, [number, number]>;
}

export interface EngineStatus {
  state: EngineState;
  hello: EngineHello | null;
  meters: EngineMeters | null;
  lastExit: string | null;
  crashes: number;
  restartMs: number | null;
}

/** What the page may ask (the desktop allows only these). */
export type EngineMethod =
  | 'engine.ping'
  | 'engine.status'
  | 'transport.play'
  | 'transport.stop'
  | 'transport.seek'
  | 'transport.tempo'
  | 'project.set'
  | 'project.remove'
  | 'master.gain'
  | 'debug.crash';

export interface EngineCommands {
  start(): Promise<EngineStatus>;
  restart(): Promise<EngineStatus>;
  status(): Promise<EngineStatus>;
  call(
    method: EngineMethod,
    params?: Record<string, unknown>,
  ): Promise<unknown>;
}

export function desktopEngine(invoke: DesktopInvoke): EngineCommands {
  return {
    start: () => invoke('engine_start') as Promise<EngineStatus>,
    restart: () => invoke('engine_restart') as Promise<EngineStatus>,
    status: () => invoke('engine_status') as Promise<EngineStatus>,
    call: (method, params) => invoke('engine_call', { method, params }),
  };
}

/** The two projects the page mixes into one master (D8's buses). */
export const SPIKE_PROJECTS = [
  { id: 'spike-a', label: 'プロジェクト A', tone: 'ラ（A4）' },
  { id: 'spike-b', label: 'プロジェクト B', tone: 'ド♯（C♯5）' },
] as const;

/** The meter's floor in dBFS. */
export const METER_FLOOR_DB = -60;

/** A peak (0 … 1) in dBFS, floored at {@link METER_FLOOR_DB}. */
export function peakDb(peak: number): number {
  if (!(peak > 0)) return METER_FLOOR_DB;
  return Math.max(METER_FLOOR_DB, 20 * Math.log10(peak));
}

/** How full a meter is (0 … 100) for a peak, linear in dB. */
export function meterPercent(peak: number): number {
  return Math.min(
    100,
    ((peakDb(peak) - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100,
  );
}

/** 「−12 dB」 / 「−∞」 for a peak. */
export function dbLabel(peak: number): string {
  if (!(peak > 0) || peakDb(peak) <= METER_FLOOR_DB) return '−∞';
  return `${Math.round(peakDb(peak)).toString().replace('-', '−')} dB`;
}

/** 「3 小節 2 拍目 ・ 0:05.2」 from the engine's seconds. */
export function positionLabel(
  seconds: number,
  bpm: number,
  beatsPerBar: number,
): string {
  const beats = Math.floor((seconds * bpm) / 60 + 1e-9);
  const bar = Math.floor(beats / beatsPerBar) + 1;
  const beat = (beats % beatsPerBar) + 1;
  const min = Math.floor(seconds / 60);
  const sec = (seconds - min * 60).toFixed(1).padStart(4, '0');
  return `${bar} 小節 ${beat} 拍目 ・ ${min}:${sec}`;
}

/** A buffer in frames as milliseconds at `sampleRate`, one decimal. */
export function bufferMs(frames: number, sampleRate: number): string {
  if (!(sampleRate > 0)) return '—';
  return `${((frames / sampleRate) * 1000).toFixed(1)} ms`;
}

export const STATE_LABELS: Record<EngineState, string> = {
  stopped: '止まっています',
  starting: '起動しています',
  running: '動作中',
  restarting: '再起動しています',
  down: '止まっています（再起動を待っています）',
};
