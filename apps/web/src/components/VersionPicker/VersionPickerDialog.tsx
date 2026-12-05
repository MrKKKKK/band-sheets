import { useId, useRef, useState } from 'react';
import { conflictPlace } from '../../lib/sync/conflictPlace';
import {
  compareView,
  type CompareLine,
  type CompareView,
} from '../../lib/sync/compareVersions';
import type { SyncConflict } from '../../lib/sync/syncTypes';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import styles from './VersionPickerDialog.module.css';

export type VersionPickerDialogProps = {
  /** The view's 案A/案B blocks when the dialog opened (kept as they were). */
  conflicts: SyncConflict[];
  /** Settles `id` to `text`; the editor shows the result. */
  onChoose(id: string, text: string): Promise<void>;
  /** 「あとで決める」 / Esc / 「閉じる」. */
  onClose(): void;
};

const SHOWN = 'いま表示しているバージョン';

function cardTitle(index: number, count: number): string {
  if (index === 0) return SHOWN;
  return count === 2 ? 'もう一方のバージョン' : `別のバージョン（${index}）`;
}

function Line({ line }: { line: CompareLine }) {
  if (line.kind === 'text')
    return (
      <div
        className={`${styles.textLine} ${line.changed ? styles.changed : ''}`}
      >
        {line.text === '' ? ' ' : line.text}
      </div>
    );
  if (line.segments.length === 0) return <div className={styles.blank} />;
  return (
    <div className={styles.chordLine}>
      {line.segments.map((s, i) => (
        <span key={i} className={styles.segment}>
          <span
            className={`${styles.chord} ${s.chordChanged ? styles.changed : ''}`}
          >
            {s.chord ?? ' '}
          </span>
          <span
            className={`${styles.lyrics} ${s.lyricsChanged ? styles.changed : ''}`}
          >
            {s.lyrics === '' ? ' ' : s.lyrics}
          </span>
        </span>
      ))}
    </div>
  );
}

function Body({ view }: { view: CompareView }) {
  if (view.kind === 'meta')
    return (
      <dl className={styles.meta}>
        {view.rows.map((r, i) => (
          <div key={i} className={styles.metaRow}>
            <dt>{r.label || 'その他'}</dt>
            <dd className={r.changed ? styles.changed : undefined}>
              {r.value}
            </dd>
          </div>
        ))}
      </dl>
    );
  return (
    <div className={view.kind === 'chart' ? styles.chart : styles.text}>
      {view.lines.map((l, i) => (
        <Line key={i} line={l} />
      ))}
    </div>
  );
}

/**
 * Issue #149: 「別の端末で更新されたバージョンを見比べる」. One place at a
 * time, the candidates side by side with what differs marked; choosing
 * one settles that place and moves on to the next place not chosen yet.
 */
export function VersionPickerDialog({
  conflicts,
  onChoose,
  onClose,
}: VersionPickerDialogProps) {
  const [places] = useState(conflicts);
  const [at, setAt] = useState(0);
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [live, setLive] = useState('');
  const counterId = useId();
  /** Focus after a choice (the chosen button goes away). */
  const headRef = useRef<HTMLHeadingElement>(null);

  const c = places[at];
  if (!c) return null;
  const left = places.filter((p) => chosen[p.id] === undefined).length;
  const place = conflictPlace(c);

  const choose = async (index: number) => {
    setBusy(true);
    setError('');
    try {
      await onChoose(c.id, c.candidates[index]);
      const next = { ...chosen, [c.id]: index };
      setChosen(next);
      const after = [...places.keys()]
        .map((k) => (at + 1 + k) % places.length)
        .find((k) => next[places[k].id] === undefined);
      const done = `${place}: ${cardTitle(index, c.candidates.length)}にしました。`;
      if (after === undefined) {
        setLive(`${done}すべての箇所を選びました。`);
      } else {
        setAt(after);
        setLive(`${done}次は${conflictPlace(places[after])}です。`);
      }
    } catch {
      setError('選べませんでした。もう一度お試しください。');
    } finally {
      setBusy(false);
    }
    headRef.current?.focus();
  };

  return (
    <Dialog
      open
      size="lg"
      title="別の端末で更新されたバージョンを見比べる"
      onClose={onClose}
    >
      <div className={styles.placeHead}>
        <h3
          ref={headRef}
          tabIndex={-1}
          className={styles.place}
          aria-describedby={counterId}
        >
          {place}
        </h3>
        <span id={counterId} className={styles.muted}>
          {at + 1} / {places.length} か所
        </span>
        <span className={styles.muted}>
          違うところに<mark className={styles.legend}>色</mark>を付けています
        </span>
      </div>

      <div
        className={styles.cards}
        style={{
          gridTemplateColumns: `repeat(${c.candidates.length}, minmax(0, 1fr))`,
        }}
      >
        {c.candidates.map((_, i) => {
          const title = cardTitle(i, c.candidates.length);
          const isChosen = chosen[c.id] === i;
          return (
            <section
              key={`${c.id}-${i}`}
              className={`${styles.card} ${isChosen ? styles.chosenCard : ''}`}
              aria-label={title}
            >
              <h4 className={styles.cardTitle}>{title}</h4>
              <Body view={compareView(c, i)} />
              <div className={styles.grow} />
              {isChosen ? (
                <p className={styles.chosen}>
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M5 12l5 5 9-10" />
                  </svg>
                  このバージョンにしました
                </p>
              ) : (
                <Button
                  variant={i === 0 ? 'secondary' : 'primary'}
                  disabled={busy || chosen[c.id] !== undefined}
                  aria-label={`${title}にする`}
                  onClick={() => void choose(i)}
                >
                  このバージョンにする
                </Button>
              )}
            </section>
          );
        })}
      </div>

      <p className={styles.note}>
        選ばなかったバージョンは消えます。両方を合わせたいときは、片方を選んでからエディタで直してください。
      </p>
      {error && <p className={styles.error}>{error}</p>}

      <details className={styles.raw}>
        <summary>ChordPro テキストで比べる</summary>
        <div
          className={styles.rawCards}
          style={{
            gridTemplateColumns: `repeat(${c.candidates.length}, minmax(0, 1fr))`,
          }}
        >
          {c.candidates.map((text, i) => (
            <div key={i}>
              <p className={styles.rawLabel}>
                {cardTitle(i, c.candidates.length)}
              </p>
              <pre className={styles.rawText}>{text}</pre>
            </div>
          ))}
        </div>
      </details>

      <div className={styles.footer}>
        <Button disabled={at === 0} onClick={() => setAt(at - 1)}>
          ‹ 前の箇所
        </Button>
        <Button
          disabled={at === places.length - 1}
          onClick={() => setAt(at + 1)}
        >
          次の箇所 ›
        </Button>
        <span className={styles.grow} />
        <span className={styles.muted}>
          {left === 0 ? 'すべて選びました' : `まだ選んでいない箇所: ${left}`}
        </span>
        <Button
          variant={left === 0 ? 'primary' : 'secondary'}
          onClick={onClose}
        >
          {left === 0 ? '閉じる' : 'あとで決める'}
        </Button>
      </div>
      <p className={styles.srOnly} role="status">
        {live}
      </p>
    </Dialog>
  );
}
