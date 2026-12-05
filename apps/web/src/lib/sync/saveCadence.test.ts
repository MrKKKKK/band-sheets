import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveCadence } from './saveCadence';

describe('SaveCadence', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes 3 s after the last edit', () => {
    const run = vi.fn();
    const c = new SaveCadence(run);
    c.touch();
    vi.advanceTimersByTime(2000);
    c.touch();
    vi.advanceTimersByTime(2999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(c.pending).toBe(false);
  });

  it('writes at least every 10 s while edits keep coming', () => {
    const run = vi.fn();
    const c = new SaveCadence(run);
    for (let t = 0; t < 12; t++) {
      c.touch();
      vi.advanceTimersByTime(1000);
    }
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('flush writes at once, only when something is waiting', () => {
    const run = vi.fn();
    const c = new SaveCadence(run);
    c.flush();
    expect(run).not.toHaveBeenCalled();
    c.touch();
    c.flush();
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10000);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
