/**
 * What the arrange view draws for imported audio files (D12, #334; canvas
 * 「ICE デスクトップUI案」 › Imp…): the mark where dragged files would go and
 * the tag beside the pointer, the frames of files that are not in the song
 * yet (dashed, striped, a round state mark), the toolbar's band, and the
 * results' list. `lib/audioImport/importer.ts` has the state.
 */
import type { ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import {
  notesOf,
  tells,
  type ImportNote,
  type ImportNotice,
  type ImportRow,
  type ImportState,
  type MidiRow,
} from '../../lib/audioImport/importer';
import {
  damageWords,
  gb,
  importCounts,
  importWords,
  midiWords,
  reasonWords,
  refusalWords,
  type Ghost,
  type ImportRefusal,
} from '../../lib/audioImport/importWords';
import type { MessageKey, Translate } from '../../lib/i18n/i18n';
import styles from './ImportParts.module.css';

/** The tag beside the pointer (`x`, `y` in the window). */
export function DropTag({
  x,
  y,
  name,
  note,
  alt,
  refusal,
}: {
  x: number;
  y: number;
  name: string;
  note: string;
  alt: boolean;
  refusal: ImportRefusal | null;
}) {
  const t = useT();
  const [title, text] = refusal ? refusalWords(refusal, t) : [name, note];
  return (
    <div
      className={`${styles.tag} ${
        refusal ? styles.bad : alt ? styles.toBeat : styles.toBar
      }`}
      style={{
        left: `min(${x + 16}px, 100vw - 380px)`,
        top: `min(${y + 8}px, 100vh - 64px)`,
      }}
      aria-hidden="true"
      data-testid="import-tag"
    >
      <strong>{title}</strong>
      <span>{text}</span>
    </div>
  );
}

/** The line where the files' heads would be, in a row's lane. */
export function DropMark({
  x,
  alt,
  label,
}: {
  x: number;
  alt: boolean;
  /** Only on the first row. */
  label?: { name: string; place: string };
}) {
  return (
    <span
      className={`${styles.mark} ${alt ? styles.toBeat : styles.toBar}`}
      style={{ left: x }}
      aria-hidden="true"
      data-testid="import-mark"
    >
      {label ? (
        <>
          <span className={styles.arrow} />
          <span className={styles.markLabel}>
            <strong>{label.name}</strong>
            <span> · {label.place}</span>
          </span>
        </>
      ) : null}
    </span>
  );
}

const MARKS: Record<Ghost['mark'], string> = {
  waiting: '…',
  reading: '↓',
  read: '✓',
  recording: '●',
  failed: '!',
  asking: '?',
};

export function GhostClip({
  ghost,
  left,
  width,
  onGiveUp,
}: {
  ghost: Ghost;
  left: number;
  width: number;
  onGiveUp(): void;
}) {
  const t = useT();
  return (
    <div
      role="group"
      aria-label={t('arrange.import.file.label', {
        name: ghost.name,
        state: ghost.text,
      })}
      className={`${styles.ghost} ${styles[ghost.mark]}`}
      style={{ left, width }}
      data-testid={`import-file-${ghost.name}`}
    >
      <span className={styles.ghostLine}>
        <span className={styles.round} aria-hidden="true">
          {MARKS[ghost.mark]}
        </span>
        <strong>{ghost.name}</strong>
        <span className={styles.ghostState}>{ghost.text}</span>
      </span>
      {ghost.giveUp ? (
        <button
          type="button"
          aria-label={t('arrange.import.file.cancel', { name: ghost.name })}
          onClick={onGiveUp}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

/** A new track that is not in the song yet: its head and an empty lane. */
export function GhostRow({
  name,
  hover = false,
  width,
  headClass,
  children,
}: {
  name: string;
  /** Files are only held over the view. */
  hover?: boolean;
  width: number;
  headClass: string;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <div
      className={`${styles.row} ${hover ? styles.rowHover : ''}`}
      {...(hover
        ? { 'aria-hidden': true }
        : {
            role: 'group',
            'aria-label': `${name} ${t('arrange.import.newTrack')}`,
          })}
      data-testid="import-new-track"
    >
      <div className={`${headClass} ${styles.rowHead}`}>
        <span className={styles.rowName}>
          <strong>{hover ? `＋ ${name}` : name}</strong>
          <span>{t('arrange.import.newTrack')}</span>
        </span>
      </div>
      <div className={styles.lane} style={{ width }}>
        {children}
      </div>
    </div>
  );
}

/** The toolbar's band. */
export function ImportBand({
  state,
  recording,
  onCancelAll,
  onOpen,
  onUndo,
  onDismiss,
}: {
  state: ImportState;
  recording: boolean;
  onCancelAll(): void;
  onOpen(): void;
  onUndo(): void;
  onDismiss(): void;
}) {
  const t = useT();
  const words = importWords(state, t);
  if (words === null) return null;
  const { job, notice, rows } = state;
  const { asking, failed } = importCounts(rows);
  const tone = job?.shown
    ? ''
    : notice
      ? notice.kind === 'left'
        ? styles.warn
        : styles.error
      : asking + failed > 0
        ? styles.warn
        : styles.good;
  // Something the list tells besides 「N つ読み込みました」.
  const more = rows.some(
    (r) => r.state !== 'placed' || r.midi !== undefined || tells(r),
  );
  return (
    <div className={`${styles.band} ${tone}`} data-testid="import-band">
      <span>{words}</span>
      {job?.shown ? (
        <button
          type="button"
          onClick={onCancelAll}
          disabled={job.phase === 'storing'}
        >
          {t('arrange.import.cancelAll')}
        </button>
      ) : notice ? (
        <>
          {notice.kind === 'memory' ? (
            <button
              type="button"
              aria-expanded={state.open}
              onClick={onOpen}
              data-testid="import-open"
            >
              {t('arrange.import.memory.details')}
            </button>
          ) : null}
          <button type="button" onClick={onDismiss}>
            {t('arrange.import.close')}
          </button>
        </>
      ) : (
        <>
          {more ? (
            <button
              type="button"
              aria-expanded={state.open}
              onClick={onOpen}
              data-testid="import-open"
            >
              {t('arrange.import.results')}
            </button>
          ) : null}
          {state.canUndo ? (
            <button type="button" onClick={onUndo} disabled={recording}>
              {t('arrange.undo')}
            </button>
          ) : null}
        </>
      )}
    </div>
  );
}

const NOTES: Record<ImportNote, MessageKey> = {
  channels: 'arrange.import.note.channels',
  delay: 'arrange.import.note.delay',
  quieter: 'arrange.import.note.quieter',
};

function rowWords(row: ImportRow, t: Translate): string[] {
  if (row.state === 'failed')
    return [reasonWords(row.reason ?? '', row.message ?? '', t)];
  if (row.state !== 'placed') return damageWords(row.info?.damage ?? {}, t);
  if (row.midi) return midiWords(row, t);
  const notes = notesOf(row.info).map((n) =>
    t(NOTES[n], { count: String(row.info?.sourceChannels ?? 0) }),
  );
  return notes.length > 0 ? notes : [t('arrange.import.placed')];
}

const ORDER: Record<ImportRow['state'], number> = {
  asking: 0,
  placing: 0,
  failed: 1,
  placed: 2,
};

/** 「読み込みの結果」: a line per file, what waits for an answer first. */
export function ImportResults({
  rows,
  recording,
  onAnswer,
  onRetime,
  onClose,
}: {
  rows: readonly ImportRow[];
  recording: boolean;
  onAnswer(key: string, put: boolean): void;
  /** A MIDI file whose tempo is not the song's. */
  onRetime(key: string, as: MidiRow['as']): void;
  onClose(): void;
}) {
  const t = useT();
  const { placed, asking, failed } = importCounts(rows);
  const summary = [
    t('arrange.import.summary', {
      count: String(rows.length),
      placed: String(placed),
    }),
    ...(asking > 0
      ? [t('arrange.import.waitingAnswer', { count: String(asking) })]
      : []),
    ...(failed > 0
      ? [t('arrange.import.notPlaced', { count: String(failed) })]
      : []),
  ].join(' · ');
  const weight = (r: ImportRow) => ORDER[r.state] + (tells(r) ? 0 : 0.5);
  return (
    <section
      className={styles.panel}
      aria-label={t('arrange.import.resultsTitle')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      data-testid="import-results"
    >
      <header>
        <strong>{t('arrange.import.resultsTitle')}</strong>
        <span className={styles.muted}>{summary}</span>
        <button
          type="button"
          aria-label={t('arrange.import.close')}
          onClick={onClose}
          data-testid="import-results-close"
        >
          ×
        </button>
      </header>
      <ul>
        {[...rows]
          .sort((a, b) => weight(a) - weight(b))
          .map((row) => {
            const note = tells(row);
            const midi = row.midi;
            const [tone, mark] =
              row.state === 'failed'
                ? [styles.failed, '×']
                : row.state !== 'placed'
                  ? [styles.asking, '?']
                  : note
                    ? [styles.reading, 'i']
                    : [styles.read, '✓'];
            return (
              <li key={row.key} data-testid={`import-result-${row.name}`}>
                <span className={`${styles.round} ${tone}`} aria-hidden="true">
                  {mark}
                </span>
                <strong>{row.name}</strong>
                <span className={styles.muted}>
                  {rowWords(row, t).map((line) => (
                    <span key={line}>{line}</span>
                  ))}
                  {midi && midi.songTempo !== null ? (
                    <span
                      className={styles.retime}
                      role="group"
                      aria-label={t('arrange.import.midi.placing', {
                        name: row.name,
                      })}
                    >
                      {(['beats', 'seconds'] as const).map((as) => (
                        <button
                          key={as}
                          type="button"
                          aria-pressed={midi.as === as}
                          disabled={recording}
                          onClick={() => {
                            if (!midi.busy && midi.as !== as)
                              onRetime(row.key, as);
                          }}
                        >
                          {as === 'beats'
                            ? t('arrange.import.midi.beats')
                            : t('arrange.import.midi.seconds')}
                        </button>
                      ))}
                    </span>
                  ) : null}
                </span>
                {row.state === 'asking' || row.state === 'placing' ? (
                  <span className={styles.answers}>
                    <button
                      type="button"
                      aria-label={t('arrange.import.putAnywayOf', {
                        name: row.name,
                      })}
                      disabled={recording || row.state === 'placing'}
                      onClick={() => onAnswer(row.key, true)}
                    >
                      {t('arrange.import.putAnyway')}
                    </button>
                    <button
                      type="button"
                      aria-label={t('arrange.import.file.cancel', {
                        name: row.name,
                      })}
                      disabled={row.state === 'placing'}
                      onClick={() => onAnswer(row.key, false)}
                    >
                      {t('arrange.track.cancel')}
                    </button>
                  </span>
                ) : null}
              </li>
            );
          })}
      </ul>
    </section>
  );
}

/** The clips' memory is too small: how much, and what helps. */
export function ImportMemory({
  notice,
  onClose,
}: {
  notice: Extract<ImportNotice, { kind: 'memory' }>;
  onClose(): void;
}) {
  const t = useT();
  const song = Math.max(0, notice.limit - (notice.needs - notice.over));
  return (
    <section
      className={`${styles.panel} ${styles.memory}`}
      aria-label={t('arrange.import.memory.details')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
      data-testid="import-memory"
    >
      <strong className={styles.memoryTitle}>
        {t('arrange.import.memory.title', { count: String(notice.count) })}
      </strong>
      <p>
        {t('arrange.import.memory.text', {
          limit: gb(notice.limit),
          over: gb(notice.over),
        })}
      </p>
      <p className={styles.sum}>
        {t('arrange.import.memory.sum', {
          song: gb(song),
          files: gb(notice.needs),
          total: gb(song + notice.needs),
          limit: gb(notice.limit),
        })}
      </p>
      <ul className={styles.ways}>
        <li>{t('arrange.import.memory.delete')}</li>
        <li>{t('arrange.import.memory.shorten')}</li>
        <li>{t('arrange.import.memory.mono')}</li>
      </ul>
      <button
        type="button"
        onClick={onClose}
        data-testid="import-results-close"
      >
        {t('arrange.import.close')}
      </button>
    </section>
  );
}
