/**
 * The end card of a setlist's song in auto mode (#186; canvas 「セットリスト
 * の画面案（Web 版）」 board 6): 「次は n 曲目「…」」, the missing songs it
 * skips, the countdown of 「N 秒あける」 (none for 止まって待つ) and 今すぐ
 * 始める / ここで止める. The viewer owns the timing and the one live region;
 * this only shows it.
 */
import { useEffect, useRef } from 'react';
import type { SetStep } from '../../lib/setPlay';
import { Button } from '../Button/Button';
import styles from './NextSongCard.module.css';

export type NextSongCardProps = {
  /** The song that ended. */
  finished: string;
  next: SetStep;
  /** 「3 曲目「古い夜明け」は見つからないので飛ばします。」 or ''. */
  skipped: string;
  /** Seconds left of the countdown; null = waits for 今すぐ始める. */
  secondsLeft: number | null;
  /** The setlist's gap (「8 秒あける」), shown beside the countdown. */
  gapSeconds: number | null;
  onStart: () => void;
  onStop: () => void;
};

export function NextSongCard({
  finished,
  next,
  skipped,
  secondsLeft,
  gapSeconds,
  onStart,
  onStop,
}: NextSongCardProps) {
  const startRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    startRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className={styles.backdrop} data-testid="next-song-card">
      <section className={styles.card} aria-labelledby="next-song-heading">
        <span className={styles.sub}>「{finished}」が終わりました</span>
        <h2 id="next-song-heading" className={styles.heading}>
          次は {next.at} 曲目「{next.title}」
        </h2>
        {skipped && <span className={styles.sub}>{skipped}</span>}
        {secondsLeft !== null ? (
          <p className={styles.count}>
            <span className={styles.seconds} data-testid="next-song-seconds">
              {secondsLeft}
            </span>
            <span>
              秒後に始まります
              {gapSeconds !== null && `（${gapSeconds} 秒あける）`}
            </span>
          </p>
        ) : (
          <p className={styles.wait}>「今すぐ始める」で次の曲へ進みます。</p>
        )}
        <div className={styles.actions}>
          <Button
            ref={startRef}
            variant="primary"
            className={styles.action}
            onClick={onStart}
          >
            今すぐ始める
          </Button>
          <Button
            variant="secondary"
            className={styles.action}
            onClick={onStop}
          >
            ここで止める
          </Button>
        </div>
      </section>
    </div>
  );
}
