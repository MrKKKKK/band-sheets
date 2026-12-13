/**
 * Issue #173: 「提案・受信箱」 for the open song (screen draft: canvas
 * 「ICE デスクトップUI案」 → 受信箱（PC）, per song as decided 2026-12-09).
 *
 * - 届いた提案 (mainline devices): each layer's blocks sent and not decided,
 *   the proposal beside the mainline; 「本線に取り込む」 / 「見送る」 the chosen
 *   blocks with an optional one-line message.
 * - 自分の提案: my layer's changes with their state; 「本線に提案」 the chosen
 *   ones (a mainline device with 「自動で採用」 off puts them in directly),
 *   take a mark off, the verdicts with their message, and 「本線に戻す」 for a
 *   declined block. The 「自動で採用」 switch of this device.
 */

import { useEffect, useId, useState } from 'react';
import type { ProposalState } from '../../lib/sync/editorSync';
import {
  MY_STATUS_LABEL,
  blockPlace,
  formatAt,
  myStatus,
} from '../../lib/sync/proposals';
import type { SyncResult } from '../../lib/sync/syncTypes';
import type { ProposalActions } from '../../hooks/useDeviceSync';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { Tabs } from '../Tabs/Tabs';
import { BlockHead, Compare } from './ProposalCards';
import { ProposalGroup } from './ProposalGroup';
import styles from './ProposalsDialog.module.css';

export type ProposalsTab = 'inbox' | 'mine';

export type ProposalsDialogProps = {
  state: ProposalState;
  actions: ProposalActions;
  /** 「自動で採用」 on this device. */
  autoAdopt: boolean;
  onAutoAdopt(on: boolean): void;
  /** Verdicts not shown before this dialog opened (marked 新着). */
  unseen: SyncResult[];
  initialTab?: ProposalsTab;
  /** The 「自分の提案」 tab is shown (its results count as seen). */
  onShowMine?(): void;
  /** Dialog only (not `inline`). */
  onClose?(): void;
  /**
   * The desktop workspace's 受信箱 view (#216): the same contents as a
   * section of the page, without the dialog and its 閉じる.
   */
  inline?: boolean;
};

const FAILED = 'できませんでした。もう一度お試しください。';

