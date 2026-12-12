/**
 * One writer's proposal waiting for a decision: its blocks (ticked to
 * start with) beside the mainline, an optional one-line message and
 * 「本線に取り込む」 / 「見送る」. Shared by the song's 「提案・受信箱」
 * dialog (#173) and the cross-song inbox (#200); the caller runs the
 * decision and reports how it went.
 */

import { useId, useState } from 'react';
import { writerLabel } from '../../lib/sync/proposals';
import type { SyncInboxEntry } from '../../lib/sync/syncTypes';
import { Button } from '../Button/Button';
import { BlockHead, Compare } from './ProposalCards';
import styles from './ProposalsDialog.module.css';

export const MESSAGE_MAX = 100;

export type ProposalGroupProps = {
  entry: SyncInboxEntry;
  /** A decision is running (here or elsewhere): the buttons are off. */
  busy: boolean;
  onDecide(ids: string[], adopt: boolean, message: string): void;
  /** The heading level (the dialog's groups are h3). */
  headingLevel?: 2 | 3;
};

export function ProposalGroup({
  entry,
  busy,
  onDecide,
  headingLevel = 3,
}: ProposalGroupProps) {
  const [off, setOff] = useState<Set<string>>(() => new Set());
  const [message, setMessage] = useState('');
  const messageId = useId();
  const chosen = entry.blocks.filter((b) => !off.has(b.id));
  const ids = chosen.map((b) => b.id);
  const tooLong = [...message.trim()].length > MESSAGE_MAX;
  const toggle = (id: string, on: boolean) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const who = writerLabel(entry.writer);

  return (
    <section className={styles.group} aria-label={`${who}からの提案`}>
      <Heading className={styles.groupTitle}>
        {who}からの提案（{entry.blocks.length} か所）
      </Heading>
      {entry.blocks.map((b) => (
        <div key={b.id} className={styles.block}>
          <BlockHead
            block={b}
            checked={!off.has(b.id)}
            onCheck={(on) => toggle(b.id, on)}
          />
          <Compare block={b} proposedTitle="提案" />
        </div>
      ))}
      <label className={styles.message} htmlFor={messageId}>
        一言（任意、{MESSAGE_MAX} 文字まで）
      </label>
      <input
        id={messageId}
        className={styles.input}
        value={message}
        maxLength={MESSAGE_MAX * 2}
        placeholder="例: サビのリズムと合わないので今回は見送ります"
        onChange={(e) => setMessage(e.target.value)}
      />
      {tooLong && (
        <p className={styles.error}>一言は {MESSAGE_MAX} 文字までです。</p>
      )}
      <div className={styles.actions}>
        <Button
          variant="primary"
          disabled={busy || ids.length === 0 || tooLong}
          onClick={() => onDecide(ids, true, message)}
        >
          選んだ {ids.length} か所を本線に取り込む
        </Button>
        <Button
          disabled={busy || ids.length === 0 || tooLong}
          onClick={() => onDecide(ids, false, message)}
        >
          見送る
        </Button>
      </div>
      <p className={styles.note}>
        取り込むと、ほかの端末に新しいバージョンとして届きます。見送っても本線は変わりません。提案した人には結果と一言が届きます。
      </p>
    </section>
  );
}
