/** Messages between `coreClient.ts` and `coreWorker.ts` (issue #132). */

/** One block of `splitBlocks` (crates/core `split`; `kind` is its kind key). */
export interface CoreBlock {
  kind: string;
  text: string;
}

/** A block changed concurrently by several writers (案A/案B…), winner first. */
export interface CoreConflict {
  id: string;
  candidates: string[];
}

export type CoreRequest =
  | { method: 'version' }
  | { method: 'splitBlocks'; text: string }
  | { method: 'songCreate'; writer: string }
  | { method: 'songImportText'; song: number; text: string }
  | { method: 'songText'; song: number }
  | { method: 'songConflicts'; song: number }
  | { method: 'songDispose'; song: number };

export type CoreResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };
