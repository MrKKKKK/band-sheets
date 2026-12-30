/**
 * The file being written, in the transport band of every view (#328, canvas
 * ExMixClosed): how far it is while the dialog is closed, then what became
 * of it, until that was seen.
 */
import { useT } from '../../hooks/useT';
import type { SongExport } from '../../hooks/useSongExport';
import { fileName } from '../../lib/songExport/exportWords';
import { levelOf, wholePercent } from '../../lib/songExport/songExport';
import styles from './SongExport.module.css';

export function ExportChip({
  exports,
  onOpen,
}: {
  exports: SongExport;
  onOpen(): void;
}) {
  const t = useT();
  const { view, commands } = exports;
  if (!view) return null;
  if (view.phase === 'done' || view.phase === 'failed') {
    const level = view.result ? levelOf(view.result) : 'clipped';
    const text =
      view.phase === 'failed'
        ? t('export.chip.failed')
        : t(
            level === 'clipped'
              ? 'export.chip.clipped'
              : level === 'risky'
                ? 'export.chip.risky'
                : 'export.chip.done',
            { file: fileName(view.path) },
          );
    const tone =
      level === 'clipped'
        ? styles.bad
        : level === 'risky'
          ? styles.care
          : styles.good;
    return (
      <div
        role="status"
        className={`${styles.ended} ${tone}`}
        data-testid="export-chip"
      >
        <span className={styles.endedText} title={text}>
          {text}
        </span>
        <button type="button" onClick={onOpen}>
          {t('export.chip.result')}
        </button>
        {view.phase === 'done' ? (
          <button
            type="button"
            onClick={() => void commands.reveal().catch(() => {})}
          >
            {t('export.reveal')}
          </button>
        ) : null}
        <button
          type="button"
          aria-label={t('export.chip.dismiss')}
          onClick={() => void exports.dismiss().catch(() => {})}
        >
          ×
        </button>
      </div>
    );
  }
  const percent = wholePercent(view);
  return (
    <button
      type="button"
      className={styles.chip}
      aria-label={t('export.chip.open')}
      onClick={onOpen}
      data-testid="export-chip"
    >
      <span className={styles.chipBar} aria-hidden="true">
        <span style={{ width: `${percent ?? 0}%` }} />
      </span>
      {percent === null
        ? t('export.chip.preparing')
        : t('export.chip.running', { percent: String(percent) })}
    </button>
  );
}
