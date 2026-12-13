import { describe, expect, it } from 'vitest';
import {
  bufferMs,
  dbLabel,
  desktopEngine,
  meterPercent,
  peakDb,
  positionLabel,
} from './engine';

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
});
