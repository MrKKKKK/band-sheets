/**
 * A proposed block's heading and its cards (the mainline beside the
 * proposal), shared by the proposals dialog, `ProposalGroup` and the
 * cross-song inbox.
 */

import type { ReactNode } from 'react';
import { compareView } from '../../lib/sync/compareVersions';
import { asPair, blockPlace, changeLabel } from '../../lib/sync/proposals';
import type { SyncProposalBlock } from '../../lib/sync/syncTypes';
import { CompareBody } from '../VersionPicker/VersionPickerDialog';
import styles from './ProposalsDialog.module.css';

export function Compare({
  block,
  proposedTitle,
}: {
  block: SyncProposalBlock;
  proposedTitle: string;
}) {
  const pair = asPair(block);
  return (
    <div className={styles.cards}>
      <div role="group" className={styles.card} aria-label="いまの本線">
        <h4 className={styles.cardTitle}>いまの本線</h4>
        {block.mainline === null ? (
          <p className={styles.muted}>（このブロックはまだありません）</p>
        ) : (
          <CompareBody view={compareView(pair, 1)} />
        )}
      </div>
      <div
        role="group"
        className={`${styles.card} ${styles.proposed}`}
        aria-label={proposedTitle}
      >
        <h4 className={styles.cardTitle}>{proposedTitle}</h4>
        {block.proposed === null ? (
          <p className={styles.muted}>（このブロックを消す）</p>
        ) : (
          <CompareBody view={compareView(pair, 0)} />
        )}
      </div>
    </div>
  );
}

export function BlockHead({
  block,
  checked,
  onCheck,
  extra,
}: {
  block: SyncProposalBlock;
  checked?: boolean;
  onCheck?: (on: boolean) => void;
  extra?: ReactNode;
}) {
  const place = blockPlace(block);
  return (
    <div className={styles.blockHead}>
      {onCheck ? (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => onCheck(e.target.checked)}
          />
          <strong>{place}</strong>
        </label>
      ) : (
        <strong>{place}</strong>
      )}
      <span className={styles.kind}>{changeLabel(block)}</span>
      {extra}
    </div>
  );
}
