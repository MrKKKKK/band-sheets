/**
 * 「セットリストを作る・直す」 (PC; canvas 「セットリストの画面案（Web 版）」
 * boards 2 and 7, docs/proposals-and-parents-design.md §5 「Web 版の画面」).
 * Holds the `.bandset` text like `App` holds a song's: every action is one
 * line edit (`lib/setlist.ts`) and one `onTextChange`; `incoming` replaces
 * the text without a remount (device sync).
 *
 * Transpose / tempo / the lead into the next song / memo are settings of
 * this setlist only: the songs are never rewritten. One live region.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { bandsetMeta, parseBandset, type SetNext } from '../../lib/bandset';
import {
  SET_KINDS,
  addSetSong,
  entryKey,
  entryTempo,
  moveSetSong,
  removeSetSong,
  setBandsetMeta,
  updateSetSong,
  type SetKind,
} from '../../lib/setlist';
import { useAutosave } from '../../hooks/useAutosave';
import type { KeyValueStorage } from '../../lib/storage';
import type { SongEntry } from '../../lib/syncTypes';
import { displayKey, formatTranspose, transposeKey } from '../../lib/transpose';
import { Button } from '../Button/Button';
import { AddSongPanel } from './AddSongPanel';
import styles from './SetlistEditor.module.css';

export type SetlistEditorProps = {
  initialText: string;
  /** A new object replaces the text (not reported through onTextChange). */
  incoming?: { text: string };
  onTextChange?: (text: string) => void;
  /** The songs that can be added (no sketches, no setlists). */
  songs: readonly SongEntry[];
  headerStart?: ReactNode;
  headerEnd?: ReactNode;
  now?: Date;
  /**
   * The draft is autosaved here like the song editor's (#188): without it
   * the draft made with the setlist stayed as first written, and the list
   * took it for unsaved work.
   */
  storage?: KeyValueStorage | null;
  songId?: string;
  baseVersion?: string | null;
};

const TRANSPOSE_LIMIT = 6;

type NextChoice = 'stop' | 'attacca' | 'gap' | 'count';

const NEXT_OPTIONS: { value: NextChoice; label: string }[] = [
  { value: 'stop', label: '止まって待つ' },
  { value: 'attacca', label: 'すぐ続ける' },
  { value: 'gap', label: '秒数をあける' },
  { value: 'count', label: '拍を数えてから' },
];

function choiceOf(next: SetNext | undefined): NextChoice {
  return next?.kind ?? 'stop';
}

function nextOf(
  choice: NextChoice,
  prev: SetNext | undefined,
): SetNext | undefined {
  switch (choice) {
    case 'stop':
      return undefined;
    case 'attacca':
      return { kind: 'attacca' };
    case 'gap':
      return { kind: 'gap', seconds: prev?.kind === 'gap' ? prev.seconds : 5 };
    case 'count':
      return { kind: 'count', beats: prev?.kind === 'count' ? prev.beats : 4 };
  }
}

function TempoField({
  value,
  songTempo,
  label,
  onCommit,
}: {
  value: number | undefined;
  songTempo: number | undefined;
  label: string;
  onCommit: (tempo: number | undefined) => void;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setDraft(value === undefined ? '' : String(value));
  }
  const trimmed = draft.trim();
  const valid =
    trimmed === '' || (/^\d{1,3}$/.test(trimmed) && Number(trimmed) > 0);
  const commit = () => {
    if (!valid) return;
    const next = trimmed === '' ? undefined : Number(trimmed);
    if (next !== value) onCommit(next);
  };
  return (
    <div className={styles.stack}>
      <input
        className={styles.tempo}
        inputMode="numeric"
        aria-label={label}
        aria-invalid={!valid}
        placeholder={songTempo === undefined ? '' : String(songTempo)}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
      <span className={valid ? styles.sub : styles.error}>
        {!valid
          ? '1〜999 の数で'
          : value === undefined
            ? '曲のまま'
            : songTempo === undefined
              ? '曲は未設定'
              : `曲は ${songTempo}`}
      </span>
    </div>
  );
}

