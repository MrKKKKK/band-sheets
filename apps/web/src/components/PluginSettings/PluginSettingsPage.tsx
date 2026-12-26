import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { Button } from '../Button/Button';
import { useT } from '../../hooks/useT';
import {
  FORMAT_LABELS,
  KIND_LABELS,
  STATE_LABELS,
  failedReason,
  filterRows,
  pluginRows,
  type PathFormat,
  type PluginCommands,
  type PluginRow,
  type PluginsStatus,
} from '../../lib/plugins/plugins';
import styles from './PluginSettings.module.css';

/** How often the page reads the status while a search runs. */
export const SCANNING_EVERY_MS = 300;

export type PluginSettingsPageProps = {
  plugins: PluginCommands;
};

const PATH_FORMATS: readonly PathFormat[] = ['vst3', 'clap'];

/**
 * 設定 › プラグイン (D7-2, docs/mix-design.md §3; canvas 「ICE デスクトップUI案」
 * › SetPlugins): the folders searched for VST3 / CLAP plugins (the standard
 * ones and those added here), 「もう一度探す」, and every plugin found with
 * its format, kind and whether it loads. A page of the desktop settings; it
 * searches by itself the first time it is shown on this device.
 */
export function PluginSettingsPage({ plugins }: PluginSettingsPageProps) {
  const t = useT();
  const id = useId();
  const [status, setStatus] = useState<PluginsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [live, setLive] = useState('');
  const started = useRef(false);
  const wasScanning = useRef(false);

  const say = useCallback((text: string) => {
    // A repeated message is said again (a trailing U+00A0 toggles).
    setLive((prev) => (prev === text ? `${text}\u00a0` : text));
  }, []);

  const take = useCallback(
    (next: PluginsStatus) => {
      // A search that ended is said (its error is the alert's to say).
      if (wasScanning.current && !next.scanning && !next.error) {
        say(
          t('plugins.live.scanned', {
            count: String(pluginRows(next.files).length),
          }),
        );
      }
      wasScanning.current = next.scanning !== null;
      setStatus(next);
    },
    [say, t],
  );

  const run = useCallback(
    async (action: () => Promise<PluginsStatus>) => {
      try {
        const next = await action();
        take(next);
        setError(null);
        return next;
      } catch (e: unknown) {
        setError(String(e));
        return null;
      }
    },
    [take],
  );

  const scan = useCallback(() => {
    // Said when it ends, also when it ended before the answer came.
    wasScanning.current = true;
    return run(() => plugins.scan());
  }, [plugins, run]);

  // The first read; a device that never searched searches now.
  useEffect(() => {
    let cancelled = false;
    void plugins
      .status()
      .then((s) => {
        if (cancelled) return;
        take(s);
        if (s.scannedAt === null && !s.scanning && !started.current) {
          started.current = true;
          void scan();
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [plugins, take, scan]);

  // While a search runs, its progress.
  const scanning = status?.scanning ?? null;
  const isScanning = scanning !== null;
  useEffect(() => {
    if (!isScanning) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void plugins
        .status()
        .then((s) => {
          if (!cancelled) take(s);
        })
        .catch(() => {});
    }, SCANNING_EVERY_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [plugins, isScanning, take]);
  // A search or a retry runs: the folders and the other buttons wait.
  const busy = isScanning || retrying !== null;

  const rows = status ? pluginRows(status.files) : [];
  const shown = filterRows(rows, query);

  const retry = async (row: PluginRow) => {
    setRetrying(row.file.path);
    const next = await run(() => plugins.retry(row.file.path));
    setRetrying(null);
    if (!next) return;
    const file = next.files.find((f) => f.path === row.file.path);
    const after = file ? pluginRows([file]) : [];
    say(
      t('plugins.live.retried', {
        name: row.name,
        state: after.length > 0 ? t(STATE_LABELS[after[0].state]) : '',
      }),
    );
  };

  const addPath = async (format: PathFormat) => {
    const before = status?.paths[format].length ?? 0;
    const next = await run(() => plugins.addPath(format));
    if (next && next.paths[format].length > before) {
      say(t('plugins.live.added'));
    }
  };

  const removePath = async (format: PathFormat, path: string) => {
    const next = await run(() => plugins.removePath(format, path));
    if (next) say(t('plugins.live.removed', { path }));
  };

  return (
    <>
      <p className={styles.live} aria-live="polite" data-testid="plugins-live">
        {live}
      </p>
      <section className={styles.card} aria-labelledby={`${id}-places`}>
        <h4 id={`${id}-places`} className={styles.heading}>
          {t('plugins.places')}
        </h4>
        <div className={styles.grid}>
          {PATH_FORMATS.map((format) => (
            <Fragment key={format}>
              <span className={styles.muted}>{FORMAT_LABELS[format]}</span>
              <div className={styles.inline}>
                {(status?.paths[format] ?? []).map((place) => (
                  <span key={place.path} className={styles.path}>
                    <code>{place.path}</code>
                    {place.default ? null : (
                      <button
                        type="button"
                        className={styles.remove}
                        aria-label={t('plugins.removePlace', {
                          path: place.path,
                        })}
                        disabled={busy}
                        onClick={() => void removePath(format, place.path)}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
                <Button
                  variant="secondary"
                  aria-label={t('plugins.addPlaceFor', {
                    format: FORMAT_LABELS[format],
                  })}
                  disabled={status === null || busy}
                  onClick={() => void addPath(format)}
                >
                  {t('plugins.addPlace')}
                </Button>
              </div>
            </Fragment>
          ))}
          <span />
          <div className={styles.inline}>
            <Button
              variant="primary"
              disabled={status === null || busy}
              onClick={() => void scan()}
            >
              {t('plugins.scanAgain')}
            </Button>
            <span className={styles.hint}>
              {scanning
                ? t('plugins.scanning', {
                    done: String(scanning.done),
                    total: String(scanning.total),
                  })
                : t('plugins.scanNote')}
            </span>
          </div>
        </div>
        {status?.error ? (
          <p className={styles.error} role="alert">
            {status.error}
          </p>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby={`${id}-found`}>
        <div className={styles.foundHead}>
          <h4 id={`${id}-found`} className={styles.heading}>
            {t('plugins.found', { count: String(rows.length) })}
          </h4>
          <input
            className={styles.filter}
            type="search"
            placeholder={t('plugins.filter')}
            aria-label={t('plugins.filterLabel')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {status === null ? (
          <p className={styles.muted}>{t('plugins.reading')}</p>
        ) : rows.length === 0 ? (
          <p className={styles.muted} data-testid="plugins-none">
            {scanning
              ? t('plugins.searching')
              : status.scannedAt === null
                ? t('plugins.never')
                : t('plugins.none')}
          </p>
        ) : shown.length === 0 ? (
          <p className={styles.muted}>{t('plugins.noMatch', { query })}</p>
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table} data-testid="plugins-table">
              <thead>
                <tr>
                  <th scope="col">{t('plugins.col.name')}</th>
                  <th scope="col">{t('plugins.col.format')}</th>
                  <th scope="col">{t('plugins.col.kind')}</th>
                  <th scope="col">{t('plugins.col.state')}</th>
                  <th scope="col">
                    <span className={styles.visuallyHidden}>
                      {t('plugins.col.action')}
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row, n) => {
                  const reason = failedReason(row.file);
                  const detailsId = `${id}-details-${n}`;
                  const expanded = open === row.key;
                  return (
                    <Fragment key={row.key}>
                      <tr>
                        <td>{row.name}</td>
                        <td>{FORMAT_LABELS[row.format]}</td>
                        <td>{row.kind ? t(KIND_LABELS[row.kind]) : '—'}</td>
                        <td>
                          <span className={styles[`chip_${row.state}`]}>
                            {t(STATE_LABELS[row.state])}
                          </span>
                          {reason ? (
                            <span className={styles.reason}>
                              {t(reason.key)}
                              {reason.detail ? (
                                <code> {reason.detail}</code>
                              ) : null}
                            </span>
                          ) : null}
                        </td>
                        <td>
                          {row.state === 'usable' ? (
                            <Button
                              variant="secondary"
                              aria-label={t('plugins.detailsOf', {
                                name: row.name,
                              })}
                              aria-expanded={expanded}
                              aria-controls={expanded ? detailsId : undefined}
                              onClick={() => setOpen(expanded ? null : row.key)}
                            >
                              {t('plugins.details')}
                            </Button>
                          ) : row.state === 'failed' ? (
                            <Button
                              variant="secondary"
                              aria-label={t('plugins.retryOf', {
                                name: row.name,
                              })}
                              disabled={busy}
                              onClick={() => void retry(row)}
                            >
                              {retrying === row.file.path
                                ? t('plugins.retrying')
                                : t('plugins.retry')}
                            </Button>
                          ) : null}
                        </td>
                      </tr>
                      {expanded && row.plugin ? (
                        <tr id={detailsId} className={styles.detailsRow}>
                          <td colSpan={5}>
                            <dl className={styles.details}>
                              <dt>{t('plugins.vendor')}</dt>
                              <dd>{row.plugin.vendor || '—'}</dd>
                              <dt>{t('plugins.id')}</dt>
                              <dd>
                                <code>{row.plugin.id}</code>
                              </dd>
                              <dt>{t('plugins.file')}</dt>
                              <dd>
                                <code>{row.file.path}</code>
                              </dd>
                            </dl>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </section>
    </>
  );
}
