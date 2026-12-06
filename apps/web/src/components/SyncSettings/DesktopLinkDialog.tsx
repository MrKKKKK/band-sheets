import { useEffect, useRef, useState } from 'react';
import {
  normalizeCode,
  type DesktopLink,
  type LinkProgress,
} from '../../lib/sync/desktopLink';
import { Button } from '../Button/Button';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { Dialog } from '../Dialog/Dialog';
import styles from './SyncSettings.module.css';

/** How often the waiting view looks for the desktop's answer. */
export const LINK_POLL_MS = 10_000;

export type DesktopLinkDialogProps = {
  links: DesktopLink[];
  /** Songs in this Drive (a linked desktop may write them all). */
  songCount: number;
  /** When the links were last read (the waiting view shows it). */
  checkedAt: Date | null;
  busy?: boolean;
  /** What 「つなぐ」/「つなぐのをやめる」 is doing, while it runs. */
  progress?: LinkProgress | null;
  error?: string | null;
  /** Each resolves true when it worked (else `error` says why). */
  onCreate: (code: string) => Promise<boolean>;
  onConfirm: (link: DesktopLink) => Promise<boolean>;
  onRemove: (link: DesktopLink) => Promise<boolean>;
  /** Reads the link files again. */
  onPoll: () => void;
  onClose: () => void;
};

type View =
  | { kind: 'list' }
  | { kind: 'code' }
  /** One link: waiting for its answer, or answered (confirm). */
  | { kind: 'link'; code: string };

const FOLDER = 'マイドライブ › band-sheets';

const STEP_TEXT: Record<LinkProgress['step'], string> = {
  prepare: '曲の同期を準備しています',
  register: 'デスクトップを本線の書き手に登録しています',
  places: 'デスクトップ用の置き場所を作っています',
  unregister: 'デスクトップを本線の書き手から外しています',
};

function progressText(p: LinkProgress): string {
  return `${STEP_TEXT[p.step]}（${p.done} / ${p.total} 曲）`;
}

/** The running action's step and count (a bar and a status line). */
function ProgressLine({ progress }: { progress: LinkProgress | null }) {
  return (
    <div className={styles.progress} role="status">
      {progress ? (
        <>
          <span>{progressText(progress)}</span>
          <progress
            max={Math.max(progress.total, 1)}
            value={progress.done}
            aria-hidden
          />
          <span className={styles.hint}>
            曲が多いと数分かかります。この画面を閉じずにお待ちください。
          </span>
        </>
      ) : null}
    </div>
  );
}

