/// <reference lib="webworker" />
/**
 * The Worker that runs the Rust core (crates/core-wasm, issue #132).
 *
 * WebAssembly is compiled HERE and never on the page: the page's CSP is a `<meta>` (src/lib/csp.ts) without
 * 'wasm-unsafe-eval', and a Worker loaded from a same-origin URL does not inherit a document's meta CSP
 * (docs/csp.md). Keep it a pure computation: no fetch, no tokens, no Drive.
 *
 * Not named `*.worker.ts`: check-bundle treats those chunks as analysis Workers (license banner, budget).
 */
import init, { Song, SyncProject, splitBlocks, version } from './pkg/core.js';
import wasmUrl from './pkg/core_bg.wasm?url';
import type { CoreRequest, CoreResponse } from './coreTypes';

const ready = init({ module_or_path: wasmUrl });
const songs = new Map<number, Song>();
let nextSong = 1;
const projects = new Map<number, SyncProject>();

function project(handle: number): SyncProject {
  const p = projects.get(handle);
  if (!p) throw new Error(`no project ${handle}`);
  return p;
}

function keep(p: SyncProject): number {
  const handle = nextSong++;
  projects.set(handle, p);
  return handle;
}

function song(handle: number): Song {
  const s = songs.get(handle);
  if (!s) throw new Error(`no song ${handle}`);
  return s;
}

async function handle(req: CoreRequest): Promise<unknown> {
  await ready;
  switch (req.method) {
    case 'version':
      return version();
    case 'splitBlocks':
      return JSON.parse(splitBlocks(req.text));
    case 'songCreate': {
      const handle = nextSong++;
      songs.set(handle, new Song(req.writer));
      return handle;
    }
    case 'songImportText':
      song(req.song).importText(req.text);
      return null;
    case 'songText':
      return song(req.song).text();
    case 'songConflicts':
      return JSON.parse(song(req.song).conflictsJson());
    case 'songDispose':
      songs.get(req.song)?.free();
      songs.delete(req.song);
      return null;
    case 'syncCreate':
      return keep(
        req.kind === 'parent'
          ? SyncProject.createParent(req.device, req.person, req.projectId)
          : SyncProject.create(req.device, req.person, req.projectId),
      );
    case 'syncOpen':
      return keep(SyncProject.open(req.device, req.projectJson, req.ownFile));
    case 'syncTakeCreatedProject':
      return project(req.project).takeCreatedProject();
    case 'syncPutFile':
      project(req.project).putFile(req.device, req.bytes);
      return null;
    case 'syncPull':
      return JSON.parse(project(req.project).pullJson());
    case 'syncImportText':
      project(req.project).importText(req.text);
      return null;
    case 'syncImportEdit':
      project(req.project).importEdit(req.base, req.text);
      return null;
    case 'syncAdoptOwn':
      return project(req.project).adoptOwn();
    case 'syncRegister':
      project(req.project).register(req.writer, req.person);
      return null;
    case 'syncUnregister':
      project(req.project).unregister(req.writer);
      return null;
    case 'syncSave':
      return project(req.project).save();
    case 'syncViewText':
      return project(req.project).viewText();
    case 'syncMainlineText':
      return project(req.project).mainlineText();
    case 'syncConflicts':
      return JSON.parse(project(req.project).conflictsJson());
    case 'syncChoose':
      project(req.project).choose(req.id, req.text);
      return null;
    case 'syncStatus':
      return JSON.parse(project(req.project).statusJson());
    case 'syncMarkSketch':
      project(req.project).markSketch(req.at);
      return null;
    case 'syncPromoteSketch':
      return project(req.project).promoteSketch();
    case 'syncSend':
      return project(req.project).send(req.ids, req.at);
    case 'syncUnsend':
      project(req.project).unsend(req.ids);
      return null;
    case 'syncRevert':
      return project(req.project).revert(req.ids);
    case 'syncInbox':
      return JSON.parse(project(req.project).inboxJson());
    case 'syncDecide':
      return project(req.project).decide(
        req.writer,
        req.ids,
        req.adopt,
        req.message,
        req.at,
      );
    case 'syncMyProposals':
      return JSON.parse(project(req.project).myProposalsJson());
    case 'syncMyResults':
      return JSON.parse(project(req.project).myResultsJson());
    case 'syncDispose':
      projects.get(req.project)?.free();
      projects.delete(req.project);
      return null;
  }
}

self.onmessage = async (e: MessageEvent<{ id: number; req: CoreRequest }>) => {
  const { id, req } = e.data;
  let res: CoreResponse;
  try {
    res = { id, ok: true, value: await handle(req) };
  } catch (err) {
    res = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  self.postMessage(res);
};
