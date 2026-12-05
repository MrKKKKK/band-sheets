import { describe, expect, test } from 'vitest';
import { createCoreClient, type WorkerLike } from './coreClient';
import type { CoreRequest, CoreResponse } from './coreTypes';

/** A Worker stand-in that answers with `answer` (async, like a real one). */
function fakeWorker(answer: (req: CoreRequest) => unknown) {
  const listeners: Record<string, ((e: never) => void)[]> = {};
  const sent: CoreRequest[] = [];
  let terminated = false;
  const worker: WorkerLike = {
    postMessage(message) {
      const { id, req } = message as { id: number; req: CoreRequest };
      sent.push(req);
      queueMicrotask(() => {
        let res: CoreResponse;
        try {
          res = { id, ok: true, value: answer(req) };
        } catch (e) {
          res = { id, ok: false, error: (e as Error).message };
        }
        for (const l of listeners.message ?? [])
          l({ data: res } as unknown as never);
      });
    },
    addEventListener(type: string, listener: (e: never) => void) {
      (listeners[type] ??= []).push(listener);
    },
    terminate() {
      terminated = true;
    },
  };
  const fireError = (message: string) => {
    for (const l of listeners.error ?? []) l({ message } as unknown as never);
  };
  return { worker, sent, fireError, isTerminated: () => terminated };
}

describe('createCoreClient', () => {
  test('requests and answers are matched by id', async () => {
    const f = fakeWorker((req) => {
      if (req.method === 'version') return '0.1.0';
      if (req.method === 'splitBlocks')
        return [{ kind: 'trivia', text: req.text }];
      throw new Error('unexpected');
    });
    const client = createCoreClient(() => f.worker);
    const [v, blocks] = await Promise.all([
      client.version(),
      client.splitBlocks('\n'),
    ]);
    expect(v).toBe('0.1.0');
    expect(blocks).toEqual([{ kind: 'trivia', text: '\n' }]);
  });

  test('song calls carry the handle', async () => {
    const f = fakeWorker((req) => {
      if (req.method === 'songCreate') return 7;
      if (req.method === 'songText') return 'x';
      return null;
    });
    const client = createCoreClient(() => f.worker);
    const song = await client.createSong('pc-a');
    await song.importText('x');
    expect(await song.text()).toBe('x');
    await song.dispose();
    expect(f.sent).toEqual([
      { method: 'songCreate', writer: 'pc-a' },
      { method: 'songImportText', song: 7, text: 'x' },
      { method: 'songText', song: 7 },
      { method: 'songDispose', song: 7 },
    ]);
  });

  test('a failed call rejects with the Worker message', async () => {
    const f = fakeWorker(() => {
      throw new Error('invalid writer id ""');
    });
    const client = createCoreClient(() => f.worker);
    await expect(client.createSong('')).rejects.toThrow('invalid writer id');
  });

  test('a Worker load error rejects pending and later calls', async () => {
    const f = fakeWorker(() => new Promise(() => {}));
    const client = createCoreClient(() => ({
      ...f.worker,
      postMessage() {}, // never answers
    }));
    const pending = client.version();
    f.fireError('wasm compile failed');
    await expect(pending).rejects.toThrow('wasm compile failed');
    await expect(client.version()).rejects.toThrow('wasm compile failed');
  });

  test('terminate stops the Worker and rejects pending calls', async () => {
    const f = fakeWorker(() => new Promise(() => {}));
    const client = createCoreClient(() => ({ ...f.worker, postMessage() {} }));
    const pending = client.version();
    client.terminate();
    expect(f.isTerminated()).toBe(true);
    await expect(pending).rejects.toThrow('terminated');
  });
});
