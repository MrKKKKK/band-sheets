import { describe, expect, it } from 'vitest';
import { importProgressView, type ImportStep } from './importProgress';

/** Four steps over six stages. */
const STEPS: readonly ImportStep[] = [
  { label: 'a', stages: ['s1'] },
  { label: 'b', stages: ['s2', 's3'] },
  { label: 'c', stages: ['s4', 's5'] },
  { label: 'd', stages: ['s6'] },
];

describe('importProgressView', () => {
  it('starts with the first step running', () => {
    const v = importProgressView(null, STEPS);
    expect(v.current).toBe(1);
    expect(v.fraction).toBe(0);
    expect(v.steps.map((s) => s.state)).toEqual([
      'now',
      'wait',
      'wait',
      'wait',
    ]);
  });

  it('marks finished steps and the running one', () => {
    // s1, s2, s3 done -> step 3 running
    const v = importProgressView({ done: 3, total: 6 }, STEPS);
    expect(v.steps.map((s) => s.state)).toEqual([
      'done',
      'done',
      'now',
      'wait',
    ]);
    expect(v.current).toBe(3);
    expect(v.fraction).toBeCloseTo(3 / 6);
  });

  it('is all done at the end', () => {
    const v = importProgressView({ done: 6, total: 6 }, STEPS);
    expect(v.steps.every((s) => s.state === 'done')).toBe(true);
    expect(v.current).toBe(4);
    expect(v.fraction).toBe(1);
  });
});
