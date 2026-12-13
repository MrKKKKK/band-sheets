/**
 * The desktop app's workspace (#216, D1; canvas 「ICE デスクトップUI案」 →
 * 画面一覧と遷移, docs/ice-decisions.md §6): pure helpers for the frame.
 */

import type { MessageKey, Translate } from './i18n/i18n';
import { parseSong } from './parseSong';
import type { LastSong } from './storage';
import type { SongEntry } from './syncTypes';

/** The views of the workspace, switched by the activity bar. */
export type WorkspaceView = 'arrange' | 'score' | 'mix' | 'inbox' | 'browser';

export type Activity = {
  view: WorkspaceView;
  label: MessageKey;
  /** The roadmap stage that builds it; absent = usable now. */
  stage?: MessageKey;
};

/** Top to bottom, as in the canvas (改訂A). */
export const ACTIVITIES: readonly Activity[] = [
  {
    view: 'arrange',
    label: 'workspace.view.arrange',
    stage: 'workspace.stage.d6',
  },
  { view: 'score', label: 'workspace.view.score' },
  { view: 'mix', label: 'workspace.view.mix', stage: 'workspace.stage.d7' },
  { view: 'inbox', label: 'workspace.view.inbox' },
  {
    view: 'browser',
    label: 'workspace.view.browser',
    stage: 'workspace.stage.d6OrLater',
  },
];

/** Why a view cannot be opened yet (its title / description). */
export function activityNote(a: Activity, t: Translate): string | undefined {
  return a.stage
    ? t('workspace.view.later', { view: t(a.label), stage: t(a.stage) })
    : undefined;
}

/** What the transport band shows of the open song (display only in D1). */
export type TransportInfo = {
  tempo?: number;
  timeSig?: string;
  key?: string;
};

export function transportInfo(text: string | null | undefined): TransportInfo {
  if (!text) return {};
  const { meta } = parseSong(text);
  const info: TransportInfo = {};
  if (meta.tempo !== undefined && Number.isFinite(meta.tempo)) {
    info.tempo = meta.tempo;
  }
  if (meta.time && /^\d{1,2}\/\d{1,2}$/.test(meta.time.trim())) {
    info.timeSig = meta.time.trim();
  }
  if (meta.key?.trim()) info.key = meta.key.trim();
  return info;
}

/**
 * The song to offer at start (「前回のプロジェクトを開きますか？」): the last
 * one, only while it is still in the list.
 */
export function lastSongOffer(
  last: LastSong | null,
  songs: readonly SongEntry[],
): SongEntry | null {
  if (!last) return null;
  return songs.find((s) => s.songId === last.songId) ?? null;
}
