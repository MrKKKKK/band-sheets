import { useId, useState } from 'react';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import type { DeviceSettings, StartScreen } from '../../lib/deviceSettings';
import {
  loadDeviceSettings,
  saveDeviceSettings,
  type KeyValueStorage,
} from '../../lib/storage';
import { SettingsRow, SheetSettings } from './SheetSettings';
import styles from './SettingsDialog.module.css';

export type SettingsAccount = {
  /** false: no Drive client id (local only). */
  configured: boolean;
  signedIn: boolean;
  signingIn: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
};

export type SettingsDesktopLink = {
  /** The linked state, as the account menu says it. */
  summary: string;
  /** 「デスクトップ版とつなぐ…」 / 「つないだデスクトップ…」 */
  label: string;
  onOpen: () => void;
};

export type SettingsSection = 'sheet' | 'account' | 'desktop';

export type SettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  /** The settings are read from and saved to this device's storage at once. */
  storage: KeyValueStorage | null;
  account: SettingsAccount;
  /** 「デスクトップ版とつなぐ」 (#162): only where linking is available (PC). */
  desktopLink?: SettingsDesktopLink;
  /** The section shown first (stories). */
  initialSection?: SettingsSection;
};

const START_SCREENS: { value: StartScreen; label: string }[] = [
  { value: 'first', label: '最初の画面（ログインを選ぶ）' },
  { value: 'list', label: 'すぐ曲一覧' },
];

const SECTION_LABELS: Record<SettingsSection, string> = {
  sheet: '譜面の表示',
  account: 'アカウントと起動',
  desktop: 'デスクトップ版とつなぐ',
};

/**
 * The web app's settings (#102, sketch: canvas WebSettings): per-device
 * choices, saved as soon as they are picked. Opened from the song list.
 */
export function SettingsDialog({
  open,
  onClose,
  storage,
  account,
  desktopLink,
  initialSection = 'sheet',
}: SettingsDialogProps) {
  const [settings, setSettings] = useState<DeviceSettings>(() =>
    loadDeviceSettings(storage),
  );
  const sections: SettingsSection[] = desktopLink
    ? ['sheet', 'account', 'desktop']
    : ['sheet', 'account'];
  const [section, setSection] = useState<SettingsSection>(
    sections.includes(initialSection) ? initialSection : 'sheet',
  );
  const id = useId();

  const change = <K extends keyof DeviceSettings>(
    key: K,
    value: DeviceSettings[K],
  ) => {
    const next = { ...settings, [key]: value };
    setSettings(next);
    saveDeviceSettings(storage, next);
  };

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
      <div className={styles.layout}>
        <nav className={styles.nav} aria-label="設定の項目">
          <ul className={styles.navList}>
            {sections.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  className={styles.navItem}
                  aria-current={s === section ? 'true' : undefined}
                  onClick={() => setSection(s)}
                >
                  {SECTION_LABELS[s]}
                </button>
              </li>
            ))}
          </ul>
          <p className={styles.navNote}>
            設定はこの端末に保存します（端末ごとに違ってよい）。
          </p>
        </nav>
        <section
          className={styles.body}
          aria-labelledby={`${id}-heading`}
          data-testid={`settings-${section}`}
        >
          <h3 id={`${id}-heading`} className={styles.heading}>
            {SECTION_LABELS[section]}
          </h3>
          {section === 'sheet' ? (
            <SheetSettings settings={settings} onChange={change} />
          ) : section === 'account' ? (
            <>
              <SettingsRow label="アカウント">
                {!account.configured ? (
                  <p className={styles.value}>
                    Drive 未設定（この端末だけで使います）
                  </p>
                ) : account.signedIn ? (
                  <div className={styles.inline}>
                    <p className={styles.value}>
                      Google アカウントでログイン中
                    </p>
                    <Button variant="secondary" onClick={account.onSignOut}>
                      ログアウト
                    </Button>
                  </div>
                ) : (
                  <div className={styles.inline}>
                    <p className={styles.value}>ログインしていません</p>
                    <Button
                      variant="secondary"
                      onClick={account.onSignIn}
                      disabled={account.signingIn}
                    >
                      {account.signingIn ? 'ログイン中…' : 'ログイン'}
                    </Button>
                  </div>
                )}
              </SettingsRow>
              <SettingsRow
                label="開いたときの画面"
                hint="「すぐ曲一覧」にすると、ログインしていないときも最初の画面を出さず、この端末の曲だけで始めます"
                hintId={`${id}-start`}
              >
                <SegmentedControl
                  label="開いたときの画面"
                  options={START_SCREENS}
                  value={settings.startScreen}
                  onChange={(v) => change('startScreen', v)}
                  aria-describedby={`${id}-start`}
                />
              </SettingsRow>
            </>
          ) : desktopLink ? (
            <>
              <p className={styles.lead}>
                デスクトップ版（Windows）と、同じ Google
                ドライブの曲を一緒に使えるようにします。
              </p>
              <SettingsRow label="つながっているデスクトップ">
                <div className={styles.inline}>
                  <p
                    className={styles.value}
                    data-testid="settings-link-summary"
                  >
                    {desktopLink.summary}
                  </p>
                  <Button onClick={desktopLink.onOpen}>
                    {desktopLink.label}
                  </Button>
                </div>
              </SettingsRow>
            </>
          ) : null}
        </section>
      </div>
    </Dialog>
  );
}
