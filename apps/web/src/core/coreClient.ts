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
import type {
  SyncConflict,
  SyncCore,
  SyncInboxEntry,
  SyncMyProposal,
  SyncProjectApi,
  SyncPulled,
  SyncStatus,
  SyncResult,
} from '../lib/sync/syncTypes';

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

export interface CoreClient extends SyncCore {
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

  const syncProject = (project: number): SyncProjectApi => ({
    takeCreatedProject: () =>
      call<Uint8Array | undefined>({
        method: 'syncTakeCreatedProject',
        project,
      }),
    putFile: (device, bytes) =>
      call<void>({ method: 'syncPutFile', project, device, bytes }),
    pull: () => call<SyncPulled>({ method: 'syncPull', project }),
    importText: (text) =>
      call<void>({ method: 'syncImportText', project, text }),
    importEdit: (base, text) =>
      call<void>({ method: 'syncImportEdit', project, base, text }),
    adoptOwn: () => call<number>({ method: 'syncAdoptOwn', project }),
    register: (writer, person) =>
      call<void>({ method: 'syncRegister', project, writer, person }),
    unregister: (writer) =>
      call<void>({ method: 'syncUnregister', project, writer }),
    save: () => call<Uint8Array | undefined>({ method: 'syncSave', project }),
    viewText: () => call<string>({ method: 'syncViewText', project }),
    mainlineText: () => call<string>({ method: 'syncMainlineText', project }),
    conflicts: () => call<SyncConflict[]>({ method: 'syncConflicts', project }),
    choose: (id, text) =>
      call<void>({ method: 'syncChoose', project, id, text }),
    status: () => call<SyncStatus>({ method: 'syncStatus', project }),
    markSketch: (at) => call<void>({ method: 'syncMarkSketch', project, at }),
    promoteSketch: () =>
      call<boolean>({ method: 'syncPromoteSketch', project }),
    sendBlocks: (ids, at) =>
      call<number>({ method: 'syncSend', project, ids, at }),
    unsendBlocks: (ids) => call<void>({ method: 'syncUnsend', project, ids }),
    revert: (ids) => call<number>({ method: 'syncRevert', project, ids }),
    inbox: () => call<SyncInboxEntry[]>({ method: 'syncInbox', project }),
    decide: (writer, ids, adopt, message, at) =>
      call<number>({
        method: 'syncDecide',
        project,
        writer,
        ids,
        adopt,
        message,
        at,
      }),
    myProposals: () =>
      call<SyncMyProposal[]>({ method: 'syncMyProposals', project }),
    myResults: () => call<SyncResult[]>({ method: 'syncMyResults', project }),
    dispose: () => call<void>({ method: 'syncDispose', project }),
  });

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
    async createProject(device, person, projectId, kind) {
      const project = await call<number>({
        method: 'syncCreate',
        device,
        person,
        projectId,
        ...(kind ? { kind } : {}),
      });
      return syncProject(project);
    },
    async openProject(device, projectJson, ownFile) {
      const project = await call<number>({
        method: 'syncOpen',
        device,
        projectJson,
        ...(ownFile ? { ownFile } : {}),
      });
      return syncProject(project);
    },
    terminate() {
      worker.terminate();
      failAll(new Error('core Worker terminated'));
    },
  };
}
