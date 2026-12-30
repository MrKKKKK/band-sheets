/** What the export dialog's contents share (#328). */
import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import type { ExportSong } from '../../lib/songExport/exportSong';
import { insertLines, passedBy } from '../../lib/songExport/exportWords';
import type { ExportResult, ExportView } from '../../lib/songExport/songExport';
import styles from './SongExport.module.css';

export function FootButton({
  label,
  onClick,
  primary = false,
  start = false,
  disabled = false,
}: {
  label: string;
  onClick(): void;
  primary?: boolean;
  /** At the left end. */
  start?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={[
        styles.button,
        primary ? styles.primary : '',
        start ? styles.start : '',
      ].join(' ')}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

export function Notice({
  mark,
  what,
  note,
  end,
}: {
  mark: string;
  what: string;
  note: string;
  end?: ReactNode;
}) {
  return (
    <li>
      <span className={styles.mark} aria-hidden="true">
        {mark}
      </span>
      <span className={styles.notice}>
        <strong>{what}</strong>
        <span className={styles.muted}>{note}</span>
      </span>
      {end}
    </li>
  );
}

/** What did not get into the files, or not as it should. */
export function LeftOut({
  view,
  result,
  from,
}: {
  view: ExportView;
  result: Pick<ExportResult, 'inserts' | 'latencyCapped'>;
  from: ExportSong | null;
}) {
  const t = useT();
  const passed = passedBy(view.notes.inserts, result);
  const silent = view.notes.clips;
  if (passed.length === 0 && silent.length === 0 && !result.latencyCapped)
    return null;
  return (
    <section
      className={styles.warn}
      aria-label={t('export.left.title')}
      data-testid="export-left"
    >
      <ul>
        {passed.length > 0 ? (
          <Notice
            mark="P"
            what={t('export.left.inserts', {
              count: String(passed.length),
            })}
            note={insertLines(passed, from, t)}
          />
        ) : null}
        {silent.length > 0 ? (
          <Notice
            mark="…"
            what={t('export.left.clips', { count: String(silent.length) })}
            note={silent.map((c) => c.id).join(t('export.warn.join'))}
          />
        ) : null}
        {result.latencyCapped ? (
          <Notice
            mark="P"
            what={t('export.left.latency')}
            note={t('export.left.latency.note')}
          />
        ) : null}
      </ul>
    </section>
  );
}
