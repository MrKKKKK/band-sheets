/**
 * Session mode's strip above the performance panel (D5-3a, #231; canvas
 * SessionStudio): the song's sections as chips, the one the playhead is in
 * marked, each moving the playhead to its start; and how far the song is.
 */
import { useT } from '../../hooks/useT';
import type { EngineSection } from '../../lib/engine/songParts';
import styles from './SessionStrip.module.css';

export type SessionStripProps = {
  sections: readonly EngineSection[];
  /** The section the playhead is in (-1 = none). */
  current: number;
  /** 0 … 1. */
  progress: number;
  onSeek(section: EngineSection): void;
  disabled?: boolean;
};

export function SessionStrip({
  sections,
  current,
  progress,
  onSeek,
  disabled = false,
}: SessionStripProps) {
  const t = useT();
  const pct = Math.round(progress * 100);
  return (
    <div className={styles.strip} data-testid="session-strip">
      <div
        className={styles.chips}
        role="group"
        aria-label={t('session.sections')}
      >
        {sections.map((s, i) => {
          const label = s.label || t('session.section.unnamed');
          return (
            <button
              key={`${i}-${s.label}`}
              type="button"
              className={styles.chip}
              aria-current={i === current ? 'true' : undefined}
              aria-label={t('session.section.go', { label })}
              disabled={disabled}
              onClick={() => onSeek(s)}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div
        className={styles.track}
        role="progressbar"
        aria-label={t('session.progress')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className={styles.fill} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
