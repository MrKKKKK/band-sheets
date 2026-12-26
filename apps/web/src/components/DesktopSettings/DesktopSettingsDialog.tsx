import { useId, useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { LanguagePicker } from '../LanguagePicker/LanguagePicker';
import { SheetSettings } from '../SettingsDialog/SheetSettings';
import type { DeviceSettings } from '../../lib/deviceSettings';
import {
  DESKTOP_SETTINGS_PAGES,
  type DesktopSettingsPage,
} from '../../lib/desktopSettingsPages';
import {
  loadDeviceSettings,
  saveDeviceSettings,
  type KeyValueStorage,
} from '../../lib/storage';
import layout from '../SettingsDialog/SettingsDialog.module.css';
import styles from './DesktopSettingsDialog.module.css';

export type DesktopSettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  /** 譜面の表示 is read from and saved to this device's storage at once. */
  storage: KeyValueStorage | null;
  /** The 同期・端末 page (Root: `DesktopSyncPage`). */
  sync: ReactNode;
  /** The MIDI page (Root: `MidiSettingsPage`); null where MIDI is not available. */
  midi: ReactNode | null;
  /** The AI 連携 page once D3 has one; unset = the note of its stage. */
  ai?: ReactNode;
  /** The オーディオ page (D4's engine trial, #226); unset = the note of its stage. */
  audio?: ReactNode;
  /** The プラグイン page (D7-2, Root: `PluginSettingsPage`); unset = the note of its stage. */
  plugins?: ReactNode;
  /** The page shown first. */
  initialPage?: DesktopSettingsPage;
};

/**
 * The desktop app's settings (#216 D1-2; canvas 「ICE デスクトップUI案」 ›
 * 設定): a page list on the left, the page on the right, like the web
 * app's `SettingsDialog`. Pages of later stages say which stage builds
 * them. Every choice is saved at once.
 */
export function DesktopSettingsDialog({
  open,
  onClose,
  storage,
  sync,
  midi,
  ai,
  audio,
  plugins,
  initialPage = 'sync',
}: DesktopSettingsDialogProps) {
  const t = useT();
  const [page, setPage] = useState<DesktopSettingsPage>(initialPage);
  const [sheet, setSheet] = useState<DeviceSettings>(() =>
    loadDeviceSettings(storage),
  );
  const id = useId();
  const changeSheet = <K extends keyof DeviceSettings>(
    key: K,
    value: DeviceSettings[K],
  ) => {
    const next = { ...sheet, [key]: value };
    setSheet(next);
    saveDeviceSettings(storage, next);
  };
  const info =
    DESKTOP_SETTINGS_PAGES.find((p) => p.id === page) ??
    DESKTOP_SETTINGS_PAGES[0];
  const filled = (p: DesktopSettingsPage) =>
    (p === 'ai' && ai) ||
    (p === 'audio' && audio) ||
    (p === 'plugins' && plugins)
      ? true
      : false;
  const later = filled(info.id) ? undefined : info.later;

  const content = (() => {
    switch (info.id) {
      case 'general':
        return (
          <>
            <LanguagePicker />
            <p className={styles.laterWhat}>{t('settings.general.later')}</p>
          </>
        );
      case 'sheet':
        return <SheetSettings settings={sheet} onChange={changeSheet} />;
      case 'sync':
        return sync;
      case 'midi':
        return (
          midi ?? (
            <p className={styles.laterWhat}>{t('settings.midiUnavailable')}</p>
          )
        );
      case 'ai':
        return ai ?? null;
      case 'audio':
        return audio ?? null;
      case 'plugins':
        return plugins ?? null;
      default:
        return null;
    }
  })();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('settings.title')}
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose}>
          {t('settings.close')}
        </Button>
      }
    >
      <div className={layout.layout}>
        <nav className={layout.nav} aria-label={t('settings.pages')}>
          <ul className={layout.navList}>
            {DESKTOP_SETTINGS_PAGES.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className={`${layout.navItem} ${styles.navItem}`}
                  aria-current={p.id === info.id ? 'true' : undefined}
                  onClick={() => setPage(p.id)}
                >
                  <span>{t(p.label)}</span>
                  {p.later && !filled(p.id) ? (
                    <span className={styles.stage}>
                      {t('settings.later.badge')}
                    </span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          <p className={layout.navNote}>{t('settings.savedHere')}</p>
        </nav>
        <section
          className={layout.body}
          aria-labelledby={`${id}-heading`}
          data-testid={`settings-${info.id}`}
        >
          <h3 id={`${id}-heading`} className={layout.heading}>
            {t(info.label)}
          </h3>
          {later ? (
            <div className={styles.later} data-testid="settings-later">
              <p className={styles.laterStage}>
                {t('settings.later.stage', { stage: t(later.stage) })}
              </p>
              <p className={styles.laterWhat}>
                {t('settings.later.what', { what: t(later.what) })}
              </p>
            </div>
          ) : (
            content
          )}
        </section>
      </div>
    </Dialog>
  );
}
