/**
 * 「書き出し › ステム」 (#328, docs/export-design.md §9; canvas ExStemSet /
 * ExStemDone): which channels, as what and where, then what was written.
 * The dialog around them is the song's (`ExportDialog`).
 */
import { useId } from 'react';
import { useT } from '../../hooks/useT';
import type { MessageKey } from '../../lib/i18n/i18n';
import type { ExportSong, StemRow } from '../../lib/songExport/exportSong';
import {
  bitsLabel,
  clippedStemLines,
  fileName,
  formatLabel,
  rateLabel,
  signedDb,
  stemName,
  stemsLine,
  stripName,
} from '../../lib/songExport/exportWords';
import {
  clippedStems,
  EXPORT_FORMATS,
  STEM_FORMATS,
  type ExportStemsResult,
  type ExportView,
  type StemKind,
  type StemsTarget,
} from '../../lib/songExport/songExport';
import { LeftOut } from './ExportParts';
import { radios } from './radios';
import styles from './SongExport.module.css';

const KIND_LABEL: Record<StemKind, MessageKey> = {
  track: 'export.stems.kind.track',
  part: 'export.stems.kind.part',
  return: 'export.stems.kind.return',
};

const SILENT_LABEL: Record<NonNullable<StemRow['silent']>, MessageKey> = {
  mute: 'export.stems.muted',
  solo: 'export.stems.soloed',
  empty: 'export.stems.empty',
};

