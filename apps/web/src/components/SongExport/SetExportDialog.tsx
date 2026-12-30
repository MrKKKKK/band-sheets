/**
 * 「書き出し › セットリスト・アルバム」 (#328, docs/export-design.md §10;
 * canvas 「ICE デスクトップUI案」 › ExSet…): a setlist's songs into one
 * folder, a file each. The choices with what to know before (which songs
 * lose their recordings, and which cannot be written), how far it is, what
 * became of each song. Like the song's dialog, the writing goes on when it
 * is closed.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import type { SongExport } from '../../hooks/useSongExport';
import { useT } from '../../hooks/useT';
import { parseBandset } from '../../lib/bandset';
import type { SongTextSource } from '../../lib/engine/songText';
import type { MessageKey } from '../../lib/i18n/i18n';
import { formatClock } from '../../lib/import/format';
import { UNTITLED_SET } from '../../lib/setlist';
import {
  playedAs,
  readSetSong,
  setNeeds,
  setRequest,
  setRows,
  setSongSeconds,
  setTroubles,
  type SetRow,
  type SetSongRead,
} from '../../lib/songExport/exportSet';
import type { ExportSong } from '../../lib/songExport/exportSong';
import {
  clipNames,
  failureLines,
  insertLines,
  setContentLine,
  setDoneLine,
  setSongLine,
  setSongName,
  signedDb,
  stemName,
} from '../../lib/songExport/exportWords';
import {
  EXPORT_FORMATS,
  filePercent,
  levelOfView,
  lufsOk,
  setProgress,
  setSongLevel,
  type ExportLacks,
  type ExportSetSong,
  type ExportTarget,
  type ExportView,
  type SetPlayed,
} from '../../lib/songExport/songExport';
import {
  loadSetOriginals,
  saveSetOriginals,
  type KeyValueStorage,
} from '../../lib/storage';
import { displayKey, formatTranspose, transposeKey } from '../../lib/transpose';
import { Dialog } from '../Dialog/Dialog';
import { Choices, Place } from './Choices';
import { FootButton } from './ExportParts';
import { radios } from './radios';
import { useAct, useStageFocus } from './useAct';
import styles from './SongExport.module.css';

/** Files that have not come are looked for again. */
const LOOK_EVERY_MS = 5000;

/** A song as this device has it; null = it does not. Stable. */
export type SongOf = (
  songId: string,
) => { title: string; text: string | null } | null;

/** The open setlist. */
export interface SetExportSource {
  setId: string;
  title: string;
  /** The setlist's own text. */
  songText: SongTextSource;
  songOf: SongOf;
  storage: KeyValueStorage | null;
}

/** A row with what its song says, once it was read. */
interface Song {
  row: SetRow;
  /** null = not on this PC or not to be read; undefined = not read yet. */
  read: SetSongRead | null | undefined;
  /** As it would be written now. */
  now: { from: ExportSong; played: SetPlayed } | null;
  troubles: ReturnType<typeof setTroubles>;
}

const nothing = { subscribe: () => () => {}, get: () => null };
const NOTHING_LACKS: ExportLacks = { plugins: [], blobs: [] };