function NumberAfter({
  value,
  unit,
  label,
  max,
  onCommit,
}: {
  value: number;
  unit: string;
  label: string;
  max: number;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setDraft(String(value));
  }
  const n = Number(draft.trim());
  const valid = /^\d{1,3}$/.test(draft.trim()) && n >= 1 && n <= max;
  const commit = () => {
    if (valid && n !== value) onCommit(n);
  };
  return (
    <span className={styles.inline}>
      <input
        className={styles.small}
        inputMode="numeric"
        aria-label={label}
        aria-invalid={!valid}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
      {unit}
    </span>
  );
}

function MemoField({
  value,
  label,
  onCommit,
}: {
  value: string;
  label: string;
  onCommit: (memo: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  if (editing) {
    const done = (keep: boolean) => {
      if (keep && draft.trim() !== value) onCommit(draft.trim());
      setEditing(false);
    };
    return (
      <input
        ref={input}
        className={styles.memo}
        aria-label={label}
        maxLength={100}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => done(true)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') done(true);
          if (e.key === 'Escape') done(false);
        }}
      />
    );
  }
  return value ? (
    <span className={styles.sub}>
      メモ: {value}{' '}
      <button
        type="button"
        className={styles.link}
        aria-label={`${label}を直す`}
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
      >
        直す
      </button>
    </span>
  ) : (
    <button
      type="button"
      className={styles.link}
      aria-label={`${label}を書く`}
      onClick={() => {
        setDraft('');
        setEditing(true);
      }}
    >
      メモを書く
    </button>
  );
}

