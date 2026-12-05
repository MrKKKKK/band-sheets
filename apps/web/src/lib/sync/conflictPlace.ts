import type { SyncConflict } from './syncTypes';

/** Where a conflicting block is, in the user's words. */
export function conflictPlace(c: SyncConflict): string {
  switch (c.place) {
    case 'meta':
      return '曲の情報';
    case 'chart':
      return c.label ? c.label : '名前のないセクション';
    case 'section':
      return `${c.label || '名前のないセクション'}（${c.part ?? ''}）`;
    case 'part':
    case 'end':
      return `パート ${c.part ?? ''}`;
    case 'trivia':
      return 'その他の行';
  }
}