export function SetExportDialog({
  exports,
  source,
  recording,
  onClose,
}: {
  exports: SongExport;
  /** None = another setlist's or song's screen; only followed. */
  source: SetExportSource | null;
  recording: boolean;
  onClose(): void;
}) {
  const t = useT();
  const { view, commands } = exports;
  const { busy, problem, setProblem, act, refused } = useAct();
  const setId = source?.setId ?? null;
  const storage = source?.storage ?? null;
  const [target, setTarget] = useState<ExportTarget | null>(null);
  /** The place was picked here: no need to ask again. */
  const [picked, setPicked] = useState(false);
  /** The rows not to write. */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [originals, setOriginals] = useState<ReadonlySet<string>>(
    () => new Set(setId === null ? [] : loadSetOriginals(storage, setId)),
  );
  const { rows, songs, reading, needs } = useSetSongs(source, originals);
  const lacks = useLacks(exports, needs, view === null);
  /** 「やめる」 was pressed: whether to is being asked. */
  const [asking, setAsking] = useState(false);
  /** What was said when it was given up here. */
  const [gaveUp, setGaveUp] = useState<MessageKey | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const notices = useRef(new Map<string, HTMLLIElement | null>());
  // Closed while the place was asked for: nothing begins behind it.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const folder = source?.title.trim() || UNTITLED_SET;
  const choosing = view === null;
  // Again after each run: its folder is there then. Also under a result
  // opened from the top band: 「もう一度」 needs the settings.
  useEffect(() => {
    if (setId === null) return;
    let gone = false;
    commands.setTarget(setId, folder).then(
      (next) => {
        // What was chosen meanwhile stays.
        if (!gone)
          setTarget((was) => (was ? { ...was, path: next.path } : next));
      },
      (e: unknown) => {
        if (!gone) setProblem(t('export.problem', { message: String(e) }));
      },
    );
    return () => {
      gone = true;
    };
  }, [commands, setId, folder, choosing, t, setProblem]);

  const phase = view?.phase ?? 'choose';
  const stage =
    phase === 'writing' || phase === 'finishing' ? 'preparing' : phase;
  useStageFocus(stage, heading);
  if (asking && stage !== 'preparing') setAsking(false);

  const known = songs.map((song): Song => ({
    ...song,
    troubles: song.now
      ? setTroubles(song.now.from, lacks ?? NOTHING_LACKS)
      : { inserts: [], clips: [] },
  }));
  const able = known.filter((s) => s.now);
  const chosen = able.filter((s) => !left.has(s.row.key));
  const told = known.filter(hasNotice);
  const ofThis = view === null || view.song === setId;

  /** Whether a place was chosen. */
  const pick = async () => {
    if (setId === null) return false;
    const answer = await commands.pickSet(setId, folder);
    if (!answer) return false;
    if ('refused' in answer) {
      setPicked(false);
      refused(answer.refused);
      return false;
    }
    setTarget((was) => was && { ...was, path: answer.path });
    setPicked(true);
    return true;
  };
  const begin = async (of: readonly Song[], again: boolean) => {
    if (setId === null || !target || closed.current) return;
    const request = await setRequest(
      { id: setId, folder },
      target,
      of.flatMap(({ row, now }) => (now ? [{ row, ...now }] : [])),
      again,
    );
    if (closed.current) return;
    setGaveUp(null);
    await exports.startSet(request);
  };
  const go = () =>
    act(async () => {
      if (!picked && !(await pick())) return;
      await begin(chosen, false);
    });
  /** The songs that failed, as they were asked for, if they are there yet. */
  const failed = (view?.songs ?? []).flatMap((was) => {
    if (was.state !== 'failed') return [];
    const song = able.find(
      (s) => s.row.number === was.number && s.row.song === was.song,
    );
    return song ? [song] : [];
  });
  const close = () => {
    if (asking) return setAsking(false);
    if (phase === 'done' || phase === 'failed')
      void exports.dismiss().catch(() => {});
    onClose();
  };
  const another = () =>
    act(async () => {
      setPicked(false);
      await exports.dismiss();
    });
  const giveUp = (written: number, remove: boolean) => {
    setAsking(false);
    setPicked(false);
    setGaveUp(
      written > 0 && !remove ? 'export.set.gaveUp.kept' : 'export.gaveUp',
    );
    void act(async () => {
      await exports.cancel(remove);
      // There is nothing to go back to.
      if (!source) onClose();
    });
  };
  const choose = (row: SetRow, original: boolean) => {
    if (setId === null) return;
    const next = new Set(originals);
    if (original) next.add(row.key);
    else next.delete(row.key);
    setOriginals(next);
    // Of songs no longer in the setlist nothing is kept.
    saveSetOriginals(
      storage,
      setId,
      rows.map((r) => r.key).filter((key) => next.has(key)),
    );
  };

  const beginOff =
    busy ||
    recording ||
    reading ||
    !target ||
    (target.align && !lufsOk(target.lufs));

  let content: ReactNode;
  let footer: ReactNode;
  if (!view) {
    const seconds = able.reduce(
      (n, s) => n + (s.now ? setSongSeconds(s.now.from) : 0),
      0,
    );
    const first = chosen[0] ?? able[0];
    content = (
      <>
        {source ? (
          <dl className={styles.rows}>
            <dt>{t('export.set.row')}</dt>
            <dd>
              {folder}
              <span className={`${styles.muted} ${styles.length}`}>
                {t('export.set.total', {
                  count: String(rows.length),
                  time: formatClock(seconds),
                })}
              </span>
            </dd>
          </dl>
        ) : null}
        {told.length > 0 ? (
          <Notices
            songs={told}
            originals={originals}
            busy={busy}
            refs={notices}
            onChoose={choose}
          />
        ) : null}
        <SetTable
          songs={known}
          left={left}
          busy={busy}
          onLeft={setLeft}
          onNotice={(key) => {
            const li = notices.current.get(key);
            li?.focus();
            li?.scrollIntoView?.({ block: 'nearest' });
          }}
        />
        {target ? (
          <Choices
            target={target}
            busy={busy}
            onChange={(next) =>
              // A folder has no extension.
              setTarget({ ...next, path: target.path })
            }
            place={
              <Place
                path={`${target.path}\\`}
                busy={busy}
                onPick={() => void act(async () => void (await pick()))}
              >
                {t(
                  picked
                    ? 'export.stems.place.picked'
                    : 'export.stems.place.asks',
                )}
                {first
                  ? t('export.set.example', {
                      file: `${stemName(first.row.number, first.row.title)}.${EXPORT_FORMATS[target.format].extension}`,
                    })
                  : ''}
              </Place>
            }
          />
        ) : null}
        <p className={styles.kept}>{t('export.set.kept')}</p>
      </>
    );
    footer = (
      <>
        <span className={styles.footNote}>
          {recording
            ? t('export.recording')
            : reading
              ? t('export.set.reading')
              : gaveUp && exports.gaveUp
                ? t(gaveUp)
                : told.length > 0
                  ? t('export.set.foot', { count: String(told.length) })
                  : ''}
        </span>
        <FootButton label={t('export.close')} onClick={close} />
        <FootButton
          label={t(picked ? 'export.set.begin' : 'export.set.beginAsk', {
            count: String(chosen.length),
          })}
          onClick={() => void go()}
          primary
          disabled={beginOff || chosen.length === 0}
        />
      </>
    );
  } else if (stage === 'preparing') {
    content = (
      <>
        <SetPlace view={view} />
        <SetRunning view={view} />
        {asking ? (
          <GiveUp
            view={view}
            onStay={() => {
              setAsking(false);
              heading.current?.focus();
            }}
            onGiveUp={giveUp}
          />
        ) : null}
      </>
    );
    footer = (
      <>
        <span className={styles.footNote}>{t('export.goesOn')}</span>
        <FootButton
          label={t('export.cancel')}
          onClick={() => setAsking(true)}
          disabled={busy || asking}
        />
        <FootButton label={t('export.close')} onClick={close} />
      </>
    );
  } else {
    const written = view.songs.some((s) => s.state === 'done');
    const fault = view.failure
      ? failureLines(view.failure, null, null, t)
      : null;
    content = fault ? (
      <>
        <div role="alert" className={`${styles.box} ${styles.bad}`}>
          <strong>{t('export.fail.title')}</strong>
          <span>{fault.what}</span>
          <span className={styles.muted}>{fault.help}</span>
        </div>
        <SetPlace view={view} />
      </>
    ) : (
      <SetResult view={view} songs={ofThis ? known : []} />
    );
    footer = (
      <>
        {ofThis && source ? (
          <>
            {failed.length > 0 ? (
              <FootButton
                label={t('export.set.again')}
                onClick={() =>
                  void act(() =>
                    begin(
                      failed.map((song) => asWritten(song, view.songs)),
                      true,
                    ),
                  )
                }
                start
                disabled={beginOff}
              />
            ) : null}
            <FootButton
              label={t('export.again')}
              onClick={() => void another()}
              start={failed.length === 0}
              disabled={busy}
            />
          </>
        ) : null}
        {written && !fault ? (
          <FootButton
            label={t('export.reveal')}
            onClick={() => void act(() => commands.reveal())}
            disabled={busy}
          />
        ) : null}
        <FootButton label={t('export.close')} onClick={close} primary />
      </>
    );
  }

  const said =
    stage === 'preparing'
      ? t('export.progress.writing')
      : view?.phase === 'done'
        ? setDoneLine(view, t)
        : !view && gaveUp && exports.gaveUp
          ? t(gaveUp)
          : '';
  return (
    <Dialog
      open
      frame
      onClose={close}
      title={t('export.set.heading')}
      initialFocusRef={heading}
    >
      <nav className={styles.nav} aria-label={t('export.kinds')}>
        <p className={styles.navTitle}>{t('export.set.nav')}</p>
        <ul>
          <li>
            <button type="button" aria-current="true">
              {t('export.set.kind')}
            </button>
          </li>
          <li>
            <button type="button" disabled>
              {t('export.kind.web')}
              <small>{t('export.later')}</small>
            </button>
          </li>
        </ul>
      </nav>
      <div className={styles.main} data-testid="export" data-stage={stage}>
        <p role="status" className={styles.srOnly} data-testid="export-live">
          {said}
        </p>
        <div className={styles.head}>
          <h2 ref={heading} tabIndex={-1}>
            {t('export.set.heading')}
          </h2>
          <p className={styles.muted}>{t('export.set.lead')}</p>
        </div>
        {content}
        {problem ? (
          <p role="alert" className={styles.problem}>
            {problem}
          </p>
        ) : null}
        <div className={styles.foot}>{footer}</div>
      </div>
    </Dialog>
  );
}