export function SetlistEditor({
  initialText,
  incoming,
  onTextChange,
  songs,
  headerStart,
  headerEnd,
  now,
  storage = null,
  songId = '',
  baseVersion = null,
}: SetlistEditorProps) {
  const [text, setTextState] = useState(initialText);
  useAutosave(text, songId, storage, baseVersion);
  const [prevIncoming, setPrevIncoming] = useState(incoming);
  if (incoming !== prevIncoming) {
    setPrevIncoming(incoming);
    if (incoming) setTextState(incoming.text);
  }
  const onTextChangeRef = useRef(onTextChange);
  useEffect(() => {
    onTextChangeRef.current = onTextChange;
  });
  const lastText = useRef(text);
  useEffect(() => {
    lastText.current = text;
  }, [text]);
  const setText = useCallback((next: string) => {
    if (next === lastText.current) return;
    lastText.current = next;
    setTextState(next);
    // Synchronously, so Ctrl+S right after an action saves it.
    onTextChangeRef.current?.(next);
  }, []);
  const set = useMemo(() => parseBandset(text), [text]);
  const byId = useMemo(
    () => new Map(songs.map((s) => [s.songId, s] as const)),
    [songs],
  );
  const [live, setLive] = useState('');
  const say = (msg: string) =>
    setLive((prev) => (prev === msg ? `${msg} ` : msg));
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const rowButtons = useRef(new Map<string, HTMLButtonElement | null>());

  const title = bandsetMeta(set, 'title');
  const written = bandsetMeta(set, 'kind');
  // A hand-written kind the list does not know reads as a setlist.
  const kind: SetKind =
    SET_KINDS.find((k) => k.value === written)?.value ?? 'setlist';
  const count = set.songs.length;
  const titleOf = (i: number) => {
    const s = set.songs[i];
    return byId.get(s.song)?.title ?? (s.title || '（曲名なし）');
  };

  const move = (from: number, to: number, focus?: 'up' | 'down') => {
    if (to < 0 || to >= count || from === to) return;
    const name = titleOf(from);
    setText(moveSetSong(text, from, to));
    say(`「${name}」を ${to + 1} 曲目にしました`);
    if (focus) {
      // The row moved: keep the focus on its button.
      requestAnimationFrame(() => {
        const key = `${focus}-${to}`;
        const el = rowButtons.current.get(key);
        if (el && !el.disabled) el.focus();
        else
          rowButtons.current
            .get(`${focus === 'up' ? 'down' : 'up'}-${to}`)
            ?.focus();
      });
    }
  };

  const add = (entry: SongEntry) => {
    setText(addSetSong(text, entry.songId, entry.title));
    say(`「${entry.title}」を ${count + 1} 曲目に加えました`);
  };

  const timesIn = (id: string) => set.songs.filter((s) => s.song === id).length;

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        {headerStart}
        <label className={styles.field}>
          名前
          <input
            className={styles.name}
            aria-label="セットリストの名前"
            maxLength={80}
            defaultValue={title}
            key={`title-${title}`}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v !== '' && v !== title)
                setText(setBandsetMeta(text, 'title', v));
              else e.target.value = title;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        </label>
        <label className={styles.field}>
          用途
          <select
            className={styles.select}
            value={kind}
            onChange={(e) =>
              setText(setBandsetMeta(text, 'kind', e.target.value))
            }
          >
            {SET_KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <div className={styles.spacer} />
        {headerEnd}
      </header>

      <div className={styles.body}>
        <main className={styles.main}>
          <div className={styles.headRow}>
            <h1 className={styles.heading}>曲順</h1>
            <span className={styles.sub}>
              {count} 曲 ・
              移調とテンポはこのセットリストの中だけ（曲は書き換えません）
            </span>
          </div>
          {count === 0 ? (
            <div className={styles.empty} data-testid="setlist-empty">
              <h2>まだ曲がありません</h2>
              <p>右の「曲を加える」から、演奏する順に加えてください。</p>
            </div>
          ) : (
            <div className={styles.tableBox}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">
                      <span className={styles.srOnly}>並べ替え</span>
                    </th>
                    <th scope="col">#</th>
                    <th scope="col">曲</th>
                    <th scope="col">移調</th>
                    <th scope="col">テンポ</th>
                    <th scope="col">次の曲へ</th>
                    <th scope="col">
                      <span className={styles.srOnly}>操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {set.songs.map((s, i) => {
                    const entry = byId.get(s.song);
                    const name = titleOf(i);
                    /** Unique per row: a song may be in the set twice. */
                    const who = `${i + 1} 曲目「${name}」`;
                    const nth = set.songs
                      .slice(0, i)
                      .filter((o) => o.song === s.song).length;
                    const key = entryKey(entry);
                    const t = s.transpose ?? 0;
                    const to = key && t !== 0 ? transposeKey(key, t) : null;
                    const last = i === count - 1;
                    const rowClass = [
                      dragFrom === i ? styles.dragging : '',
                      dragOver === i && dragFrom !== null && dragFrom !== i
                        ? styles.dropTarget
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    return (
                      <tr
                        // By position: an edit in place keeps the row (and
                        // its focus); a move hands the focus on itself.
                        key={i}
                        className={rowClass || undefined}
                        data-testid={`set-row-${i}`}
                        onDragOver={(e) => {
                          if (dragFrom === null) return;
                          e.preventDefault();
                          setDragOver(i);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (dragFrom !== null) move(dragFrom, i);
                          setDragFrom(null);
                          setDragOver(null);
                        }}
                      >
                        <td>
                          <span
                            className={styles.handle}
                            draggable
                            aria-hidden="true"
                            title="ドラッグで動かす"
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', String(i));
                              setDragFrom(i);
                            }}
                            onDragEnd={() => {
                              setDragFrom(null);
                              setDragOver(null);
                            }}
                          >
                            ⠿
                          </span>
                        </td>
                        <td className={styles.num}>{i + 1}</td>
                        <td>
                          <div className={styles.stack}>
                            <strong>
                              {name}
                              {nth > 0 ? (
                                <span className={styles.sub}>
                                  （{nth + 1} 回目）
                                </span>
                              ) : null}
                            </strong>
                            {entry ? (
                              <MemoField
                                value={s.memo ?? ''}
                                label={`${i + 1} 曲目のメモ`}
                                onCommit={(memo) =>
                                  setText(updateSetSong(text, i, { memo }))
                                }
                              />
                            ) : (
                              <span className={styles.missing}>
                                <span className={styles.chip}>
                                  見つかりません
                                </span>
                                <span className={styles.sub}>
                                  演奏では飛ばします
                                </span>
                              </span>
                            )}
                          </div>
                        </td>
                        {entry ? (
                          <>
                            <td>
                              <div className={styles.stack}>
                                <div className={styles.inline}>
                                  <button
                                    type="button"
                                    className={styles.step}
                                    aria-label={`${who}を半音下げる（${formatTranspose(t - 1)}）`}
                                    disabled={t <= -TRANSPOSE_LIMIT}
                                    onClick={() =>
                                      setText(
                                        updateSetSong(text, i, {
                                          transpose: t - 1,
                                        }),
                                      )
                                    }
                                  >
                                    −
                                  </button>
                                  <span className={styles.value}>
                                    {formatTranspose(t)}
                                  </span>
                                  <button
                                    type="button"
                                    className={styles.step}
                                    aria-label={`${who}を半音上げる（${formatTranspose(t + 1)}）`}
                                    disabled={t >= TRANSPOSE_LIMIT}
                                    onClick={() =>
                                      setText(
                                        updateSetSong(text, i, {
                                          transpose: t + 1,
                                        }),
                                      )
                                    }
                                  >
                                    ＋
                                  </button>
                                </div>
                                <span className={styles.sub}>
                                  {key
                                    ? to
                                      ? `${displayKey(key)} → ${displayKey(to)}`
                                      : displayKey(key)
                                    : 'キー未設定'}
                                </span>
                              </div>
                            </td>
                            <td>
                              <TempoField
                                value={s.tempo}
                                songTempo={entryTempo(entry)}
                                label={`${who}のテンポ`}
                                onCommit={(tempo) =>
                                  setText(updateSetSong(text, i, { tempo }))
                                }
                              />
                            </td>
                            <td>
                              {last ? (
                                <span className={styles.sub}>— 最後の曲</span>
                              ) : (
                                <div className={styles.stack}>
                                  <select
                                    className={styles.select}
                                    aria-label={`${who}から次の曲へ`}
                                    value={choiceOf(s.next)}
                                    onChange={(e) =>
                                      setText(
                                        updateSetSong(text, i, {
                                          next: nextOf(
                                            e.target.value as NextChoice,
                                            s.next,
                                          ),
                                        }),
                                      )
                                    }
                                  >
                                    {NEXT_OPTIONS.map((o) => (
                                      <option key={o.value} value={o.value}>
                                        {o.label}
                                      </option>
                                    ))}
                                  </select>
                                  {s.next?.kind === 'gap' ? (
                                    <NumberAfter
                                      value={s.next.seconds}
                                      unit="秒"
                                      max={60}
                                      label={`${who}のあとにあける秒数`}
                                      onCommit={(seconds) =>
                                        setText(
                                          updateSetSong(text, i, {
                                            next: { kind: 'gap', seconds },
                                          }),
                                        )
                                      }
                                    />
                                  ) : s.next?.kind === 'count' ? (
                                    <NumberAfter
                                      value={s.next.beats}
                                      unit="拍"
                                      max={16}
                                      label={`${who}のあとに数える拍`}
                                      onCommit={(beats) =>
                                        setText(
                                          updateSetSong(text, i, {
                                            next: { kind: 'count', beats },
                                          }),
                                        )
                                      }
                                    />
                                  ) : null}
                                </div>
                              )}
                            </td>
                          </>
                        ) : (
                          <>
                            <td className={styles.sub}>—</td>
                            <td className={styles.sub}>—</td>
                            <td className={styles.sub}>—</td>
                          </>
                        )}
                        <td>
                          <div className={styles.ops}>
                            <button
                              type="button"
                              className={styles.step}
                              ref={(el) => {
                                rowButtons.current.set(`up-${i}`, el);
                              }}
                              aria-label={`${who}を上へ`}
                              disabled={i === 0}
                              onClick={() => move(i, i - 1, 'up')}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className={styles.step}
                              ref={(el) => {
                                rowButtons.current.set(`down-${i}`, el);
                              }}
                              aria-label={`${who}を下へ`}
                              disabled={last}
                              onClick={() => move(i, i + 1, 'down')}
                            >
                              ↓
                            </button>
                            <Button
                              aria-label={`${who}を外す`}
                              onClick={() => {
                                setText(removeSetSong(text, i));
                                say(`「${name}」を外しました`);
                              }}
                            >
                              外す
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <p className={styles.note}>
            行は ⠿ をドラッグしても、↑↓
            でも動かせます。「次の曲へ」は演奏モードの自動スクロールで使います。
          </p>
        </main>

        <AddSongPanel songs={songs} timesIn={timesIn} onAdd={add} now={now} />
      </div>
      <p className={styles.srOnly} role="status">
        {live}
      </p>
    </div>
  );
}
