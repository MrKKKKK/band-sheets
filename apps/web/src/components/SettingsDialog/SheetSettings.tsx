import { useId, type ReactNode } from 'react';
import { SegmentedControl } from '../SegmentedControl/SegmentedControl';
import type {
  AutoStart,
  DeviceSettings,
  FontSize,
  PageTurn,
} from '../../lib/deviceSettings';
import styles from './SettingsDialog.module.css';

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

export type SheetSettingsProps = {
  settings: DeviceSettings;
  onChange: <K extends keyof DeviceSettings>(
    key: K,
    value: DeviceSettings[K],
  ) => void;
};

/**
 * 設定 › 譜面の表示 (#102): how the viewer and play mode open on this
 * device. Shared by the web settings and the desktop's (#216).
 */
export function SheetSettings({ settings, onChange }: SheetSettingsProps) {
  const id = useId();
  return (
    <>
      <p className={styles.lead}>
        ビューアーと演奏モードを開いたときの最初の状態です。開いたあとにツールバーで変えた分は、その曲を閉じるまで有効です。
      </p>
      <SettingsRow
        label="めくり方"
        hint="ページごと：画面いっぱいに 1 ページずつ。縦スクロール：長い 1 枚として流す"
        hintId={`${id}-page`}
      >
        <SegmentedControl
          label="めくり方"
          options={PAGE_TURNS}
          value={settings.pageTurn}
          onChange={(v) => onChange('pageTurn', v)}
          aria-describedby={`${id}-page`}
        />
      </SettingsRow>
      <SettingsRow
        label="自動スクロール"
        hint="「再生と一緒に始める」にすると自動スクロールの状態で開き、▶ で流れ始めます。速さは曲ごとに覚えています"
        hintId={`${id}-auto`}
      >
        <SegmentedControl
          label="自動スクロール"
          options={AUTO_STARTS}
          value={settings.autoStart}
          onChange={(v) => onChange('autoStart', v)}
          aria-describedby={`${id}-auto`}
        />
      </SettingsRow>
      <SettingsRow
        label="文字の大きさ"
        hint="演奏モードでは、これより一段大きく表示します"
        hintId={`${id}-font`}
      >
        <SegmentedControl
          label="文字の大きさ"
          options={FONT_SIZE_OPTIONS}
          value={settings.fontSize}
          onChange={(v) => onChange('fontSize', v)}
          aria-describedby={`${id}-font`}
        />
      </SettingsRow>
    </>
  );
}

/** One labelled row of a settings page. */
export function SettingsRow({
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
