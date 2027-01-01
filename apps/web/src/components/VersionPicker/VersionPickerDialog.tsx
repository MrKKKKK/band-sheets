import { useId, useRef, useState } from 'react';
import { conflictPlace } from '../../lib/sync/conflictPlace';
import {
  compareView,
  type CompareLine,
  type CompareView,
} from '../../lib/sync/compareVersions';
import type { ChooseResult } from '../../lib/sync/deviceSync';
import type { SyncConflict } from '../../lib/sync/syncTypes';
import type { VersionPlayer } from '../../lib/engine/audition';
import type { EngineCommands } from '../../lib/engine/engine';
import { audioVersions } from '../../lib/sync/clipVersions';
import {
  keptWith,
  midiVersions,
  versionLetter,
} from '../../lib/sync/midiVersions';
import { useT } from '../../hooks/useT';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { ClipVersions } from './ClipVersions';
import { MidiVersions } from './MidiVersions';
import styles from './VersionPickerDialog.module.css';

export type VersionPickerDialogProps = {
  /** The view's 案A/案B blocks when the dialog opened (kept as they were). */
  conflicts: SyncConflict[];
  /**
   * Settles `id` to `text`; the editor shows the result. `stale`: the
   * place had changed since the dialog opened, nothing was chosen. `keep`
   * (「両方残す」, D11): other versions of a MIDI clip that stay as muted
   * clips.
   */
  onChoose(
    id: string,
    text: string,
    keep?: readonly string[],
  ): Promise<ChooseResult>;
  /** The open song, for a MIDI clip's track and bars. */
  songText?: string;
  /** Reads a clip's notes or its waveform (the desktop app). */
  engine?:
    | (Pick<EngineCommands, 'midiNotes'> &
        Partial<Pick<EngineCommands, 'peaks'>>)
    | null;
  /** Plays a version of a clip (the desktop app). */
  player?: VersionPlayer | null;
  /** 「あとで決める」 / Esc / 「閉じる」 (not while a choice is running). */
  onClose(): void;
};

const SHOWN = 'いま表示しているバージョン';
/** `chosen[id]` of a place that had changed meanwhile (nothing chosen). */
const STALE = -1;
const FAILED = '選べませんでした。もう一度お試しください。';
const STALE_TEXT =
  'この箇所は、開いている間にほかの変更で変わりました。エディタに出ている内容が今のものです。';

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

/** One version as the comparison cards show it (also the proposals dialog, #173). */
export function CompareBody({ view }: { view: CompareView }) {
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
  songText = '',
  engine = null,
  player = null,
}: VersionPickerDialogProps) {
  const t = useT();
  const [places] = useState(conflicts);
  const [at, setAt] = useState(0);
  const [chosen, setChosen] = useState<Record<string, number>>({});
  /** The versions kept beside the chosen one, by place. */
  const [both, setBoth] = useState<Record<string, readonly string[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [live, setLive] = useState('');
  /** Says `text` in the live region, again even when it repeats. */
  const say = (text: string) =>
    setLive((prev) => (prev === text ? `${text}\u00a0` : text));
  const counterId = useId();
  /** Focus after a choice (the chosen button goes away). */
  const headRef = useRef<HTMLHeadingElement>(null);

  const c = places[at];
  if (!c) return null;
  const left = places.filter((p) => chosen[p.id] === undefined).length;
  const place = conflictPlace(c);
  const midi = midiVersions(c);
  const audio = audioVersions(c);
  /** What a version of `p` is called. */
  const nameOf = (p: SyncConflict, index: number) =>
    midiVersions(p) || audioVersions(p)
      ? t('versions.midi.name', { letter: versionLetter(index) })
      : cardTitle(index, p.candidates.length);

  const go = (to: number) => {
    setError('');
    setAt(to);
  };
  const choose = async (index: number, keep: readonly string[] = []) => {
    if (busy || chosen[c.id] !== undefined) return;
    setBusy(true);
    setError('');
    let result: ChooseResult;
    try {
      result = await (keep.length > 0
        ? onChoose(c.id, c.candidates[index], keep)
        : onChoose(c.id, c.candidates[index]));
    } catch {
      setBusy(false);
      setError(FAILED);
      say(FAILED); // focus stays on the button, to try again
      return;
    }
    setBusy(false);
    const next = { ...chosen, [c.id]: result === 'stale' ? STALE : index };
    setChosen(next);
    if (result === 'stale') {
      say(`${place}: ${STALE_TEXT}`);
      headRef.current?.focus();
      return;
    }
    if (keep.length > 0) setBoth((was) => ({ ...was, [c.id]: keep }));
    const after = [...places.keys()]
      .map((k) => (at + 1 + k) % places.length)
      .find((k) => next[places[k].id] === undefined);
    const done =
      keep.length > 0
        ? `${place}: ${t('versions.midi.keptLive', { name: nameOf(c, index) })}`
        : `${place}: ${nameOf(c, index)}にしました。`;
    if (after === undefined) {
      say(`${done}すべての箇所を選びました。`);
    } else {
      setAt(after);
      say(`${done}次は${conflictPlace(places[after])}です。`);
    }
    headRef.current?.focus();
  };

  return (
    <Dialog
      open
      size="lg"
      title="別の端末で更新されたバージョンを見比べる"
      onClose={busy ? () => undefined : onClose}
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
        {!midi && !audio && (
          <span className={styles.muted}>
            違うところに<mark className={styles.legend}>色</mark>を付けています
          </span>
        )}
      </div>

      {midi ? (
        <MidiVersions
          key={c.id}
          clips={midi}
          songText={songText}
          engine={engine}
          player={player}
          onSay={say}
          chosen={chosen[c.id] ?? null}
          kept={c.candidates.map((x) => both[c.id]?.includes(x) ?? false)}
          busy={busy}
          onChoose={(i, keepOthers) =>
            void choose(i, keepOthers ? keptWith(c, i) : [])
          }
        />
      ) : audio ? (
        <ClipVersions
          key={c.id}
          clips={audio}
          songText={songText}
          engine={engine}
          player={player}
          onSay={say}
          chosen={chosen[c.id] ?? null}
          busy={busy}
          onChoose={(i) => void choose(i)}
        />
      ) : (
        <>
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
                  <CompareBody view={compareView(c, i)} />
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
                      // Not `disabled` while busy: focus stays to try again.
                      aria-disabled={busy || undefined}
                      disabled={chosen[c.id] !== undefined}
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
        </>
      )}
      {chosen[c.id] === STALE && <p className={styles.error}>{STALE_TEXT}</p>}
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
              <p className={styles.rawLabel}>{nameOf(c, i)}</p>
              <pre className={styles.rawText}>{text}</pre>
            </div>
          ))}
        </div>
      </details>

      <div className={styles.footer}>
        <Button disabled={busy || at === 0} onClick={() => go(at - 1)}>
          ‹ 前の箇所
        </Button>
        <Button
          disabled={busy || at === places.length - 1}
          onClick={() => go(at + 1)}
        >
          次の箇所 ›
        </Button>
        <span className={styles.grow} />
        <span className={styles.muted}>
          {left === 0 ? 'すべて選びました' : `まだ選んでいない箇所: ${left}`}
        </span>
        <Button
          variant={left === 0 ? 'primary' : 'secondary'}
          disabled={busy}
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
