/** What kind of file, how loud and where (#328): a song's and a setlist's. */
import { useId, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import type { MessageKey } from '../../lib/i18n/i18n';
import {
  bitsLabel,
  formatLabel,
  lufsText,
  rateLabel,
} from '../../lib/songExport/exportWords';
import {
  EXPORT_FORMATS,
  EXPORT_LUFS,
  MAX_LUFS,
  MIN_LUFS,
  lufsOk,
  withFormat,
  type ExportFormat,
  type ExportTarget,
} from '../../lib/songExport/songExport';
import { radios } from './radios';
import styles from './SongExport.module.css';

const FORMATS: readonly ExportFormat[] = ['wav', 'flac', 'mp3', 'aac'];

export function Choices({
  target,
  busy,
  onChange,
  place,
}: {
  target: ExportTarget;
  busy: boolean;
  onChange(next: ExportTarget): void;
  /** `Place`. */
  place: ReactNode;
}) {
  const t = useT();
  const id = useId();
  const { radio, group } = radios(`${id}-`, busy);
  const offers = EXPORT_FORMATS[target.format];
  return (
    <div className={styles.choices}>
      {group(
        t('export.format'),
        FORMATS.map((format) =>
          radio(
            'format',
            formatLabel(format, t),
            target.format === format,
            () => onChange(withFormat(target, format)),
          ),
        ),
      )}
      {offers.bits
        ? group(
            t('export.bits'),
            offers.bits.map((bits) =>
              radio('bits', bitsLabel(bits, t), target.bits === bits, () =>
                onChange({ ...target, bits }),
              ),
            ),
          )
        : null}
      {offers.kbps
        ? group(
            t('export.kbps'),
            offers.kbps.map((kbps) =>
              radio(
                'kbps',
                t('export.kbps.value', { kbps: String(kbps) }),
                target.kbps === kbps,
                () => onChange({ ...target, kbps }),
              ),
            ),
          )
        : null}
      {group(
        t('export.rate'),
        offers.rates.map((rate) =>
          radio('rate', rateLabel(rate), target.rate === rate, () =>
            onChange({ ...target, rate }),
          ),
        ),
      )}
      {group(
        t('export.level'),
        <>
          {radio('level', t('export.level.asIs'), !target.align, () =>
            onChange({ ...target, align: false }),
          )}
          {radio('level', t('export.level.align'), target.align, () =>
            onChange({ ...target, align: true }),
          )}
        </>,
      )}
      {target.align ? (
        <Lufs
          lufs={target.lufs}
          busy={busy}
          onChange={(lufs) => onChange({ ...target, lufs })}
        />
      ) : null}
      {place}
    </div>
  );
}

/** The target loudness: one of the usual ones, or a number typed. */
function Lufs({
  lufs,
  busy,
  onChange,
}: {
  lufs: number;
  busy: boolean;
  /** NaN = what is typed is no number yet. */
  onChange(lufs: number): void;
}) {
  const t = useT();
  const id = useId();
  const [typed, setTyped] = useState<string | null>(
    EXPORT_LUFS.includes(lufs) ? null : Number.isNaN(lufs) ? '' : String(lufs),
  );
  const wrong = !lufsOk(lufs);
  const NAMES: Record<number, MessageKey> = {
    [-14]: 'export.level.streaming',
    [-9]: 'export.level.loud',
  };
  return (
    <div className={styles.group}>
      <span />
      <div className={styles.lufs}>
        <span className={styles.lufsLine}>
          <label>
            {t('export.level.target')}
            <select
              value={typed === null ? lufs : 'typed'}
              disabled={busy}
              onChange={(e) => {
                const typing = e.target.value === 'typed';
                setTyped(typing ? String(lufs) : null);
                if (!typing) onChange(Number(e.target.value));
              }}
            >
              {EXPORT_LUFS.map((v) => (
                <option key={v} value={v}>
                  {t(NAMES[v] ?? 'export.level.lufs', { lufs: lufsText(v) })}
                </option>
              ))}
              <option value="typed">{t('export.level.typed')}</option>
            </select>
          </label>
          {typed === null ? null : (
            <label>
              <input
                type="number"
                aria-label={t('export.level.number')}
                aria-invalid={wrong}
                aria-describedby={wrong ? `${id}-wrong` : undefined}
                min={MIN_LUFS}
                max={MAX_LUFS}
                step="any"
                value={typed}
                disabled={busy}
                onChange={(e) => {
                  setTyped(e.target.value);
                  onChange(
                    e.target.value === '' ? NaN : Number(e.target.value),
                  );
                }}
              />
              LUFS
            </label>
          )}
        </span>
        {wrong ? (
          <span id={`${id}-wrong`} className={styles.wrong}>
            {t('export.level.wrong', {
              min: lufsText(MIN_LUFS),
              max: lufsText(MAX_LUFS),
            })}
          </span>
        ) : null}
        <span className={styles.muted}>{t('export.level.note')}</span>
      </div>
    </div>
  );
}

/** Where it goes, with 「場所を選ぶ…」. */
export function Place({
  path,
  busy,
  onPick,
  children,
}: {
  path: string;
  busy: boolean;
  onPick(): void;
  /** Under it. */
  children: ReactNode;
}) {
  const t = useT();
  return (
    <div className={styles.group}>
      <span className={styles.groupName}>{t('export.row.place')}</span>
      <div className={styles.place}>
        <span className={styles.placeLine}>
          <span
            className={`${styles.path} ${styles.pathBox}`}
            data-testid="export-path"
          >
            {path}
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
        <span className={styles.muted}>{children}</span>
      </div>
    </div>
  );
}
