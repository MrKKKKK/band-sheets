import type { SyncConflict } from './syncTypes';

/** Where a conflicting block is, in the user's words. */
export function conflictPlace(c: SyncConflict): string {
  switch (c.place) {
    case 'meta':
      // A setlist's meta lines carry their name (#178).
      return c.label ? 'セットリストの名前・用途' : '曲の情報';
    case 'chart':
      return c.label ? c.label : '名前のないセクション';
    case 'section':
      return `${c.label || '名前のないセクション'}（${c.part ?? ''}）`;
    case 'part':
    case 'end':
      return `パート ${c.part ?? ''}`;
    case 'song':
      return 'セットリストの曲の行';
    case 'track':
      return `トラック ${c.label ?? ''}`;
    case 'clip':
      return `音声クリップ ${c.label ?? ''}`;
    case 'trivia':
    case 'line':
      return 'その他の行';
  }
}
