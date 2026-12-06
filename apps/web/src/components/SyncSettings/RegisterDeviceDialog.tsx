import { useState } from 'react';
import type { DesktopDevice } from '../../lib/sync/desktopSync';
import { deviceLabel } from '../../lib/sync/desktopFolder';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import styles from './SyncSettings.module.css';

export type RegisterDeviceDialogProps = {
  open: boolean;
  device: DesktopDevice;
  /** The owner's name on this device (「自分（MrK）の別の端末として」). */
  owner: string;
  /** Songs this device writes the mainline of: they all get the device. */
  songs: number;
  /** 「これから作る曲にも入れる」 (the setting, for all own devices). */
  includeOwnInNew: boolean;
  busy?: boolean;
  error?: string | null;
  onIncludeOwnChange: (on: boolean) => void;
  onRegister: () => void;
  onCancel: () => void;
};

/**
 * Registering one's other device after comparing its code (issue #156 C2,
 * decided 2026-12-06). The folder does not tell who wrote a card, so the
 * button stays off until the person ticks that the codes match.
 */
export function RegisterDeviceDialog({
  open,
  device,
  owner,
  songs,
  includeOwnInNew,
  busy = false,
  error,
  onIncludeOwnChange,
  onRegister,
  onCancel,
}: RegisterDeviceDialogProps) {
  const [checked, setChecked] = useState(false);
  const me = owner.trim() ? `自分（${owner.trim()}）` : '自分';
  // While registering, the dialog stays (Esc and 「登録しない」 do nothing).
  const cancel = () => {
    if (!busy) onCancel();
  };
  return (
    <Dialog
      open={open}
      onClose={cancel}
      title="未登録の端末を登録する"
      description="同期フォルダからは、ファイルを書いたのが誰かは分かりません。新しい端末の画面に出ている端末コードと照らし合わせてから登録します。"
      size="md"
      footer={
        <>
          <Button onClick={cancel} disabled={busy}>
            登録しない
          </Button>
          <Button
            variant="primary"
            disabled={busy || !checked}
            onClick={onRegister}
          >
            {songs > 0 ? `${songs}曲に登録する` : '登録する'}
          </Button>
        </>
      }
    >
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <dl className={styles.grid}>
        <dt className={styles.muted}>端末の名前</dt>
        <dd>{deviceLabel(device)}（その端末が名乗った名前）</dd>
        <dt className={styles.muted}>持ち主の名前</dt>
        <dd>{device.owner?.trim() ? device.owner : '（未入力）'}</dd>
      </dl>
      <div className={styles.compare}>
        <strong>コードを照らし合わせる</strong>
        <div className={styles.codeRow}>
          <span
            className={`${styles.code} ${styles.big}`}
            data-testid="register-code"
          >
            {device.code}
          </span>
          <span className={styles.muted}>
            新しい端末の画面に出ているコードと同じですか？
          </span>
        </div>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
          />
          同じコードであることを確かめた
        </label>
      </div>
      <dl className={styles.grid}>
        <dt className={styles.muted}>登録のしかた</dt>
        <dd>{me}の別の端末として</dd>
        <dt className={styles.muted}>登録する曲</dt>
        <dd>
          {songs > 0
            ? `この端末が本線を書ける曲すべて（${songs}曲）`
            : 'この端末が本線を書ける曲はまだありません（これから作る曲に入ります）'}
        </dd>
      </dl>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={includeOwnInNew}
          disabled={busy}
          onChange={(e) => onIncludeOwnChange(e.target.checked)}
        />
        これから作る曲にも入れる（自分の端末すべて）
      </label>
      <p className={styles.warning}>
        同期フォルダに書ける人なら、誰でも端末を名乗れます（署名はありません）。コードが一致しないとき、心当たりのない端末のときは登録しないでください。登録はあとから「本線から外す」で取り消せます。
      </p>
    </Dialog>
  );
}
