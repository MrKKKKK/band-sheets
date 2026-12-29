import { expect, it, vi } from 'vitest';
import { listenDrops } from './dropFeed';
import { createFakeImports } from './fakeImports';

const settle = () => new Promise((r) => setTimeout(r, 0));

it('gives a drop once, to the view that shows now', async () => {
  const files = createFakeImports();
  const [old, now] = [vi.fn(), vi.fn()];
  const stop = listenDrops(files, old);
  await settle();
  old.mockClear();
  // Gone and back while the question still waits.
  stop();
  const stopNow = listenDrops(files, now);
  files.drop(['a.wav'], {});
  await settle();
  expect(old).not.toHaveBeenCalled();
  expect(now).toHaveBeenCalledTimes(1);
  expect(files.batches.size).toBe(1);

  stopNow();
  files.drop(['b.wav'], {});
  await settle();
  expect(now).toHaveBeenCalledTimes(1);
  // Nobody shows it: only the first is left.
  expect(files.batches.size).toBe(1);
});
