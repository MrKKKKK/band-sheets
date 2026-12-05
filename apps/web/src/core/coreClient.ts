/**
 * The page side of the Rust core (issue #132): every call goes to ONE dedicated Worker (`coreWorker.ts`), which
 * loads the WebAssembly lazily on first use. Import this module dynamically (`await import(...)`) so neither
 * the client nor the Worker / .wasm is part of the first load (scripts/check-bundle.mjs checks that).
 */
import type {
  CoreBlock,
  CoreConflict,
  CoreRequest,
  CoreResponse,
} from './coreTypes';

export type { CoreBlock, CoreConflict } from './coreTypes';

/** Anything that behaves like a Worker (tests pass a fake). */
export interface WorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
  addEventListener(type: 'error', listener: (e: ErrorEvent) => void): void;
  terminate(): void;
}

export interface CoreSong {
  importText(text: string): Promise<void>;
  text(): Promise<string>;
  conflicts(): Promise<CoreConflict[]>;
  dispose(): Promise<void>;
}

export interface CoreClient {
  version(): Promise<string>;
  splitBlocks(text: string): Promise<CoreBlock[]>;
  createSong(writer: string): Promise<CoreSong>;
  /** Stops the Worker; pending calls reject. */
  terminate(): void;
}

function defaultWorker(): WorkerLike {
  return new Worker(new URL('./coreWorker.ts', import.meta.url), {
    type: 'module',
    name: 'band-sheets-core',
  });
}

export function createCoreClient(
  makeWorker: () => WorkerLike = defaultWorker,
): CoreClient {
  const worker = makeWorker();
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  let nextId = 1;
  let dead: Error | null = null;

  const failAll = (err: Error) => {
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  worker.addEventListener('message', (e: MessageEvent<CoreResponse>) => {
    const res = e.data;
    const p = pending.get(res.id);
    if (!p) return;
    pending.delete(res.id);
    if (res.ok) p.resolve(res.value);
    else p.reject(new Error(res.error));
  });
  worker.addEventListener('error', (e: ErrorEvent) => {
    failAll(new Error(`core Worker failed: ${e.message || 'load error'}`));
  });

  const call = <T>(req: CoreRequest): Promise<T> => {
    if (dead) return Promise.reject(dead);
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ id, req });
    });
  };

  return {
    version: () => call<string>({ method: 'version' }),
    splitBlocks: (text) => call<CoreBlock[]>({ method: 'splitBlocks', text }),
    async createSong(writer) {
      const song = await call<number>({ method: 'songCreate', writer });
      return {
        importText: (text) =>
          call<void>({ method: 'songImportText', song, text }),
        text: () => call<string>({ method: 'songText', song }),
        conflicts: () =>
          call<CoreConflict[]>({ method: 'songConflicts', song }),
        dispose: () => call<void>({ method: 'songDispose', song }),
      };
    },
    terminate() {
      worker.terminate();
      failAll(new Error('core Worker terminated'));
    },
  };
}
