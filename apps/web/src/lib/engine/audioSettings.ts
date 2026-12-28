/**
 * The audio settings and the transport (D5-1b, #231) as the web app shows
 * them: pure helpers over the D5 engine contract in `./engine`.
 */
import type { AudioDevice, AudioSettings, EngineStatus } from './engine';
import type { MessageKey, Translate } from '../i18n/i18n';

/** Bars are 1-based, `endBar` exclusive (`EngineMeters.loop`). */
export type LoopRange = { startBar: number; endBar: number };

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
 * The input the settings open, with the channels it has in their mode (#257).
 * Shared: like {@link chosenDevice}. Exclusive: only the one chosen, and only
 * if it can be opened alone (the engine takes no other one in its place).
 */
export function chosenInput(
  devices: readonly AudioDevice[],
  settings: Pick<AudioSettings, 'input' | 'inputMode'>,
): AudioDevice | undefined {
  const device = chosenDevice(devices, settings.input);
  if (settings.inputMode !== 'exclusive') return device;
  if (settings.input !== null && device?.id !== settings.input) {
    return undefined;
  }
  return device?.exclusive
    ? { ...device, channels: device.exclusive.channels }
    : undefined;
}

/** Why the engine could not use the input (its `InputFault`). */
const INPUT_FAULTS: Record<string, MessageKey> = {
  inUse: 'audio.inputFault.inUse',
  notAllowed: 'audio.inputFault.notAllowed',
  absent: 'audio.inputFault.absent',
  unsupported: 'audio.inputFault.unsupported',
  noChannel: 'audio.inputFault.noChannel',
};

const INPUT_FAULT = /^(?:Error: )?input (\w+): /;

/** The reason in an error like 「input inUse: …」 (the desktop's), or null. */
export function inputFault(error: unknown): string | null {
  return INPUT_FAULT.exec(String(error))?.[1] ?? null;
}

/** An engine error for people: an input's fault in words, else its message. */
export function engineErrorText(error: unknown, t: Translate): string {
  const reason = inputFault(error);
  const key =
    reason !== null && Object.hasOwn(INPUT_FAULTS, reason)
      ? INPUT_FAULTS[reason]
      : undefined;
  return key ? t(key) : String(error).replace(INPUT_FAULT, '');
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
        channels: device.channels ?? '—',
        rate: device.defaultSampleRate
          ? sampleRateLabel(device.defaultSampleRate)
          : '—',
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