/** Its recordings are silent, it cannot be written, or not as it should. */
const hasNotice = ({ read, troubles }: Song) =>
  read === null ||
  (read !== undefined && read.loses.length > 0) ||
  troubles.inserts.length > 0 ||
  troubles.clips.length > 0;

/** `song` in the key and tempo the last run had it in. */
function asWritten(song: Song, last: readonly ExportSetSong[]): Song {
  const was = last.find((s) => s.number === song.row.number);
  if (!was || !song.read) return song;
  const originals = new Set(was.played === 'original' ? [song.row.key] : []);
  return { ...song, now: playedAs(song.row, song.read, originals) };
}

/** The setlist's songs, read one after the other so that the page goes on. */
function useSetSongs(
  source: SetExportSource | null,
  originals: ReadonlySet<string>,
) {
  const store = source?.songText ?? nothing;
  const songOf = source?.songOf ?? null;
  const setId = source?.setId ?? null;
  const written = useSyncExternalStore<string | null>(
    store.subscribe,
    store.get,
  );
  const rows = useMemo(() => {
    if (!songOf || setId === null) return [];
    const text = written ?? songOf(setId)?.text ?? '';
    return setRows(parseBandset(text), songOf);
  }, [songOf, setId, written]);
  const [reads, setReads] = useState<ReadonlyMap<string, SetSongRead | null>>(
    new Map(),
  );
  const next = rows.find(
    (row) => row.text !== null && !reads.has(readKey(row)),
  );
  useEffect(() => {
    if (!next) return;
    const timer = window.setTimeout(() => {
      const read = readSetSong(next);
      setReads((was) => new Map(was).set(readKey(next), read));
    });
    return () => window.clearTimeout(timer);
  }, [next]);
  const songs = useMemo(
    () =>
      rows.map((row) => {
        const read = row.text === null ? null : reads.get(readKey(row));
        return {
          row,
          read,
          now: read ? playedAs(row, read, originals) : null,
        };
      }),
    [rows, reads, originals],
  );
  const needs = useMemo(
    () => setNeeds(songs.flatMap((s) => (s.now ? [s.now.from] : []))),
    [songs],
  );
  return { rows, songs, reading: next !== undefined, needs };
}

