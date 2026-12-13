import { useId, useState, type ReactNode } from 'react';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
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
  initialPage = 'sync',
}: DesktopSettingsDialogProps) {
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
  const later = info.id === 'ai' && ai ? undefined : info.later;

  const content = (() => {
    switch (info.id) {
      case 'sheet':
        return <SheetSettings settings={sheet} onChange={changeSheet} />;
      case 'sync':
        return sync;
      case 'midi':
        return (
          midi ?? (
            <p className={styles.laterWhat}>
              MIDI 機器は、この環境では使えません。
            </p>
          )
        );
      case 'ai':
        return ai ?? null;
      default:
        return null;
    }
  })();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="設定"
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose}>
          閉じる
        </Button>
      }
    >
      <div className={layout.layout}>
        <nav className={layout.nav} aria-label="設定の項目">
          <ul className={layout.navList}>
            {DESKTOP_SETTINGS_PAGES.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className={`${layout.navItem} ${styles.navItem}`}
                  aria-current={p.id === info.id ? 'true' : undefined}
                  onClick={() => setPage(p.id)}
                >
                  <span>{p.label}</span>
                  {p.later && !(p.id === 'ai' && ai) ? (
                    <span className={styles.stage}>準備中</span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          <p className={layout.navNote}>
            設定はこのパソコンに保存します（端末ごとに違ってよい）。
          </p>
        </nav>
        <section
          className={layout.body}
          aria-labelledby={`${id}-heading`}
          data-testid={`settings-${info.id}`}
        >
          <h3 id={`${id}-heading`} className={layout.heading}>
            {info.label}
          </h3>
          {later ? (
            <div className={styles.later} data-testid="settings-later">
              <p className={styles.laterStage}>
                この項目は {later.stage} で作ります。
              </p>
              <p className={styles.laterWhat}>ここに入るもの：{later.what}</p>
            </div>
          ) : (
            content
          )}
        </section>
      </div>
    </Dialog>
  );
}
