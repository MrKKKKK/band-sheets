/**
 * 「別の端末で更新されたバージョンがあります」 (issue #144): shown above the
 * editor while my view has 案A/案B blocks. Tells where, and opens the
 * picker (#149) with 「見比べて選ぶ」.
 */

import { Button } from '../components/Button/Button';
import { conflictPlace } from '../lib/sync/conflictPlace';
import type { SyncConflict } from '../lib/sync/syncTypes';
import styles from './StaleNotice.module.css';

export type SyncConflictNoticeProps = {
  conflicts: SyncConflict[];
  /** 「見比べて選ぶ（N か所）」. */
  onPick(): void;
};

export function SyncConflictNotice({
  conflicts,
  onPick,
}: SyncConflictNoticeProps) {
  if (conflicts.length === 0) return null;
  const places = [...new Set(conflicts.map(conflictPlace))];
  return (
    <div className={styles.notice} data-testid="sync-conflict-notice">
      <p className={styles.text} role="status">
        別の端末で更新されたバージョンがあります（{places.join('、')}）。
        いまはどちらか一方を表示しています。もう一方も消えずに残っています。
      </p>
      <Button variant="primary" onClick={onPick}>
        見比べて選ぶ（{conflicts.length} か所）
      </Button>
    </div>
  );
}
