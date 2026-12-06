/**
 * Unit tests only (Node environment): the REAL core (crates/core-wasm, built by
 * `npm run build:core`) called directly, without the Worker, as a `SyncCore`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import init, { SyncProject } from '../pkg/core.js';
import type {
  SyncConflict,
  SyncCore,
  SyncProjectApi,
  SyncPulled,
  SyncStatus,
} from '../../lib/sync/syncTypes';

let ready: Promise<unknown> | null = null;

function load(): Promise<unknown> {
  ready ??= init({
    module_or_path: readFileSync(
      join(import.meta.dirname, '..', 'pkg', 'core_bg.wasm'),
    ),
  });
  return ready;
}

function wrap(p: SyncProject): SyncProjectApi {
  return {
    takeCreatedProject: async () => p.takeCreatedProject(),
    putFile: async (device, bytes) => p.putFile(device, bytes),
    pull: async () => JSON.parse(p.pullJson()) as SyncPulled,
    importText: async (text) => p.importText(text),
    importEdit: async (base, text) => p.importEdit(base, text),
    adoptOwn: async () => p.adoptOwn(),
    register: async (writer, person) => p.register(writer, person),
    unregister: async (writer) => p.unregister(writer),
    save: async () => p.save(),
    viewText: async () => p.viewText(),
    mainlineText: async () => p.mainlineText(),
    conflicts: async () => JSON.parse(p.conflictsJson()) as SyncConflict[],
    choose: async (id, text) => p.choose(id, text),
    status: async () => JSON.parse(p.statusJson()) as SyncStatus,
    dispose: async () => p.free(),
  };
}

export async function directCore(): Promise<SyncCore> {
  await load();
  return {
    createProject: async (device, person, projectId) =>
      wrap(SyncProject.create(device, person, projectId)),
    openProject: async (device, projectJson, ownFile) =>
      wrap(SyncProject.open(device, projectJson, ownFile)),
  };
}
