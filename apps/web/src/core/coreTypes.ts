/** Messages between `coreClient.ts` and `coreWorker.ts` (issue #132). */
import type { SyncDocKind } from '../lib/sync/syncTypes';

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
  | { method: 'songDispose'; song: number }
  | {
      method: 'syncCreate';
      device: string;
      person: string;
      projectId: string;
      kind?: SyncDocKind;
    }
  | {
      method: 'syncOpen';
      device: string;
      projectJson: Uint8Array;
      ownFile?: Uint8Array;
    }
  | { method: 'syncTakeCreatedProject'; project: number }
  | {
      method: 'syncPutFile';
      project: number;
      device: string;
      bytes: Uint8Array;
    }
  | { method: 'syncPull'; project: number }
  | { method: 'syncImportText'; project: number; text: string }
  | { method: 'syncImportEdit'; project: number; base: string; text: string }
  | { method: 'syncAdoptOwn'; project: number }
  | { method: 'syncRegister'; project: number; writer: string; person: string }
  | { method: 'syncUnregister'; project: number; writer: string }
  | { method: 'syncSave'; project: number }
  | { method: 'syncViewText'; project: number }
  | { method: 'syncMainlineText'; project: number }
  | { method: 'syncConflicts'; project: number }
  | { method: 'syncChoose'; project: number; id: string; text: string }
  | { method: 'syncStatus'; project: number }
  | { method: 'syncSend'; project: number; ids: string[]; at: number }
  | { method: 'syncMarkSketch'; project: number; at: number }
  | { method: 'syncPromoteSketch'; project: number }
  | { method: 'syncUnsend'; project: number; ids: string[] }
  | { method: 'syncRevert'; project: number; ids: string[] }
  | { method: 'syncInbox'; project: number }
  | {
      method: 'syncDecide';
      project: number;
      writer: string;
      ids: string[];
      adopt: boolean;
      message: string;
      at: number;
    }
  | { method: 'syncMyProposals'; project: number }
  | { method: 'syncMyResults'; project: number }
  | { method: 'syncDispose'; project: number };

export type CoreResponse =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };
