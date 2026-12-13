import { useId, useState } from 'react';
import type {
  DesktopDevice,
  DesktopDevices,
  DesktopSettings,
} from '../../lib/sync/desktopSync';
import {
  announcedDevices,
  cloudLabel,
  cloudOf,
  deviceLabel,
} from '../../lib/sync/desktopFolder';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import styles from './SyncSettings.module.css';

export type SyncSettingsPageProps = {
  settings: DesktopSettings;
  /** null while loading (or without a folder). */
  devices: DesktopDevices | null;
  /** Songs in the folder, and how many of them each device writes the mainline of. */
  folder: {
    songs: number;
    mainlineOf: (device: string) => number;
    /** No song lists this device as a mainline writer yet. */
    waiting: boolean;
  } | null;
  /** A command is running: the actions are disabled. */
  busy?: boolean;
  /** The last failure, in Japanese. */
  error?: string | null;
  /** What just happened (the dialog's one live region). */
  message?: string | null;
  onPickFolder: () => void;
  /** After the user confirmed. */
  onStopSync: () => void;
  onSaveProfile: (name: string, owner: string) => void;
  onIncludeOwnChange: (on: boolean) => void;
  onRegister: (device: DesktopDevice) => void;
  /** After the user confirmed. */
  onUnregister: (device: DesktopDevice) => void;
  /**
   * Why the folder cannot be changed now (a song is open in the
   * workspace: its sync runs on this folder). Unset = it can.
   */
  folderLocked?: string;
};

/**
 * 設定 › 同期・端末 (the desktop app only; issue #156 C2), a page of the
 * desktop settings (#216). Its confirms open over the settings dialog.
 */
export function SyncSettingsPage({
  settings,
  devices,
  folder,
  busy = false,
  error,
  message,
  onPickFolder,
  onStopSync,
  onSaveProfile,
  onIncludeOwnChange,
  onRegister,
  onUnregister,
  folderLocked,
}: SyncSettingsPageProps) {
  const [name, setName] = useState(settings.name);
  const [owner, setOwner] = useState(settings.owner);
  const [confirm, setConfirm] = useState<
    { kind: 'stop' } | { kind: 'unregister'; device: DesktopDevice } | null
  >(null);
  const nameId = useId();
  const ownerId = useId();
  const root = settings.root;
  const cloud = root ? cloudOf(root) : null;
  const profileChanged =
    name.trim() !== settings.name || owner.trim() !== settings.owner;
  const me = devices?.me;

  const confirming =
    confirm?.kind === 'stop'
      ? {
          title: '同期をやめますか？',
          text: '同期フォルダの曲は一覧に出なくなります。フォルダの中身は消えません。同じフォルダをもう一度選ぶと元に戻ります。',
          action: '同期をやめる',
          run: onStopSync,
        }
      : confirm?.kind === 'unregister'
        ? {
            title: `「${deviceLabel(confirm.device)}」を本線から外しますか？`,
            text: 'この端末が本線を書ける曲すべてで、その端末を本線の書き手から外します。その端末がこれまでに書いた内容は残ります。外したあとの編集は「提案」として届きます。',
            action: '本線から外す',
            run: () => onUnregister(confirm.device),
          }
        : null;

  return (
    <>
      <p className={styles.live} role="status" data-testid="sync-settings-live">
        {message ?? ''}
      </p>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <section className={styles.section} aria-labelledby={`${nameId}-folder`}>
        <h4 id={`${nameId}-folder`} className={styles.heading}>
          同期フォルダ
        </h4>
        <p className={styles.muted}>
          パソコン版の Google ドライブ・Dropbox・OneDrive
          が同期しているフォルダを選びます。同じフォルダを同期しているほかのパソコンと、曲を共有できます。
        </p>
        <div className={styles.folderRow}>
          <span className={styles.path} data-testid="sync-folder-path">
            {root ?? '選ばれていません'}
          </span>
          <Button
            variant="primary"
            onClick={onPickFolder}
            disabled={busy || !!folderLocked}
          >
            {root ? 'フォルダを変える…' : 'フォルダを選ぶ…'}
          </Button>
          {root ? (
            <Button
              onClick={() => setConfirm({ kind: 'stop' })}
              disabled={busy || !!folderLocked}
            >
              同期をやめる
            </Button>
          ) : null}
        </div>
        {folderLocked ? (
          <p className={styles.muted} data-testid="sync-folder-locked">
            {folderLocked}
          </p>
        ) : null}
        {root ? (
          <>
            <ul className={styles.chips} aria-label="フォルダの情報">
              {cloud ? (
                <li className={`${styles.chip} ${styles.cloud}`}>
                  {cloudLabel(cloud)}
                </li>
              ) : null}
              {folder ? (
                <li className={styles.chip}>曲 {folder.songs}</li>
              ) : null}
              {devices ? (
                <li className={styles.chip}>
                  このフォルダに書いている端末 {announcedDevices(devices)}
                </li>
              ) : null}
            </ul>
            <p className={styles.note}>
              ICE
              が確かめられるのは「このフォルダに保存した」ところまでです。クラウドへのアップロードは、Google
              ドライブなどのアプリが行います。ほかのパソコンに届いたかは、そのアプリで確かめてください。
            </p>
          </>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby={`${nameId}-me`}>
        <h4 id={`${nameId}-me`} className={styles.heading}>
          この端末
        </h4>
        {root && folder?.waiting ? (
          <p className={styles.info} data-testid="sync-waiting">
            この端末はまだ本線に登録されていません。曲は開けますが、編集は「提案」として届きます。自分の別の端末の「同期・端末」で、下の端末コードを照らし合わせて登録してもらうと、本線を直接書けるようになります。
          </p>
        ) : null}
        <form
          className={styles.grid}
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && profileChanged)
              onSaveProfile(name.trim(), owner.trim());
          }}
        >
          <label htmlFor={nameId} className={styles.muted}>
            端末の名前
          </label>
          <input
            id={nameId}
            className={styles.input}
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
          />
          <span className={styles.muted}>端末コード</span>
          <span className={styles.codeRow}>
            <span className={styles.code} data-testid="sync-my-code">
              {me?.code ?? '…'}
            </span>
            <span className={styles.hint}>
              別の端末から登録するときに照らし合わせます
            </span>
          </span>
          <label htmlFor={ownerId} className={styles.muted}>
            持ち主の名前
          </label>
          <span className={styles.ownerRow}>
            <input
              id={ownerId}
              className={styles.input}
              value={owner}
              maxLength={100}
              onChange={(e) => setOwner(e.target.value)}
            />
            <span className={styles.hint}>
              ほかの端末の「同期・端末」に表示される名前
            </span>
          </span>
          <span />
          <span>
            <Button
              type="submit"
              disabled={busy || !name.trim() || !profileChanged}
            >
              名前を保存
            </Button>
          </span>
        </form>
      </section>

      {root ? (
        <section className={styles.section} aria-labelledby={`${nameId}-own`}>
          <h4 id={`${nameId}-own`} className={styles.heading}>
            自分の端末（本線の書き手）
          </h4>
          <ul className={styles.devices}>
            <li className={styles.device}>
              <strong>{settings.name}</strong>
              <span className={styles.mono}>{me?.code}</span>
              <span className={styles.badge}>この端末</span>
              {folder ? (
                <span className={styles.count}>
                  本線 {folder.mainlineOf(settings.device)}曲
                </span>
              ) : null}
            </li>
            {(devices?.own ?? []).map((d) => (
              <li key={d.device} className={styles.device}>
                <strong>{deviceLabel(d)}</strong>
                <span className={styles.mono}>{d.code}</span>
                {folder ? (
                  <span className={styles.count}>
                    本線 {folder.mainlineOf(d.device)}曲
                  </span>
                ) : null}
                <Button
                  onClick={() => setConfirm({ kind: 'unregister', device: d })}
                  disabled={busy}
                >
                  本線から外す
                </Button>
              </li>
            ))}
            {/* A device not registered yet cannot register others. */}
            {(folder?.waiting ? [] : (devices?.unregistered ?? [])).map((d) => (
              <li
                key={d.device}
                className={`${styles.device} ${styles.unregistered}`}
                data-testid={`sync-unregistered-${d.device}`}
              >
                <strong>未登録の端末</strong>
                <span className={styles.mono}>{d.code}</span>
                <span>
                  「{deviceLabel(d)}」{d.owner ? `（持ち主: ${d.owner}）` : ''}
                </span>
                <Button
                  variant="primary"
                  onClick={() => onRegister(d)}
                  disabled={busy}
                  className={styles.end}
                >
                  確かめて登録する
                </Button>
              </li>
            ))}
          </ul>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={settings.includeOwnInNew}
              disabled={busy}
              onChange={(e) => onIncludeOwnChange(e.target.checked)}
            />
            新しく作る曲にも、自分の端末をすべて本線の書き手として入れる
          </label>
        </section>
      ) : null}
      {confirming ? (
        <Dialog
          open
          onClose={() => setConfirm(null)}
          title={confirming.title}
          description={confirming.text}
          size="sm"
          footer={
            <>
              <Button onClick={() => setConfirm(null)}>キャンセル</Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  confirming.run();
                  setConfirm(null);
                }}
              >
                {confirming.action}
              </Button>
            </>
          }
        />
      ) : null}
    </>
  );
}
