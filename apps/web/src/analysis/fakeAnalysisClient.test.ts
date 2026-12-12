import { describe, expect, it } from 'vitest';
import { createFakeAnalysisClient } from './fakeAnalysisClient';
import { AnalysisError, type AnalysisResultMap } from './types';

const file = new Blob(['x']);
const humResult = { melody: {} } as unknown as AnalysisResultMap['hum'];
const info = { bpm: 100, ts: [4, 4] as [number, number], startSec: 0 };

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    return e instanceof AnalysisError ? e.code : 'other';
  }
}

describe('createFakeAnalysisClient', () => {
  it('replays every stage, then resolves with the given result', async () => {
    const c = createFakeAnalysisClient({ results: { hum: humResult } });
    const stages: string[] = [];
    const r = await c.run({ kind: 'hum', info, source: { file } }, (p) =>
      stages.push(p.stage),
    );
    expect(r).toBe(humResult);
    expect(stages[0]).toBe('decode');
    expect(stages).toHaveLength(7);
    expect(c.requests).toHaveLength(1);
  });

  it('transfers decoded samples away like the real client (a second run with them fails)', async () => {
    const c = createFakeAnalysisClient({ results: { hum: humResult } });
    const audio = {
      samples: new Float32Array(8),
      sampleRate: 8000,
      channels: 1,
      durationSec: 0.001,
    };
    await c.run({ kind: 'hum', info, source: { audio } });
    expect(audio.samples.length).toBe(0);
    expect(await codeOf(c.run({ kind: 'hum', info, source: { audio } }))).toBe(
      'internal',
    );
  });

  it('fails with the given code after N stages', async () => {
    const c = createFakeAnalysisClient({
      error: 'silent',
      userMessage: '音声が無音です。',
      failAfterStages: 3,
    });
    const stages: string[] = [];
    const p = c.run({ kind: 'hum', info, source: { file } }, (e) =>
      stages.push(e.stage),
    );
    await expect(p).rejects.toMatchObject({
      code: 'silent',
      userMessage: '音声が無音です。',
    });
    expect(stages).toEqual(['decode', 'validate', 'resample']);
  });

  it('holds after N stages until cancel()', async () => {
    const c = createFakeAnalysisClient({ holdAfterStages: 2 });
    let done = 0;
    const p = c.run(
      {
        kind: 'hum',
        source: { file },
        info: { bpm: 100, ts: [4, 4], startSec: 0 },
      },
      (e) => (done = e.done),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toBe(2);
    c.cancel();
    expect(await codeOf(p)).toBe('cancelled');
    expect(c.cancelCount).toBe(1);
  });

  it('no result for the kind: internal', async () => {
    const c = createFakeAnalysisClient();
    expect(await codeOf(c.run({ kind: 'hum', info, source: { file } }))).toBe(
      'internal',
    );
  });
});
