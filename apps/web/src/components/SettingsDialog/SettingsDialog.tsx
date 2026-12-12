import { useId, useState, type ReactNode } from 'react';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import {
  type AutoStart,
  type DeviceSettings,
  type FontSize,
  type PageTurn,
  type StartScreen,
} from '../../lib/deviceSettings';
import {
  loadDeviceSettings,
  saveDeviceSettings,
  type KeyValueStorage,
} from '../../lib/storage';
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

const PAGE_TURNS: { value: PageTurn; label: string }[] = [
  { value: 'page', label: 'ページごとに譜めくり' },
  { value: 'scroll', label: '縦にスクロール' },
];

const AUTO_STARTS: { value: AutoStart; label: string }[] = [
  { value: 'stopped', label: '最初は止めておく' },
  { value: 'auto', label: '再生と一緒に始める' },
];

const FONT_SIZE_OPTIONS: { value: FontSize; label: string }[] = [
  { value: 'small', label: '小' },
  { value: 'normal', label: '標準' },
  { value: 'large', label: '大' },
  { value: 'xlarge', label: '特大' },
];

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
            <>
              <p className={styles.lead}>
                ビューアーと演奏モードを開いたときの最初の状態です。開いたあとにツールバーで変えた分は、その曲を閉じるまで有効です。
              </p>
              <Row
                label="めくり方"
                hint="ページごと：画面いっぱいに 1 ページずつ。縦スクロール：長い 1 枚として流す"
                hintId={`${id}-page`}
              >
                <SegmentedControl
                  label="めくり方"
                  options={PAGE_TURNS}
                  value={settings.pageTurn}
                  onChange={(v) => change('pageTurn', v)}
                  aria-describedby={`${id}-page`}
                />
              </Row>
              <Row
                label="自動スクロール"
                hint="「再生と一緒に始める」にすると自動スクロールの状態で開き、▶ で流れ始めます。速さは曲ごとに覚えています"
                hintId={`${id}-auto`}
              >
                <SegmentedControl
                  label="自動スクロール"
                  options={AUTO_STARTS}
                  value={settings.autoStart}
                  onChange={(v) => change('autoStart', v)}
                  aria-describedby={`${id}-auto`}
                />
              </Row>
              <Row
                label="文字の大きさ"
                hint="演奏モードでは、これより一段大きく表示します"
                hintId={`${id}-font`}
              >
                <SegmentedControl
                  label="文字の大きさ"
                  options={FONT_SIZE_OPTIONS}
                  value={settings.fontSize}
                  onChange={(v) => change('fontSize', v)}
                  aria-describedby={`${id}-font`}
                />
              </Row>
            </>
          ) : section === 'account' ? (
            <>
              <Row label="アカウント">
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
              </Row>
              <Row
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
              </Row>
            </>
          ) : desktopLink ? (
            <>
              <p className={styles.lead}>
                デスクトップ版（Windows）と、同じ Google
                ドライブの曲を一緒に使えるようにします。
              </p>
              <Row label="つながっているデスクトップ">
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
              </Row>
            </>
          ) : null}
        </section>
      </div>
    </Dialog>
  );
}

function Row({
  label,
  hint,
  hintId,
  children,
}: {
  label: string;
  hint?: string;
  hintId?: string;
  children: ReactNode;
}) {
  return (
    <div className={styles.row}>
      <p className={styles.label}>{label}</p>
      <div className={styles.control}>
        {children}
        {hint ? (
          <p id={hintId} className={styles.hint}>
            {hint}
          </p>
        ) : null}
      </div>
    </div>
  );
}