function time(d: Date | null): string {
  if (!d) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function stateText(l: DesktopLink, songCount: number): string {
  if (l.state === 'linked')
    return `つながっています（${songCount} 曲に書けます）`;
  if (l.state === 'answered') return '確かめ待ち：名前が届きました';
  return 'デスクトップ版で曲の一覧を開くと返事が届きます';
}

/**
 * 「デスクトップ版とつなぐ」 (issue #162, sketch agreed 2026-12-06): the
 * desktop's code → its link file → its answer → the person checks name and
 * code → linked. Opened again it lists the linked desktops. Mount it only
 * while open (it starts on the list, or on the code when there is none).
 */
export function DesktopLinkDialog({
  links,
  songCount,
  checkedAt,
  busy = false,
  progress = null,
  error,
  onCreate,
  onConfirm,
  onRemove,
  onPoll,
  onClose,
}: DesktopLinkDialogProps) {
  const [view, setView] = useState<View>(() =>
    links.length > 0 ? { kind: 'list' } : { kind: 'code' },
  );
  const [input, setInput] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [checked, setChecked] = useState(false);
  const [removing, setRemoving] = useState<DesktopLink | null>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  const current =
    view.kind === 'link' ? links.find((l) => l.code === view.code) : undefined;
  const waiting = current?.state === 'waiting';

  // While waiting for an answer, read the link files every 10 s.
  const poll = useRef(onPoll);
  useEffect(() => {
    poll.current = onPoll;
  });
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => poll.current(), LINK_POLL_MS);
    return () => clearInterval(t);
  }, [waiting]);

  const close = () => {
    if (!busy) onClose();
  };

  const submitCode = async () => {
    const code = normalizeCode(input);
    if (!code) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (await onCreate(code)) {
      setChecked(false);
      setView({ kind: 'link', code });
    }
  };

  const errorBox = error ? (
    <p className={styles.error} role="alert">
      {error}
    </p>
  ) : null;

  const remove = removing ? (
    <ConfirmDialog
      open
      title={
        removing.state === 'linked'
          ? `「${removing.name ?? removing.code}」とつなぐのをやめますか？`
          : 'つなぐ準備を取り消しますか？'
      }
      message={
        removing.state === 'linked'
          ? 'そのデスクトップを本線の書き手から外し、新しい曲の置き場所を作らなくなります。これまでに書いた変更は残ります（Drive のファイルは消しません）。'
          : `コード ${removing.code} の返事を待つのをやめます。`
      }
      confirmLabel={
        removing.state === 'linked' ? 'つなぐのをやめる' : '取り消す'
      }
      danger
      busy={busy}
      onConfirm={async () => {
        if (await onRemove(removing)) {
          setRemoving(null);
          setView({ kind: 'list' });
        }
      }}
      onCancel={() => {
        if (!busy) setRemoving(null);
      }}
    >
      {busy ? <ProgressLine progress={progress} /> : null}
    </ConfirmDialog>
  ) : null;

  if (view.kind === 'code') {
    return (
      <Dialog
        open
        onClose={close}
        title="デスクトップ版とつなぐ"
        description="つなぐと、デスクトップ版でもこの Drive の曲を開いて書けるようになり、デスクトップで作った曲もここに届きます。"
        initialFocusRef={codeRef}
        footer={
          <>
            <Button
              onClick={() =>
                links.length > 0 ? setView({ kind: 'list' }) : close()
              }
              disabled={busy}
            >
              {links.length > 0 ? '戻る' : 'やめる'}
            </Button>
            <Button variant="primary" disabled={busy} onClick={submitCode}>
              つなぐ
            </Button>
          </>
        }
      >
        {errorBox}
        <div className={styles.note}>
          <strong>先にデスクトップ版で</strong>
          <ol>
            <li>
              パソコン版 Google ドライブを入れ、この画面と同じ Google
              アカウントでログインする
            </li>
            <li>
              「同期・端末」で、同期フォルダに{' '}
              <span className={styles.mono}>{FOLDER}</span> を選ぶ
            </li>
            <li>同じ画面の「この端末のコード」を見る</li>
          </ol>
        </div>
        <form
          className={styles.section}
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode();
          }}
        >
          <label htmlFor="desktop-code" className={styles.heading}>
            デスクトップのコード
          </label>
          <input
            id="desktop-code"
            ref={codeRef}
            className={`${styles.input} ${styles.codeInput}`}
            value={input}
            placeholder="D-XXXX-XX"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby="desktop-code-hint"
            onChange={(e) => {
              setInput(e.target.value);
              setInvalid(false);
            }}
          />
          <p
            id="desktop-code-hint"
            className={invalid ? styles.error : styles.hint}
          >
            {invalid
              ? 'コードは D-XXXX-XX の形です（英字と数字 6 文字。0・O・1・I は使われていません）。'
              : '小文字やハイフンなしでも入れられます（例：7k3mq2）。0 と O、1 と I は使われていません。'}
          </p>
        </form>
      </Dialog>
    );
  }

  if (view.kind === 'link' && current && current.state === 'answered') {
    const received = current.songs.filter((s) => s.project).length;
    return (
      <>
        <Dialog
          open
          onClose={close}
          title="このデスクトップとつなぎますか？"
          footer={
            <>
              <Button onClick={() => setView({ kind: 'list' })} disabled={busy}>
                つながない
              </Button>
              <Button
                variant="primary"
                disabled={busy || !checked}
                onClick={async () => {
                  if (await onConfirm(current)) onClose();
                }}
              >
                {busy ? 'つないでいます…' : 'つなぐ'}
              </Button>
            </>
          }
        >
          {errorBox}
          <dl className={styles.grid}>
            <dt className={styles.muted}>端末の名前</dt>
            <dd>
              <strong>{current.name?.trim() || '（名前なし）'}</strong>
            </dd>
            <dt className={styles.muted}>持ち主</dt>
            <dd>{current.owner?.trim() || '（未入力）'}</dd>
            <dt className={styles.muted}>コード</dt>
            <dd>
              <span className={styles.code} data-testid="link-code">
                {current.code}
              </span>
            </dd>
            <dt className={styles.muted}>受け取る曲</dt>
            <dd>
              {received > 0
                ? `デスクトップで作った ${received} 曲`
                : 'デスクトップで作った曲はありません'}
            </dd>
          </dl>
          <p className={styles.info}>
            つなぐと、デスクトップ版はこの Drive の {songCount}{' '}
            曲すべてに書けるようになります（本線の書き手になります）。これからこの
            Web 版で作る曲にも書けます。
          </p>
          <label className={`${styles.check} ${styles.warning}`}>
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            名前とコードが、デスクトップ版の「同期・端末」の表示と同じことを確かめた
          </label>
          {busy ? <ProgressLine progress={progress} /> : null}
        </Dialog>
      </>
    );
  }

  if (view.kind === 'link' && current && current.state === 'waiting') {
    return (
      <>
        <Dialog
          open
          onClose={close}
          title="デスクトップ版の返事を待っています"
          footer={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => setRemoving(current)}
              >
                つなぐのをやめる
              </Button>
              <Button onClick={close} disabled={busy}>
                閉じる
              </Button>
            </>
          }
        >
          {errorBox}
          <div className={`${styles.info} ${styles.codeRow}`}>
            <span className={styles.muted}>コード</span>
            <span className={`${styles.code} ${styles.big}`}>
              {current.code}
            </span>
          </div>
          <p className={styles.muted}>
            デスクトップ版で<strong>曲の一覧</strong>
            を開いてください。デスクトップ版がこの Drive
            に返事を書き、パソコン版 Google
            ドライブがそれを届けると、ここに名前が出ます（ふつう数十秒）。
          </p>
          <p role="status" className={styles.hint}>
            10 秒ごとに確かめています
            {checkedAt ? `（最後に確かめた時刻 ${time(checkedAt)}）` : ''}
          </p>
          <details className={styles.hint}>
            <summary>返事が来ないとき</summary>
            <ul>
              <li>
                デスクトップ版の同期フォルダが{' '}
                <span className={styles.mono}>{FOLDER}</span> になっているか
              </li>
              <li>
                パソコン版 Google ドライブが、この Web
                版と同じアカウントでログインしているか
              </li>
              <li>コードがデスクトップ版の表示と同じか</li>
            </ul>
          </details>
          <p className={styles.hint}>
            この画面を閉じても、つなぐ準備は残ります。返事はあとで「つないだデスクトップ」から確かめられます。
          </p>
        </Dialog>
        {remove}
      </>
    );
  }

  return (
    <>
      <Dialog
        open
        onClose={close}
        title="つないだデスクトップ"
        footer={
          <Button onClick={close} disabled={busy}>
            閉じる
          </Button>
        }
      >
        {errorBox}
        {links.length > 0 ? (
          <ul className={styles.devices} aria-label="デスクトップ">
            {links.map((l) => (
              <li key={l.code} className={styles.device}>
                <span className={styles.section}>
                  <strong>
                    {l.state === 'waiting'
                      ? '返事待ち'
                      : l.name?.trim() || '（名前なし）'}
                    {l.state !== 'waiting' && l.owner?.trim() ? (
                      <span className={styles.muted}>（{l.owner}）</span>
                    ) : null}
                  </strong>
                  <span className={styles.hint}>
                    <span className={styles.mono}>{l.code}</span>
                    {' ・ '}
                    {stateText(l, songCount)}
                  </span>
                </span>
                <span className={styles.count}>
                  {l.state === 'linked' ? (
                    <Button
                      variant="danger"
                      disabled={busy}
                      onClick={() => setRemoving(l)}
                    >
                      つなぐのをやめる…
                    </Button>
                  ) : l.state === 'answered' ? (
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => {
                        setChecked(false);
                        setView({ kind: 'link', code: l.code });
                      }}
                    >
                      確かめてつなぐ
                    </Button>
                  ) : (
                    <Button disabled={busy} onClick={() => setRemoving(l)}>
                      取り消す
                    </Button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>つないでいるデスクトップはありません。</p>
        )}
        <div>
          <Button
            disabled={busy}
            onClick={() => {
              setInput('');
              setView({ kind: 'code' });
            }}
          >
            {links.length > 0
              ? 'ほかのデスクトップとつなぐ…'
              : 'デスクトップ版とつなぐ…'}
          </Button>
        </div>
        <p className={styles.note}>
          「つなぐのをやめる」：そのデスクトップを本線の書き手から外し、新しい曲の置き場所を作らなくなります。これまでに書いた変更は残ります（Drive
          のファイルは消しません）。
        </p>
      </Dialog>
      {remove}
    </>
  );
}
