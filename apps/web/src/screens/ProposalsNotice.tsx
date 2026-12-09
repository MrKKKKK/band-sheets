/**
 * Issue #173: shown above the editor when proposals wait in this song's
 * inbox (mainline devices) or verdicts on what I sent have not been shown
 * yet. Opens the proposals dialog on the matching tab.
 */

import { Button } from '../components/Button/Button';
import type { ProposalsTab } from '../components/Proposals/ProposalsDialog';
import styles from './StaleNotice.module.css';

export type ProposalsNoticeProps = {
  /** Blocks waiting in the inbox (0 on a device that cannot adopt). */
  waiting: number;
  /** Verdicts on my proposals not shown yet. */
  results: number;
  onOpen(tab: ProposalsTab): void;
};

export function ProposalsNotice({
  waiting,
  results,
  onOpen,
}: ProposalsNoticeProps) {
  if (waiting === 0 && results === 0) return null;
  return (
    <div className={styles.info} data-testid="proposals-notice">
      {waiting > 0 && (
        <>
          <p className={styles.text} role="status">
            この曲に提案が届いています（{waiting} か所）。
          </p>
          <Button variant="primary" onClick={() => onOpen('inbox')}>
            受信箱を開く
          </Button>
        </>
      )}
      {results > 0 && (
        <>
          <p className={styles.text} role="status">
            送った提案の結果が届きました（{results} 件）。
          </p>
          <Button onClick={() => onOpen('mine')}>結果を見る</Button>
        </>
      )}
    </div>
  );
}
