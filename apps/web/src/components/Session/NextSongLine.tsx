/**
 * The line under the chart while a setlist plays (D8-5, #240; canvas
 * SessionMode / Popout): the next song, and what the pedal does.
 */
import styles from './NextSongLine.module.css';

export function NextSongLine({
  next,
  pedal,
}: {
  next: string;
  /** '' = nothing is mapped. */
  pedal: string;
}) {
  return (
    <div className={styles.line} data-testid="next-song-line">
      <span className={styles.next}>{next}</span>
      {pedal ? <span className={styles.pedal}>{pedal}</span> : null}
    </div>
  );
}
