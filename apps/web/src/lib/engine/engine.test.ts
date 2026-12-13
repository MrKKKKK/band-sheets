import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUDIO_SETTINGS,
  bufferMs,
  dbLabel,
  desktopEngine,
  meterPercent,
  peakDb,
  positionLabel,
} from './engine';
import { createFakeEngine } from './fakeEngine';

describe('engine helpers', () => {
  it('reads peaks in dB with a floor', () => {
    expect(peakDb(1)).toBe(0);
    expect(peakDb(0.5)).toBeCloseTo(-6.02, 2);
    expect(peakDb(0)).toBe(-60);
    expect(peakDb(1e-9)).toBe(-60);
    expect(meterPercent(1)).toBe(100);
    expect(meterPercent(0)).toBe(0);
    expect(meterPercent(0.001)).toBeCloseTo(0, 5);
    expect(meterPercent(0.1)).toBeCloseTo(66.67, 1);
    expect(dbLabel(0.125)).toBe('−18 dB');
    expect(dbLabel(0)).toBe('−∞');
  });

  it('names the position in bars and beats', () => {
    expect(positionLabel(0, 120, 4)).toBe('1 小節 1 拍目 ・ 0:00.0');
    // 120 bpm: a beat is 0.5 s; 2.5 s = beat 6 → bar 2, beat 2.
    expect(positionLabel(2.5, 120, 4)).toBe('2 小節 2 拍目 ・ 0:02.5');
    expect(positionLabel(65.25, 60, 3)).toBe('22 小節 3 拍目 ・ 1:05.3');
  });

  it('says a buffer in ms', () => {
    expect(bufferMs(441, 44100)).toBe('10.0 ms');
    expect(bufferMs(480, 0)).toBe('—');
  });

  it('sends the commands the desktop knows', async () => {
    const sent: unknown[] = [];
    const engine = desktopEngine(async (cmd, args) => {
      sent.push([cmd, args]);
      return {};
    });
    await engine.start();
    await engine.call('project.set', { id: 'a', tone: true });
    expect(sent).toEqual([
      ['engine_start', undefined],
      [
        'engine_call',
        { method: 'project.set', params: { id: 'a', tone: true } },
      ],
    ]);
  });

  it('sends the audio settings commands', async () => {
    const sent: unknown[] = [];
    const engine = desktopEngine(async (cmd, args) => {
      sent.push([cmd, args]);
      return {};
    });
    const settings = { ...DEFAULT_AUDIO_SETTINGS, bufferFrames: 256 };
    await engine.devices();
    await engine.audioSettings();
    await engine.setAudio(settings);
    expect(sent).toEqual([
      ['engine_devices', undefined],
      ['engine_audio_settings', undefined],
      ['engine_set_audio', { settings }],
    ]);
  });
});

describe('fake engine', () => {
  it('opens the chosen output, or the default when it is gone', async () => {
    const engine = createFakeEngine();
    await expect(engine.devices()).rejects.toThrow();
    await engine.start();
    const devices = await engine.devices();
    expect(devices.outputs.map((d) => d.name)).toContain('ライン (USB Audio)');
    let s = await engine.setAudio({
      ...DEFAULT_AUDIO_SETTINGS,
      output: 'out-line-2',
      sampleRate: 96000,
    });
    expect(s.hello).toMatchObject({
      outputId: 'out-line-2',
      sampleRate: 96000,
      format: 'i24',
      fallback: false,
    });
    s = await engine.setAudio({ ...DEFAULT_AUDIO_SETTINGS, output: 'gone' });
    expect(s.hello).toMatchObject({
      outputId: 'out-speakers',
      fallback: true,
    });
    expect(await engine.audioSettings()).toMatchObject({ output: 'gone' });
  });

  it('shows the click and the loop in the meters', async () => {
    const engine = createFakeEngine();
    await engine.start();
    await engine.call('transport.click', { on: true });
    await engine.call('transport.loop', { on: true, startBar: 2, endBar: 4 });
    expect((await engine.status()).meters).toMatchObject({
      click: true,
      loop: { startBar: 2, endBar: 4 },
    });
    await engine.call('transport.loop', { on: false });
    expect((await engine.status()).meters?.loop).toBeNull();
  });
});