const readKey = ({ text, transpose, tempo }: SetRow) =>
  JSON.stringify([transpose ?? 0, tempo ?? null, text]);

/** What is not here of what the songs need; null = not known yet. */
function useLacks(
  { commands }: SongExport,
  needs: ExportLacks,
  on: boolean,
): ExportLacks | null {
  const [lacks, setLacks] = useState<ExportLacks | null>(null);
  const wanted = JSON.stringify(needs);
  const look = useCallback(
    () => commands.lacks(JSON.parse(wanted) as ExportLacks),
    [commands, wanted],
  );
  useEffect(() => {
    if (!on) return;
    let gone = false;
    let timer = 0;
    const again = () => {
      look()
        .then((next) => {
          if (!gone) setLacks(next);
        })
        .catch(() => {})
        .finally(() => {
          if (!gone) timer = window.setTimeout(again, LOOK_EVERY_MS);
        });
    };
    again();
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [look, on]);
  return lacks;
}

function Notices({
  songs,
  originals,
  busy,
  refs,
  onChoose,
}: {
  songs: readonly Song[];
  originals: ReadonlySet<string>;
  busy: boolean;
  refs: RefObject<Map<string, HTMLLIElement | null>>;
  onChoose(row: SetRow, original: boolean): void;
}) {
  const t = useT();
  const id = useId();
  return (
    <section
      className={styles.warn}
      aria-label={t('export.warn.title')}
      data-testid="export-notices"
    >
      <p className={styles.warnHead}>
        {t('export.set.warn.head', { count: String(songs.length) })}
      </p>
      <ul>
        {songs.map((s) => {
          const { row, read, troubles } = s;
          const song = stemName(row.number, row.title);
          const { radio } = radios(`${id}-${row.key}-`, busy);
          const lines: { mark: string; what: string; note: string }[] = [];
          if (read === null)
            lines.push(
              row.text === null
                ? {
                    mark: '×',
                    what: t('export.set.warn.gone', { song }),
                    note: t('export.set.warn.gone.note'),
                  }
                : {
                    mark: '×',
                    what: t('export.set.warn.unread', { song }),
                    note: t('export.set.warn.unread.note'),
                  },
            );
          if (read && read.loses.length > 0)
            lines.push({
              mark: '♪',
              what: t('export.set.warn.silent', {
                song,
                why: changes(row, read, t).join(t('export.set.why.join')),
              }),
              note: t('export.set.warn.silent.note', {
                tracks: read.loses.join(t('export.warn.join')),
              }),
            });
          if (troubles.inserts.length > 0)
            lines.push({
              mark: 'P',
              what: t('export.set.warn.inserts', { song }),
              note: insertLines(troubles.inserts, s.now?.from ?? null, t),
            });
          if (troubles.clips.length > 0)
            lines.push({
              mark: '…',
              what: t('export.set.warn.late', { song }),
              note: t('export.warn.late.note', {
                clips: clipNames(troubles.clips, t),
              }),
            });
          return (
            <li
              key={row.key}
              ref={(li) => {
                refs.current.set(row.key, li);
              }}
              tabIndex={-1}
              className={styles.setNotice}
            >
              {lines.map(({ mark, what, note }) => (
                <div key={mark} className={styles.setNoticeLine}>
                  <span className={styles.mark} aria-hidden="true">
                    {mark}
                  </span>
                  <span className={styles.notice}>
                    <strong>{what}</strong>
                    <span className={styles.muted}>{note}</span>
                    {mark === '♪' ? (
                      <span
                        role="radiogroup"
                        aria-label={what}
                        className={styles.radios}
                      >
                        {radio(
                          'as',
                          t('export.set.asSet'),
                          !originals.has(row.key),
                          () => onChoose(row, false),
                        )}
                        {radio(
                          'as',
                          t('export.set.original'),
                          originals.has(row.key),
                          () => onChoose(row, true),
                        )}
                      </span>
                    ) : null}
                  </span>
                </div>
              ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** 「移調 +2」, 「テンポ ♩96（元は ♩120）」: what the setlist changes. */
function changes(
  row: SetRow,
  { original }: SetSongRead,
  t: ReturnType<typeof useT>,
): string[] {
  const own = original.engine.tempo;
  return [
    ...(row.transpose
      ? [t('export.set.why.transpose', { by: formatTranspose(row.transpose) })]
      : []),
    ...(row.tempo !== undefined && row.tempo !== own
      ? [
          t('export.set.why.tempo', {
            tempo: String(row.tempo),
            own: String(own),
          }),
        ]
      : []),
  ];
}

function SetTable({
  songs,
  left,
  busy,
  onLeft,
  onNotice,
}: {
  songs: readonly Song[];
  left: ReadonlySet<string>;
  busy: boolean;
  onLeft(next: ReadonlySet<string>): void;
  onNotice(key: string): void;
}) {
  const t = useT();
  const id = useId();
  const tick = (key: string, on: boolean) => {
    const next = new Set(left);
    if (on) next.delete(key);
    else next.add(key);
    onLeft(next);
  };
  return (
    // The rows at its end may have nothing to reach by Tab.
    <div
      className={styles.tableBox}
      role="region"
      aria-label={t('export.set.songs')}
      tabIndex={0}
      data-testid="export-set"
    >
      <table className={styles.setTable}>
        <thead>
          <tr>
            <th>
              <span className={styles.srOnly}>{t('export.stems.write')}</span>
            </th>
            <th>{t('export.set.number')}</th>
            <th>{t('export.row.song')}</th>
            <th>{t('export.set.length')}</th>
            <th>{t('export.set.transpose')}</th>
            <th>{t('export.set.tempo')}</th>
            <th>{t('export.set.notice')}</th>
          </tr>
        </thead>
        <tbody>
          {songs.map((song) => {
            const { row, read, now, troubles } = song;
            const box = `${id}-${row.key}`;
            const own = read?.original.engine.tempo;
            const tags: MessageKey[] = [
              ...(read === null
                ? [
                    row.text === null
                      ? ('export.set.tag.gone' as const)
                      : ('export.set.tag.unread' as const),
                  ]
                : []),
              ...(now?.played === 'silent'
                ? ['export.set.tag.silent' as const]
                : now?.played === 'original'
                  ? ['export.set.tag.original' as const]
                  : []),
              ...(troubles.inserts.length > 0
                ? ['export.set.tag.inserts' as const]
                : []),
              ...(troubles.clips.length > 0
                ? ['export.set.tag.late' as const]
                : []),
            ];
            return (
              <tr key={row.key}>
                <td>
                  <input
                    id={box}
                    type="checkbox"
                    checked={read !== null && !left.has(row.key)}
                    disabled={busy || !read}
                    onChange={(e) => tick(row.key, e.target.checked)}
                  />
                </td>
                <td className={styles.muted}>
                  {String(row.number).padStart(2, '0')}
                </td>
                <td>
                  <label
                    htmlFor={box}
                    className={read === null ? styles.muted : undefined}
                  >
                    {row.title}
                  </label>
                </td>
                <td>{now ? formatClock(setSongSeconds(now.from)) : '—'}</td>
                <td>{transposed(row, read)}</td>
                <td>
                  {row.tempo !== undefined && row.tempo !== own
                    ? `♩${row.tempo}`
                    : '—'}
                </td>
                <td>
                  {tags.length > 0 ? (
                    <button
                      type="button"
                      className={`${styles.link} ${styles.yellow} ${styles.tags}`}
                      onClick={() => onNotice(row.key)}
                    >
                      {tags.map((tag) => (
                        <span key={tag}>{t(tag)}</span>
                      ))}
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** 「−2（B♭ → A♭）」. */
function transposed(row: SetRow, read: Song['read']): string {
  if (!row.transpose) return '—';
  const by = formatTranspose(row.transpose);
  const key = read?.original.song.meta.key;
  const to = key ? transposeKey(key, row.transpose) : null;
  return key && to ? `${by}（${displayKey(key)} → ${displayKey(to)}）` : by;
}

function SetPlace({ view }: { view: ExportView }) {
  const t = useT();
  const content = setContentLine(view, t);
  return (
    <dl className={styles.rows}>
      <dt>{t('export.row.folder')}</dt>
      <dd className={styles.path}>{view.path}\</dd>
      {content && view.phase === 'done' ? (
        <>
          <dt>{t('export.row.content')}</dt>
          <dd>{content}</dd>
        </>
      ) : null}
    </dl>
  );
}

function SetRunning({ view }: { view: ExportView }) {
  const t = useT();
  const { now, count, whole, remaining } = setProgress(view);
  const percent = Math.round(whole * 100);
  const file = filePercent(view);
  const songs = view.songs.filter((s) => !s.kept);
  const state = (s: ExportSetSong) =>
    s.state === 'done'
      ? t('export.set.seconds', {
          seconds: String(Math.max(1, Math.round(s.elapsedMs / 1000))),
        })
      : s.state === 'failed'
        ? t('export.fail.title')
        : s.state === 'writing'
          ? file === null
            ? t('export.progress.preparing')
            : t('export.chip.running', { percent: String(file) })
          : '';
  return (
    <section
      className={styles.progress}
      aria-label={t('export.progress')}
      data-testid="export-progress"
    >
      <p>
        <strong>{t('export.progress.writing')}</strong>
        <span className={styles.detail}>
          {[
            t('export.set.now', { now: String(now), count: String(count) }),
            ...(remaining === null
              ? []
              : [
                  remaining >= 60
                    ? t('export.set.left', {
                        minutes: String(Math.round(remaining / 60)),
                      })
                    : t('export.progress.left', {
                        seconds: String(Math.max(1, Math.ceil(remaining))),
                      }),
                ]),
          ].join(' · ')}
        </span>
      </p>
      <div
        className={styles.bar}
        role="progressbar"
        aria-label={t('export.progress.writing')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div style={{ width: `${percent}%` }} />
      </div>
      <ol>
        {songs.map((s) => (
          <li
            key={s.number}
            className={
              s.state === 'done'
                ? styles.stepDone
                : s.state === 'writing'
                  ? styles.stepNow
                  : s.state === 'failed'
                    ? styles.red
                    : ''
            }
            aria-current={s.state === 'writing' ? 'step' : undefined}
          >
            <span aria-hidden="true">
              {{ done: '✓', failed: '×', writing: '●', waiting: '○' }[s.state]}
            </span>
            {[stemName(s.number, setSongName(s, t)), state(s)]
              .filter(Boolean)
              .join(' · ')}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** 「書き出しをやめますか？」: the songs that are whole can stay. */
function GiveUp({
  view,
  onStay,
  onGiveUp,
}: {
  view: ExportView;
  onStay(): void;
  onGiveUp(written: number, remove: boolean): void;
}) {
  const t = useT();
  const id = useId();
  const [remove, setRemove] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const div = box.current;
    div?.querySelector('button')?.focus();
    div?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const of = (state: ExportSetSong['state']) =>
    view.songs
      .filter((s) => !s.kept && s.state === state)
      .map((s) => String(s.number).padStart(2, '0'));
  const done = of('done');
  const [now = ''] = of('writing');
  const count = String(done.length);
  return (
    <div
      ref={box}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-what`}
      className={`${styles.box} ${styles.care}`}
    >
      <strong id={`${id}-title`}>{t('export.set.cancel.title')}</strong>
      <span id={`${id}-what`}>
        {done.length > 0
          ? t('export.set.cancel.kept', {
              count,
              songs: done.join(t('export.warn.join')),
            })
          : ''}
        {now ? t('export.set.cancel.now', { song: now }) : ''}
      </span>
      {done.length > 0 ? (
        <label>
          <input
            type="checkbox"
            checked={remove}
            onChange={(e) => setRemove(e.target.checked)}
          />{' '}
          {t('export.set.cancel.remove', { count })}
        </label>
      ) : null}
      <div className={styles.boxButtons}>
        <FootButton label={t('export.set.cancel.stay')} onClick={onStay} />
        <FootButton
          label={t('export.set.cancel.quit')}
          onClick={() => onGiveUp(done.length, remove)}
        />
      </div>
    </div>
  );
}

function SetResult({
  view,
  songs,
}: {
  view: ExportView;
  /** To name the plugins. */
  songs: readonly Song[];
}) {
  const t = useT();
  const level = levelOfView(view);
  const tone =
    level === 'clipped'
      ? styles.bad
      : level === 'risky'
        ? styles.care
        : styles.good;
  const TONES = {
    failed: styles.red,
    clipped: styles.red,
    risky: styles.yellow,
    short: styles.yellow,
    ok: styles.green,
  };
  return (
    <>
      <div className={`${styles.box} ${tone}`}>
        <strong>{setDoneLine(view, t)}</strong>
      </div>
      <SetPlace view={view} />
      {/* It has no control to scroll it with. */}
      <div
        className={styles.tableBox}
        role="region"
        aria-label={t('export.stems.files')}
        tabIndex={0}
        data-testid="export-set-files"
      >
        <table className={styles.setTable}>
          <thead>
            <tr>
              <th>{t('export.set.number')}</th>
              <th>{t('export.row.song')}</th>
              <th>{t('export.set.loudness')}</th>
              <th>{t('export.set.truePeak')}</th>
              <th>{t('export.set.result')}</th>
            </tr>
          </thead>
          <tbody>
            {view.songs.map((song) => {
              const from = songs.find(
                (s) => s.row.number === song.number && s.row.song === song.song,
              );
              const line = setSongLine(song, from?.now?.from ?? null, t);
              return (
                <tr key={song.number}>
                  <td className={styles.muted}>
                    {String(song.number).padStart(2, '0')}
                  </td>
                  <td className={styles.path}>{setSongName(song, t)}</td>
                  <td>{signedDb(song.result?.loudness ?? null)}</td>
                  <td>{signedDb(song.result?.truePeak ?? null)}</td>
                  <td className={TONES[setSongLevel(song) ?? 'failed']}>
                    {line.mark} {line.text}
                    {line.mark === '✓' ? (
                      <span className={styles.srOnly}>
                        {t('export.said.done')}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