export function ProposalsDialog({
  state,
  actions,
  autoAdopt,
  onAutoAdopt,
  unseen,
  initialTab,
  onShowMine,
  onClose,
  inline = false,
}: ProposalsDialogProps) {
  const showInbox = state.isMainline;
  const [tab, setTab] = useState<ProposalsTab>(
    showInbox ? (initialTab ?? 'inbox') : 'mine',
  );
  useEffect(() => {
    if (tab === 'mine') onShowMine?.();
  }, [tab, onShowMine]);
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [live, setLive] = useState('');
  const say = (text: string) =>
    setLive((prev) => (prev === text ? `${text} ` : text));
  /** Unchecked blocks (everything starts checked): `<writer>/<id>`. */
  const [off, setOff] = useState<Set<string>>(() => new Set());

  const isOn = (key: string) => !off.has(key);
  const toggle = (key: string, on: boolean) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (on) next.delete(key);
      else next.add(key);
      return next;
    });

  const run = async (fn: () => Promise<void>, done: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await fn();
      say(done);
    } catch {
      setError(FAILED);
      say(FAILED);
    } finally {
      setBusy(false);
    }
  };

  const inboxCount = state.inbox.reduce((n, e) => n + e.blocks.length, 0);
  const sendable = state.mine.filter((p) => p.state !== 'sent');
  const unseenKeys = new Set(unseen.map((v) => `${v.id}@${v.at}`));
  const direct = state.isMainline && !autoAdopt;

  const inbox = (
    <div className={styles.panel}>
      {state.inbox.length === 0 ? (
        <p className={styles.empty}>届いている提案はありません。</p>
      ) : (
        state.inbox.map((entry) => (
          <ProposalGroup
            key={entry.writer}
            entry={entry}
            busy={busy}
            onDecide={(ids, adopt, message) =>
              void run(
                () => actions.decide(entry.writer, ids, adopt, message),
                adopt
                  ? `${ids.length} か所を本線に取り込みました。`
                  : `${ids.length} か所を見送りました。`,
              )
            }
          />
        ))
      )}
    </div>
  );

  const chosenMine = sendable
    .filter((p) => isOn(`me/${p.id}`))
    .map((p) => p.id);
  const mine = (
    <div className={styles.panel}>
      {state.isMainline && (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={autoAdopt}
            disabled={busy}
            onChange={(e) => onAutoAdopt(e.target.checked)}
          />
          この端末の編集を自動で本線に入れる
        </label>
      )}
      {state.isMainline && autoAdopt && (
        <p className={styles.note}>
          この端末の編集は、保存のたびに本線に入ります。提案として送りたいときは、上のチェックを外してください。
        </p>
      )}
      {state.isMainline && !autoAdopt && (
        <p className={styles.note}>
          この端末の編集は自分のレイヤーに保存されます。本線に入れるところを下で選んでください。
        </p>
      )}

      {state.results.length > 0 && (
        <section className={styles.group} aria-label="送った提案の結果">
          <h3 className={styles.groupTitle}>送った提案の結果</h3>
          <ul className={styles.results}>
            {state.results.map((v) => (
              <li key={`${v.id}@${v.at}`} className={styles.result}>
                {unseenKeys.has(`${v.id}@${v.at}`) && (
                  <span className={styles.newChip}>新着</span>
                )}
                <strong>{blockPlace(v)}</strong>
                <span
                  className={
                    v.decision === 'adopted' ? styles.adopted : styles.declined
                  }
                >
                  {v.decision === 'adopted'
                    ? '本線に取り込まれました'
                    : '見送られました'}
                </span>
                <span className={styles.muted}>
                  {v.by} · {formatAt(v.at)}
                </span>
                {v.message && <q className={styles.quote}>{v.message}</q>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {state.mine.length === 0 ? (
        <p className={styles.empty}>
          本線と違うところはありません。エディタで直すと、ここから本線に提案できます。
        </p>
      ) : (
        <section className={styles.group} aria-label="本線と違うところ">
          <h3 className={styles.groupTitle}>
            本線と違うところ（{state.mine.length} か所）
          </h3>
          {state.mine.map((p) => {
            const status = myStatus(p);
            const key = `me/${p.id}`;
            return (
              <div key={p.id} className={styles.block}>
                <BlockHead
                  block={p}
                  checked={
                    status !== 'sent' && status !== 'declined'
                      ? isOn(key)
                      : undefined
                  }
                  onCheck={
                    status === 'unsent' || status === 'changedSinceSent'
                      ? (on) => toggle(key, on)
                      : undefined
                  }
                  extra={
                    <span className={`${styles.status} ${styles[status]}`}>
                      {MY_STATUS_LABEL[status]}
                    </span>
                  }
                />
                {status === 'declined' && p.verdict?.message && (
                  <p className={styles.verdictMessage}>
                    {p.verdict.by}: <q>{p.verdict.message}</q>
                  </p>
                )}
                <Compare block={p} proposedTitle="自分のバージョン" />
                {(status === 'sent' || status === 'declined') && (
                  <div className={styles.actions}>
                    {status === 'sent' && (
                      <Button
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () => actions.unsend([p.id]),
                            `${blockPlace(p)}を送るのをやめました。`,
                          )
                        }
                      >
                        送るのをやめる
                      </Button>
                    )}
                    {status === 'declined' && (
                      <>
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () => actions.revert([p.id]),
                              `${blockPlace(p)}を本線のバージョンに戻しました。`,
                            )
                          }
                        >
                          本線に戻す
                        </Button>
                        <span className={styles.muted}>
                          エディタで直すと、もう一度送れます。このままでも使えます。
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {sendable.length > 0 && (
            <div className={styles.actions}>
              <Button
                variant="primary"
                disabled={busy || chosenMine.length === 0}
                onClick={() =>
                  void run(
                    () =>
                      direct
                        ? actions.adoptMine(chosenMine)
                        : actions.send(chosenMine),
                    direct
                      ? `${chosenMine.length} か所を本線に入れました。`
                      : `${chosenMine.length} か所を本線に提案しました。`,
                  )
                }
              >
                {direct
                  ? `選んだ ${chosenMine.length} か所を本線に入れる`
                  : `選んだ ${chosenMine.length} か所を本線に提案`}
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );

  const tabs = [
    ...(showInbox
      ? [
          {
            id: 'inbox' as const,
            label: `届いた提案 ${inboxCount}`,
            content: inbox,
          },
        ]
      : []),
    {
      id: 'mine' as const,
      label: `自分の提案 ${state.mine.length}`,
      content: mine,
    },
  ];

  const body = (
    <>
      <Tabs label="提案の種類" tabs={tabs} selected={tab} onSelect={setTab} />
      {error && <p className={styles.error}>{error}</p>}
      <p className={styles.srOnly} role="status">
        {live}
      </p>
    </>
  );
  if (inline) {
    return (
      <section className={styles.inline} aria-labelledby={headingId}>
        <h2 id={headingId} className={styles.inlineTitle}>
          受信箱
        </h2>
        {body}
      </section>
    );
  }
  return (
    <Dialog
      open
      size="lg"
      title="提案・受信箱"
      onClose={busy ? () => undefined : () => onClose?.()}
      footer={
        <Button disabled={busy} onClick={() => onClose?.()}>
          閉じる
        </Button>
      }
    >
      {body}
    </Dialog>
  );
}
