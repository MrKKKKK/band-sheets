/**
 * Issue #173: shown above the editor when proposals wait in this song's
 * inbox (mainline devices) or verdicts on what I sent have not been shown
 * yet, and (#194) when my layer has changes the mainline does not have.
 * Opens the proposals dialog on the matching tab.
 */

import { Button } from '../components/Button/Button';
import type { ProposalsTab } from '../components/Proposals/ProposalsDialog';
import styles from './StaleNotice.module.css';

export type ProposalsNoticeProps = {
  /** Blocks waiting in the inbox (0 on a device that cannot adopt). */
  waiting: number;
  /** Verdicts on my proposals not shown yet. */
  results: number;
  /**
   * Blocks only my layer has, not sent (0 hides it; 0 on a mainline device
   * with 「自動で採用」 on, whose edits go in by themselves).
   */
  pending?: number;
  /** This device writes the mainline: it puts them in, not proposes. */
  mainline?: boolean;
  onOpen(tab: ProposalsTab): void;
};

export function ProposalsNotice({
  waiting,
  results,
  pending = 0,
  mainline = false,
  onOpen,
}: ProposalsNoticeProps) {
  if (waiting === 0 && results === 0 && pending === 0) return null;
  return (
    <div className={styles.info} data-testid="proposals-notice" role="status">
      {waiting > 0 && (
        <>
          <p className={styles.text}>
            この曲に提案が届いています（{waiting} か所）。
          </p>
          <Button variant="primary" onClick={() => onOpen('inbox')}>
            受信箱を開く
          </Button>
        </>
      )}
      {results > 0 && (
        <>
          <p className={styles.text}>
            送った提案の結果が届きました（{results} 件）。
          </p>
          <Button onClick={() => onOpen('mine')}>結果を見る</Button>
        </>
      )}
      {pending > 0 && (
        <>
          <p className={styles.text}>
            {mainline
              ? `本線にまだ入れていない変更があります（${pending} か所）。`
              : `本線と違うところがあります（${pending} か所）。`}
          </p>
          <Button
            variant={waiting > 0 ? 'secondary' : 'primary'}
            onClick={() => onOpen('mine')}
          >
            {mainline ? '確かめて本線に入れる' : '本線に提案する'}
          </Button>
        </>
      )}
    </div>
  );
}
