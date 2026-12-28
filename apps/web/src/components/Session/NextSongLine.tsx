/**
 * The line under the chart while a setlist plays (D8-5, #240; canvas
 * SessionMode / Popout): the next song, and what the pedal does. While the
 * next song is about to start by itself: when, with 今すぐ始める / ここで
 * 止める (the end card's words, `NextSongCard`).
 */
import { useT } from '../../hooks/useT';
import styles from './NextSongLine.module.css';

export function NextSongLine({
  next,
  note,
  pedal,
  waiting = '',
  onStart,
  onStop,
}: {
  next: string;
  /** What to know about it (it cannot follow without a break). */
  note?: string;
  /** '' = nothing is mapped. */
  pedal: string;
  /** 「…が 5 秒後に始まります」 / 「カウント…」; '' = nothing starts by itself. */
  waiting?: string;
  /** None = no 「今すぐ始める」 (it is being counted in, or the pop-out). */
  onStart?: () => void;
  onStop?: () => void;
}) {
  const t = useT();
  return (
    <div className={styles.line} data-testid="next-song-line">
      {waiting ? (
        <>
          <strong className={styles.waiting} data-testid="next-song-waiting">
            {waiting}
          </strong>
          <span className={styles.actions}>
            {onStart ? (
              <button type="button" onClick={onStart}>
                {t('session.set.startNow')}
              </button>
            ) : null}
            {onStop ? (
              <button type="button" onClick={onStop}>
                {t('session.set.stopHere')}
              </button>
            ) : null}
          </span>
        </>
      ) : (
        <>
          <span className={styles.next}>
            {next}
            {note ? (
              <span className={styles.note} data-testid="next-song-note">
                {note}
              </span>
            ) : null}
          </span>
          {pedal ? <span className={styles.pedal}>{pedal}</span> : null}
        </>
      )}
    </div>
  );
}
