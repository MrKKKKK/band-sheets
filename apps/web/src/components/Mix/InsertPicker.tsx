/**
 * The MIX view's plugin picker (D7-3): the effects found on this PC
 * (設定 › プラグイン), narrowed by name; choosing one adds it as the
 * channel's last insert.
 */
import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  filterChoices,
  pluginChoices,
  type PluginChoice,
} from '../../lib/engine/inserts';
import type { PluginCommands } from '../../lib/plugins/plugins';
import { FORMAT_LABELS } from '../../lib/plugins/plugins';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import styles from './InsertPicker.module.css';

export type InsertPickerProps = {
  /** The channel's name. */
  name: string;
  plugins: PluginCommands;
  onPick(choice: PluginChoice): void;
  onClose(): void;
};

type Loaded =
  | { state: 'loading' }
  | { state: 'ready'; choices: PluginChoice[] }
  | { state: 'failed'; error: string };

export function InsertPicker({
  name,
  plugins,
  onPick,
  onClose,
}: InsertPickerProps) {
  const t = useT();
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [query, setQuery] = useState('');
  useEffect(() => {
    let live = true;
    plugins.status().then(
      (status) => {
        if (live) setLoaded({ state: 'ready', choices: pluginChoices(status) });
      },
      (e: unknown) => {
        if (live) setLoaded({ state: 'failed', error: String(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [plugins]);
  const shown =
    loaded.state === 'ready' ? filterChoices(loaded.choices, query) : [];
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('mix.picker.title', { name })}
      size="md"
      footer={<Button onClick={onClose}>{t('mix.picker.cancel')}</Button>}
    >
      <input
        className={styles.filter}
        type="search"
        value={query}
        placeholder={t('plugins.filter')}
        aria-label={t('mix.picker.filter')}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && shown[0]) {
            e.preventDefault();
            onPick(shown[0]);
          }
        }}
      />
      {loaded.state === 'loading' ? (
        <p className={styles.note}>{t('mix.picker.loading')}</p>
      ) : loaded.state === 'failed' ? (
        <p className={styles.note} role="alert">
          {t('mix.picker.failed', { error: loaded.error })}
        </p>
      ) : loaded.choices.length === 0 ? (
        <p className={styles.note}>{t('mix.picker.none')}</p>
      ) : shown.length === 0 ? (
        <p className={styles.note}>{t('mix.picker.noMatch')}</p>
      ) : (
        <ul className={styles.list} aria-label={t('mix.picker.list')}>
          {shown.map((c) => (
            <li key={c.plugin}>
              <button
                type="button"
                className={styles.choice}
                onClick={() => onPick(c)}
              >
                <span className={styles.name}>{c.name}</span>
                <span className={styles.meta}>
                  {c.vendor ? `${c.vendor} · ` : ''}
                  {FORMAT_LABELS[c.format]}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
