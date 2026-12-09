/**
 * Issue #175: shown above the editor while the song is a rough sketch
 * (「新しい曲のもと」, not on the song list yet), with 「曲にする」 and
 * 「見送る」 (the list asks before it goes to the trash). After 「曲にする」
 * it says so until closed.
 */

import { Button } from '../components/Button/Button';
import styles from './StaleNotice.module.css';

export type SketchNoticeProps = {
  state: 'sketch' | 'promoting' | 'promoted';
  onPromote(): void;
  /** No button when omitted (the desktop app has no trash yet). */
  onDecline?(): void;
  onClose(): void;
  /** 「曲にする」 failed. */
  error?: string;
};

export function SketchNotice({
  state,
  onPromote,
  onDecline,
  onClose,
  error,
}: SketchNoticeProps) {
  if (state === 'promoted') {
    return (
      <div className={styles.info} role="status" data-testid="sketch-notice">
        <p className={styles.text}>曲にしました。曲の一覧に並びます。</p>
        <Button onClick={onClose}>閉じる</Button>
      </div>
    );
  }
  return (
    <div className={styles.info} role="status" data-testid="sketch-notice">
      <p className={styles.text}>
        {error ??
          'これはスケッチです。思いついたコード進行や歌詞をメモしておけます。曲にすると曲の一覧に並びます。'}
      </p>
      <Button
        variant="primary"
        disabled={state === 'promoting'}
        onClick={onPromote}
      >
        {state === 'promoting' ? '曲にしています…' : '曲にする'}
      </Button>
      {onDecline ? (
        <Button disabled={state === 'promoting'} onClick={onDecline}>
          見送る
        </Button>
      ) : null}
    </div>
  );
}
