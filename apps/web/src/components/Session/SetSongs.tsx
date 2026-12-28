/**
 * The setlist's songs on the left of the session mode (D8-5, #240; canvas
 * SessionMode): the open one 「演奏中」, the one after it 「次」; a click opens
 * a song (the open one: from its start). A song that is not in the list
 * cannot be chosen.
 */
import { useT } from '../../hooks/useT';
import type { SetPlayContext } from '../../lib/setPlay';
import styles from './SetSongs.module.css';

export function SetSongs({
  set,
  disabled = false,
  onGo,
}: {
  set: SetPlayContext;
  disabled?: boolean;
  onGo(at: number): void;
}) {
  const t = useT();
  return (
    <aside className={styles.songs} aria-label={t('session.set.list')}>
      <h2 className={styles.heading}>{set.kindLabel}</h2>
      <ol className={styles.list}>
        {set.list.map((s) => {
          const mark = s.missing
            ? t('session.set.missing')
            : s.current
              ? t('session.set.playing')
              : s.at === set.next?.at
                ? t('session.set.next')
                : '';
          return (
            <li key={s.at}>
              <button
                type="button"
                className={styles.song}
                aria-current={s.current || undefined}
                disabled={disabled || s.missing}
                onClick={() => onGo(s.at)}
                data-testid={`set-song-${s.at}`}
              >
                <span className={styles.number}>{s.at}</span>
                <span className={styles.title}>{s.title}</span>
                {mark ? <span className={styles.mark}>{mark}</span> : null}
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
