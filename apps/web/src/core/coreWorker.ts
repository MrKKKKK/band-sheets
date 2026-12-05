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
import init, { Song, splitBlocks, version } from './pkg/core.js';
import wasmUrl from './pkg/core_bg.wasm?url';
import type { CoreRequest, CoreResponse } from './coreTypes';

const ready = init({ module_or_path: wasmUrl });
const songs = new Map<number, Song>();
let nextSong = 1;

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
