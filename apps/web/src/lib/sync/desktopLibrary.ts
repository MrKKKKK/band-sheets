/**
 * The desktop's sync folder in the song list (issue #156): each song in the
 * folder becomes a list entry marked `inFolder`, and my view of it is kept
 * as the song's `base`, so the editor opens it at once (and offline) and
 * `songStatus` can tell unsaved changes. The device sync then reads the
 * folder itself.
 *
 * Unsaved work is never touched: a song with a draft that differs from its
 * base keeps its base and entry (the editor imports the draft as an edit).
 */

import { isDirty } from '../draftState';
import { songSummary } from '../songIndex';
import { parseSong } from '../parseSong';
import {
  loadBase,
  loadDraftRecord,
  loadIndex,
  saveBase,
  saveIndex,
  type KeyValueStorage,
} from '../storage';
import type { BaseRecord, SongEntry } from '../syncTypes';
import type { DesktopSong } from './desktopSync';

/** A base for a song in the sync folder: no Drive file, only the text. */
export function folderBase(text: string, at: string): BaseRecord {
  return { fileId: '', version: '', modifiedTime: at, text };
}

/** The entry of a song in the sync folder, from its text. */
export function folderEntry(
  songId: string,
  text: string,
  at: string,
): SongEntry {
  return {
    songId,
    ...songSummary(parseSong(text)),
    modifiedTime: at,
    inFolder: true,
  };
}

/**
 * Puts `listed` (`sync_list`) into the index and bases. Returns whether
 * anything changed. Songs no longer in the folder lose `inFolder` (a list
 * re-read then drops them unless they have a draft).
 */
export function applyDesktopList(
  storage: KeyValueStorage | null,
  listed: DesktopSong[],
  now: Date,
): boolean {
  const at = now.toISOString();
  const idx = loadIndex(storage);
  const byId = new Map(idx.songs.map((e) => [e.songId, e]));
  const inFolder = new Set(listed.map((l) => l.song));
  let changed = false;
  const songs: SongEntry[] = idx.songs.map((e) => {
    if (!e.inFolder || inFolder.has(e.songId)) return e;
    changed = true;
    const rest = { ...e };
    delete rest.inFolder;
    return rest;
  });
  for (const { song, text, summary } of listed) {
    if (text === null) continue;
    const old = byId.get(song);
    // A Drive song with the same id (not expected): leave it to Drive.
    if (old?.fileId) continue;
    const base = loadBase(storage, song);
    const draft = loadDraftRecord(storage, song);
    if (isDirty(draft, base)) {
      // Unsaved work without a list entry (the index lost it): list it
      // from the draft, keeping the draft and base as they are.
      if (!old) {
        songs.push(folderEntry(song, draft!.text, draft!.savedAt || at));
        changed = true;
      } else if (!old.inFolder) {
        songs[songs.findIndex((e) => e.songId === song)] = {
          ...old,
          inFolder: true,
        };
        changed = true;
      }
      continue;
    }
    if (base?.text !== text) {
      saveBase(storage, song, folderBase(text, at));
      changed = true;
    }
    const next: SongEntry = {
      ...folderEntry(song, text, at),
      modifiedTime: base?.text === text ? (old?.modifiedTime ?? at) : at,
      ...(summary?.sketch ? { sketch: true } : {}),
    };
    const i = songs.findIndex((e) => e.songId === song);
    if (i < 0) {
      songs.push(next);
      changed = true;
    } else if (JSON.stringify(songs[i]) !== JSON.stringify(next)) {
      songs[i] = next;
      changed = true;
    }
  }
  if (changed) saveIndex(storage, { ...idx, songs });
  return changed;
}
