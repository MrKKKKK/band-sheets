/**
 * The file being written, in the transport band of every view (#328, canvas
 * ExMixClosed): how far it is while the dialog is closed, then what became
 * of it, until that was seen.
 */
import { useT } from '../../hooks/useT';
import type { SongExport } from '../../hooks/useSongExport';
import { fileName } from '../../lib/songExport/exportWords';
import { isOver, levelOf, wholePercent } from '../../lib/songExport/songExport';
import styles from './SongExport.module.css';

export function ExportChip({
  exports,
  hidden,
  onOpen,
}: {
  exports: SongExport;
  /**
   * The dialog is open over it. It is only seen through: a button that is
   * not drawn loses the focus, which then could not come back to it.
   */
  hidden: boolean;
  onOpen(): void;
}) {
  const t = useT();
  const { view, commands } = exports;
  if (!view) return null;
  const over = isOver(view.phase);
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
  const percent = wholePercent(view);
  return (
    <div
      className={over ? `${styles.ended} ${tone}` : styles.running}
      style={hidden ? { opacity: 0 } : undefined}
      data-testid="export-chip"
    >
      {/* There from the beginning, so that the end is read out. */}
      <span
        role="status"
        className={styles.endedText}
        title={over ? text : undefined}
      >
        {over && !hidden ? text : ''}
      </span>
      <button
        type="button"
        className={over ? undefined : styles.chip}
        title={over ? undefined : t('export.chip.open')}
        onClick={onOpen}
      >
        {over ? (
          t('export.chip.result')
        ) : (
          <>
            <span className={styles.chipBar} aria-hidden="true">
              <span style={{ width: `${percent ?? 0}%` }} />
            </span>
            {percent === null
              ? t('export.chip.preparing')
              : t('export.chip.running', { percent: String(percent) })}
          </>
        )}
      </button>
      {view.phase === 'done' ? (
        <button
          type="button"
          onClick={() => void commands.reveal().catch(() => {})}
        >
          {t('export.reveal')}
        </button>
      ) : null}
      {over ? (
        <button
          type="button"
          aria-label={t('export.chip.dismiss')}
          onClick={() => void exports.dismiss().catch(() => {})}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}