export function StemChoices({
  from,
  rows,
  left,
  target,
  overwrite,
  picked,
  busy,
  onLeft,
  onChange,
  onOverwrite,
  onPick,
}: {
  from: ExportSong;
  rows: readonly StemRow[];
  /** The channels not to write, by their strips' keys. */
  left: ReadonlySet<string>;
  target: StemsTarget;
  overwrite: boolean;
  picked: boolean;
  busy: boolean;
  onLeft(next: ReadonlySet<string>): void;
  onChange(next: StemsTarget): void;
  onOverwrite(on: boolean): void;
  onPick(): void;
}) {
  const t = useT();
  const id = useId();
  const { radio, group } = radios(`${id}-`, busy);
  const able = rows.filter((row) => !row.silent);
  const chosen = able.filter((row) => !left.has(row.strip.key));
  const silent = rows.length - able.length;
  const first = chosen[0] ?? able[0];
  const { extension, bits = [], rates } = EXPORT_FORMATS[target.format];
  const { last } = target;
  const tick = (key: string, on: boolean) => {
    const next = new Set(left);
    if (on) next.delete(key);
    else next.add(key);
    onLeft(next);
  };
  return (
    <div className={styles.choices}>
      <section
        className={styles.stems}
        aria-labelledby={`${id}-channels`}
        data-testid="export-stems"
      >
        <div className={styles.stemsHead}>
          <h3 id={`${id}-channels`}>{t('export.stems.channels')}</h3>
          <span className={styles.muted}>
            {t('export.stems.count', {
              all: String(rows.length),
              count: String(chosen.length),
            })}
            {silent > 0
              ? t('export.stems.count.silent', { count: String(silent) })
              : ''}
          </span>
          <button
            type="button"
            className={styles.button}
            disabled={busy}
            onClick={() => onLeft(new Set())}
          >
            {t('export.stems.all')}
          </button>
          <button
            type="button"
            className={styles.button}
            disabled={busy}
            onClick={() => onLeft(new Set(able.map((row) => row.strip.key)))}
          >
            {t('export.stems.noneOf')}
          </button>
        </div>
        {/* The rows at its end may have nothing to reach by Tab. */}
        <div
          className={styles.tableBox}
          role="region"
          aria-label={t('export.stems.channels')}
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th>
                  <span className={styles.srOnly}>
                    {t('export.stems.write')}
                  </span>
                </th>
                <th>{t('export.stems.number')}</th>
                <th>{t('export.stems.name')}</th>
                <th>{t('export.stems.kind')}</th>
                <th>
                  <span className={styles.srOnly}>{t('export.stems.why')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ strip, number, silent: why }) => {
                const name = stripName(strip, from, t);
                const box = `${id}-${strip.key}`;
                return (
                  <tr key={strip.key}>
                    <td>
                      <input
                        id={box}
                        type="checkbox"
                        checked={!why && !left.has(strip.key)}
                        disabled={busy || why !== null}
                        aria-describedby={why ? `${box}-why` : undefined}
                        onChange={(e) => tick(strip.key, e.target.checked)}
                      />
                    </td>
                    <td className={styles.muted}>
                      {String(number).padStart(2, '0')}
                    </td>
                    <td>
                      <label
                        htmlFor={box}
                        className={why ? styles.muted : undefined}
                      >
                        <span
                          className={styles.dot}
                          data-tone={strip.tone}
                          aria-hidden="true"
                        />
                        {name}
                      </label>
                    </td>
                    <td className={styles.muted}>
                      {t(KIND_LABEL[strip.kind as StemKind])}
                    </td>
                    <td id={`${box}-why`} className={styles.yellow}>
                      {why ? t(SILENT_LABEL[why]) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      {group(
        t('export.format'),
        STEM_FORMATS.map((format) =>
          radio(
            'format',
            formatLabel(format, t),
            target.format === format,
            () =>
              onChange({
                ...target,
                format,
                bits: EXPORT_FORMATS[format].bits?.includes(target.bits)
                  ? target.bits
                  : 24,
              }),
          ),
        ),
      )}
      {group(
        t('export.bits'),
        bits.map((n) =>
          radio('bits', bitsLabel(n, t), target.bits === n, () =>
            onChange({ ...target, bits: n }),
          ),
        ),
      )}
      {group(
        t('export.rate'),
        rates.map((rate) =>
          radio('rate', rateLabel(rate), target.rate === rate, () =>
            onChange({ ...target, rate }),
          ),
        ),
      )}
      <div className={styles.group}>
        <span className={styles.groupName}>{t('export.row.place')}</span>
        <div className={styles.place}>
          <span className={styles.placeLine}>
            <span
              className={`${styles.path} ${styles.pathBox}`}
              data-testid="export-path"
            >
              {(overwrite && last) || target.path}\
            </span>
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              onClick={onPick}
            >
              {t('export.pick')}
            </button>
          </span>
          {last ? (
            <span className={styles.yellow}>
              {overwrite
                ? t('export.stems.over', { folder: fileName(last) })
                : t('export.stems.there', {
                    folder: fileName(last),
                    next: fileName(target.path),
                  })}{' '}
              <button
                type="button"
                className={styles.link}
                disabled={busy}
                onClick={() => onOverwrite(!overwrite)}
              >
                {t(
                  overwrite ? 'export.stems.overNot' : 'export.stems.overwrite',
                )}
              </button>
            </span>
          ) : null}
          <span className={styles.muted}>
            {t(
              picked || overwrite
                ? 'export.stems.place.picked'
                : 'export.stems.place.asks',
            )}
            {first
              ? t('export.stems.example', {
                  file: `${stemName(first.number, stripName(first.strip, from, t))}.${extension}`,
                })
              : ''}
          </span>
        </div>
      </div>
    </div>
  );
}

export function StemResult({
  view,
  result,
  from,
}: {
  view: ExportView;
  result: ExportStemsResult;
  from: ExportSong | null;
}) {
  const t = useT();
  const lines = clippedStemLines(result, from, t);
  const cut = new Set(clippedStems(result));
  return (
    <>
      {lines ? (
        <div role="alert" className={`${styles.box} ${styles.bad}`}>
          <strong>{lines.title}</strong>
          <span>{lines.what}</span>
          <span>{lines.help}</span>
        </div>
      ) : (
        <div className={`${styles.box} ${styles.good}`}>
          <strong>
            {t('export.stems.done', {
              count: String(result.stems.length),
              seconds: String(Math.max(1, Math.round(view.elapsedMs / 1000))),
            })}
          </strong>
        </div>
      )}
      <dl className={styles.rows}>
        <dt>{t('export.row.folder')}</dt>
        <dd className={styles.path}>{view.path}\</dd>
        <dt>{t('export.row.content')}</dt>
        <dd>{stemsLine(result, t)}</dd>
      </dl>
      {/* It has no control to scroll it with. */}
      <div
        className={styles.tableBox}
        role="region"
        aria-label={t('export.stems.files')}
        tabIndex={0}
        data-testid="export-stem-files"
      >
        <table>
          <thead>
            <tr>
              <th>{t('export.row.file')}</th>
              <th>{t('export.stems.peak')}</th>
            </tr>
          </thead>
          <tbody>
            {result.stems.map((stem) => (
              <tr key={`${stem.kind}:${stem.id}`}>
                <td className={styles.path}>{stem.file}</td>
                <td className={cut.has(stem) ? styles.red : undefined}>
                  {signedDb(cut.has(stem) ? 0 : stem.samplePeak)}
                  {cut.has(stem) ? t('export.stems.cut') : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <LeftOut view={view} result={result} from={from} />
    </>
  );
}
