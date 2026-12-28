import { describe, expect, it } from 'vitest';
import {
  barBeatTick,
  beatsPerBar,
  chosenDevice,
  chosenInput,
  engineErrorText,
  inputFault,
  loopRange,
  outputLatencyMs,
  rateChoices,
  sampleRateLabel,
} from './audioSettings';
import type { AudioDevice } from './engine';
import { FAKE_DEVICES } from './fakeAudioEngine';
import { createTranslate } from '../i18n/i18n';

describe('audio settings helpers (#231 D5-1b)', () => {
  it('labels sample rates in kHz', () => {
    expect(sampleRateLabel(48000)).toBe('48 kHz');
    expect(sampleRateLabel(44100)).toBe('44.1 kHz');
    expect(sampleRateLabel(96000)).toBe('96 kHz');
  });

  it('turns a buffer into the output latency', () => {
    expect(outputLatencyMs(480, 48000)).toBe(10);
    expect(outputLatencyMs(128, 48000)).toBe(2.7);
    expect(outputLatencyMs(null, 48000)).toBeNull();
    expect(outputLatencyMs(480, 0)).toBeNull();
  });

  it('offers the device rates, sorted, else the usual ones', () => {
    expect(rateChoices(FAKE_DEVICES.outputs[1])).toEqual([44100, 48000, 96000]);
    expect(rateChoices(undefined)).toEqual([44100, 48000, 96000]);
    expect(
      rateChoices({ ...FAKE_DEVICES.outputs[0], sampleRates: [48000, 44100] }),
    ).toEqual([44100, 48000]);
  });

  it('finds the chosen device, else the default', () => {
    const outs = FAKE_DEVICES.outputs;
    expect(chosenDevice(outs, 'out-ur22c')?.id).toBe('out-ur22c');
    expect(chosenDevice(outs, null)?.id).toBe('out-realtek');
    expect(chosenDevice(outs, 'gone')?.id).toBe('out-realtek');
    expect(chosenDevice([], null)).toBeUndefined();
  });

  it('reads beats per bar from the time signature', () => {
    expect(beatsPerBar('3/4')).toBe(3);
    expect(beatsPerBar('6/8')).toBe(6);
    expect(beatsPerBar(undefined)).toBe(4);
    expect(beatsPerBar('x')).toBe(4);
    expect(beatsPerBar('16/16')).toBe(16);
    expect(beatsPerBar('17/16')).toBe(4);
  });

  it('shows bar.beat.tick from seconds', () => {
    expect(barBeatTick(0, 120, 4)).toBe('001.1.000');
    // 120 bpm: 0.5 s a beat.
    expect(barBeatTick(0.75, 120, 4)).toBe('001.2.480');
    expect(barBeatTick(2, 120, 4)).toBe('002.1.000');
    expect(barBeatTick(1.5, 120, 3)).toBe('002.1.000');
    expect(barBeatTick(-1, 120, 4)).toBe('001.1.000');
  });

  it('turns inclusive bars into the engine loop range', () => {
    expect(loopRange(1, 4)).toEqual({ startBar: 1, endBar: 5 });
    expect(loopRange(3, 3)).toEqual({ startBar: 3, endBar: 4 });
    expect(loopRange(0, 4)).toBeNull();
    expect(loopRange(5, 4)).toBeNull();
    expect(loopRange(1.5, 4)).toBeNull();
  });
});

describe('an exclusive input (#257)', () => {
  const mic: AudioDevice = {
    id: 'mic',
    name: 'mic',
    isDefault: true,
    sampleRates: [48000],
    defaultSampleRate: 48000,
    channels: 2,
    formats: ['f32'],
    exclusive: null,
  };
  const mixer: AudioDevice = {
    ...mic,
    id: 'mixer',
    isDefault: false,
    exclusive: { channels: 14, sampleRate: 44100 },
  };
  const all = [mic, mixer];

  it('has the channels of its mode, and no other in its place', () => {
    const shared = { input: 'mixer' };
    const alone = { input: 'mixer', inputMode: 'exclusive' as const };
    expect(chosenInput(all, shared)?.channels).toBe(2);
    expect(chosenInput(all, alone)?.channels).toBe(14);
    expect(chosenInput([mic], shared)?.id).toBe('mic');
    expect(chosenInput([mic], alone)).toBeUndefined();
    // The default one, which cannot be opened alone.
    expect(chosenInput(all, { ...alone, input: null })).toBeUndefined();
  });

  it('says a fault in words, another error as it is', () => {
    const t = createTranslate('ja');
    expect(inputFault('input inUse: another app')).toBe('inUse');
    expect(inputFault(new Error('input absent: gone'))).toBe('absent');
    expect(inputFault('the input is opening')).toBeNull();
    expect(engineErrorText('input noChannel: 15', t)).toBe(
      '選んだチャンネルが、この入力にはありません',
    );
    expect(engineErrorText('input other: 0x88890001', t)).toBe(
      'input other: 0x88890001',
    );
    expect(engineErrorText('no output', t)).toBe('no output');
  });
});
