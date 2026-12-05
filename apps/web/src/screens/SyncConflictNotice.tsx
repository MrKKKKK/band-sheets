/**
 * 「別の端末で更新されたバージョンがあります」 (issue #144, option A): shown
 * above the editor while my view has 案A/案B blocks. Only tells where; the
 * screen to choose between them comes in a later issue.
 */

import { conflictPlace } from '../lib/sync/conflictPlace';
import type { SyncConflict } from '../lib/sync/syncTypes';
import styles from './StaleNotice.module.css';

export type SyncConflictNoticeProps = { conflicts: SyncConflict[] };

export function SyncConflictNotice({ conflicts }: SyncConflictNoticeProps) {
  if (conflicts.length === 0) return null;
  const places = [...new Set(conflicts.map(conflictPlace))];
  return (
    <div className={styles.notice} data-testid="sync-conflict-notice">
      <p className={styles.text} role="status">
        別の端末で更新されたバージョンがあります（{places.join('、')}）。
        いまはどちらか一方を表示しています。もう一方も消えずに残っています。
      </p>
    </div>
  );
}
