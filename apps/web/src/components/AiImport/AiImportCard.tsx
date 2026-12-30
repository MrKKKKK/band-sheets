/**
 * The question an AI's `import_audio` puts to the person, and what became
 * of it (D12, #334; canvas 「ICE デスクトップUI案」 › Ai…). One card at the
 * top right of every screen: it blocks nothing, never takes the focus when
 * it comes, and stays until it is answered.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { AiImport } from '../../hooks/useAiImport';
import { useT } from '../../hooks/useT';
import type { AiImportState } from '../../lib/mcp/aiImport';
import {
  FIRST_FILES,
  causeWords,
  countWords,
  fileGroups,
  leftWords,
  placeWords,
  resultWords,
  shortFolder,
  trackWords,
} from '../../lib/mcp/aiImportWords';
import type { MessageKey } from '../../lib/i18n/i18n';
import styles from './AiImport.module.css';

/** The card may come under the pointer just as it is pressed. */
export const ALLOW_AFTER_MS = 1000;
/** The time left is said on the label only near the end. */
const LAST_MS = 60_000;

type Of<P extends NonNullable<AiImportState>['phase']> = Extract<
  AiImportState,
  { phase: P }
>;

/** Now, again every half second. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function TimeLeft({ until }: { until: number }) {
  const t = useT();
  const time = leftWords(until - useNow());
  return (
    <span className={styles.left}>{t('ai.import.timeLeft', { time })}</span>
  );
}

function Files({ files }: { files: Of<'asking'>['ask']['files'] }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  // One or two more are shown rather than hidden behind a button.
  const cut = !all && files.length > FIRST_FILES + 2;
  const groups = fileGroups(files);
  const shown = cut ? fileGroups(files, FIRST_FILES) : groups;
  const more = {
    count: countWords(files.length - FIRST_FILES, t),
    folders: String(groups.length - shown.length),
  };
  return (
    <div>
      <span className={styles.muted}>
        {t('ai.import.files', { count: countWords(files.length, t) })}
      </span>
      {groups.length > 1 ? (
        <span className={styles.care}>
          {t('ai.import.folders', { count: String(groups.length) })}
        </span>
      ) : null}
      {/* It may scroll: by the keyboard too. */}
      <ul ref={list} className={styles.files} tabIndex={0}>
        {shown.map(({ folder, names }) => (
          <li key={folder}>
            <bdi className={styles.folder} title={folder}>
              <span aria-hidden="true">📁 </span>
              {shortFolder(folder)}
            </bdi>
            {names.map((name, i) => (
              <bdi key={i} className={styles.name}>
                {name}
              </bdi>
            ))}
          </li>
        ))}
      </ul>
      {cut ? (
        <button
          type="button"
          className={styles.more}
          onClick={() => {
            // This button goes away: the keyboard goes on in the list.
            list.current?.focus({ preventScroll: true });
            setAll(true);
          }}
        >
          {groups.length > shown.length
            ? t('ai.import.moreFolders', more)
            : t('ai.import.more', more)}
        </button>
      ) : null}
    </div>
  );
}

function Asking({
  state,
  open,
  onAllow,
  onRefuse,
}: {
  state: Of<'asking'>;
  /** The song is open now. */
  open: boolean;
  onAllow(): void;
  onRefuse(): void;
}) {
  const t = useT();
  const id = useId();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), ALLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  const { ask } = state;
  const count = countWords(ask.files.length, t);
  const song = ask.songTitle || t('workspace.untitledSong');
  return (
    <section
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-means`}
      className={`${styles.card} ${styles.asking}`}
      data-testid="ai-import-ask"
    >
      <div className={styles.head}>
        <span className={styles.tag}>{t('ai.import.tag')}</span>
        <TimeLeft until={state.until} />
      </div>
      <h2 id={`${id}-title`} className={styles.title}>
        {t('ai.import.title', { client: ask.client, count })}
      </h2>
      <p className={styles.small}>{t('ai.import.unverified')}</p>
      <dl className={styles.facts}>
        <dt>{t('ai.import.song')}</dt>
        <dd>{open ? song : t('ai.import.songClosed', { title: song })}</dd>
        <dt>{t('ai.import.draft')}</dt>
        <dd>{t('ai.import.draftOf', { title: ask.title })}</dd>
        <dt>{t('ai.import.place')}</dt>
        <dd>{placeWords(state, t)}</dd>
        <dt>{t('ai.import.track')}</dt>
        <dd>{trackWords(state, t)}</dd>
      </dl>
      {/* Drawn over the buttons; by the keyboard 「断る」 comes first. */}
      <div className={styles.buttons}>
        <button type="button" onClick={onRefuse}>
          {t('ai.import.refuse')}
        </button>
        <button
          type="button"
          className={styles.primary}
          disabled={!ready}
          onClick={onAllow}
        >
          {t('ai.import.allow', { count })}
        </button>
      </div>
      <div className={styles.details}>
        <Files files={ask.files} />
        <p id={`${id}-means`} className={styles.means}>
          {t('ai.import.means')}
          <strong>{t('ai.import.meansShared')}</strong>
          {t('ai.import.meansDraft')}
        </p>
      </div>
    </section>
  );
}

function Head({ client }: { client: string }) {
  const t = useT();
  return (
    <div className={styles.head}>
      <span className={styles.from}>{t('ai.import.from', { client })}</span>
    </div>
  );
}

function Reading({
  state: { phase, ask, files },
  onCancel,
}: {
  state: Of<'reading' | 'writing'>;
  onCancel(): void;
}) {
  const t = useT();
  const id = useId();
  const parts = files.map((f) =>
    f.state === 'waiting' ? 0 : f.state === 'reading' ? f.progress : 1,
  );
  const done = parts.reduce((a, b) => a + b, 0) / Math.max(1, parts.length);
  const at = parts.findIndex((p) => p < 1);
  const song = ask.songTitle || t('workspace.untitledSong');
  return (
    <section
      aria-labelledby={`${id}-title`}
      className={`${styles.card} ${styles.reading}`}
      data-testid="ai-import-reading"
    >
      <Head client={ask.client} />
      <h2 id={`${id}-title`} className={styles.title}>
        {t('ai.import.reading')}
      </h2>
      <div className={styles.bar} aria-hidden="true">
        <span style={{ width: `${Math.round(done * 100)}%` }} />
      </div>
      <p className={styles.muted}>
        {at < 0
          ? t('ai.import.readingSong', { song, title: ask.title })
          : t('ai.import.readingFile', {
              file: files[at].name,
              n: String(at + 1),
              count: String(files.length),
              song,
              title: ask.title,
            })}
      </p>
      <div className={styles.end}>
        <button type="button" disabled={phase === 'writing'} onClick={onCancel}>
          {t('ai.import.stop')}
        </button>
      </div>
    </section>
  );
}

function Results({ files }: { files: Of<'done'>['files'] }) {
  const t = useT();
  const order = [...files].sort(
    (a, b) => Number(a.reason === null) - Number(b.reason === null),
  );
  return (
    <ul className={styles.results} tabIndex={0}>
      {order.map((f, i) => (
        <li key={i}>
          <span
            className={f.reason === null ? styles.good : styles.bad}
            aria-hidden="true"
          >
            {f.reason === null ? '✓' : '×'}
          </span>
          <bdi className={styles.name}>{f.name}</bdi>
          <span className={styles.muted}>{resultWords(f, t)}</span>
        </li>
      ))}
    </ul>
  );
}

function Ended({
  state,
  locked,
  onClose,
  onOpenInbox,
}: {
  state: Of<'done' | 'failed'>;
  /** A take is being recorded: the song stays. */
  locked: boolean;
  onClose(): void;
  onOpenInbox(): void;
}) {
  const t = useT();
  const id = useId();
  const { ask, files } = state;
  const count = files.filter((f) => f.reason === null).length;
  const failed = state.phase === 'failed';
  const partly = !failed && count < files.length;
  const params = {
    title: ask.title,
    count: String(count),
    all: countWords(files.length, t),
    in: countWords(count, t),
  };
  return (
    <section
      aria-labelledby={`${id}-title`}
      className={[
        styles.card,
        failed ? styles.failed : partly ? styles.partly : styles.done,
      ].join(' ')}
      data-testid="ai-import-result"
    >
      <Head client={ask.client} />
      <h2 id={`${id}-title`} className={styles.title}>
        {t(headingOf(state))}
      </h2>
      <p>
        {failed
          ? state.cause === 'files'
            ? t('ai.import.failed.untouched')
            : t('ai.import.failed.songSame')
          : partly
            ? t('ai.import.partly.text', params)
            : ask.track === null
              ? t('ai.import.done.tracks', params)
              : t('ai.import.done.text', params)}
      </p>
      {failed && causeWords(state, t) ? (
        <p className={styles.cause}>{causeWords(state, t)}</p>
      ) : null}
      {partly || (failed && state.cause === 'files') ? (
        <Results files={files} />
      ) : null}
      {files.some((f) => f.damage) ? (
        <p className={styles.small}>{t('ai.import.damagedNote')}</p>
      ) : null}
      <div className={styles.end}>
        <button type="button" onClick={onClose}>
          {t('ai.import.close')}
        </button>
        {failed ? null : (
          <button
            type="button"
            className={styles.primary}
            disabled={locked}
            title={locked ? t('ai.import.locked') : undefined}
            onClick={onOpenInbox}
          >
            {t('ai.import.openInbox')}
          </button>
        )}
      </div>
    </section>
  );
}

function headingOf(state: Of<'done' | 'failed'>): MessageKey {
  if (state.phase === 'failed') return 'ai.import.failed';
  return state.files.some((f) => f.reason !== null)
    ? 'ai.import.partly'
    : 'ai.import.done';
}

/** What is read out: the card does not take the focus to be noticed. */
function useSaid(ai: AiImport | null): string {
  const t = useT();
  const state = ai?.state;
  switch (state?.phase) {
    case 'asking':
      return t('ai.import.title', {
        client: state.ask.client,
        count: countWords(state.ask.files.length, t),
      });
    case 'done':
    case 'failed':
      return t(headingOf(state));
    default:
      return '';
  }
}

export function AiImportCard({
  ai,
  shown,
  focus,
  openSong,
  locked,
  onOpenInbox,
}: {
  ai: AiImport | null;
  /** false = only the label shows (session mode, a take). */
  shown: boolean;
  /** Opened by its label: the keyboard goes on in it. */
  focus: boolean;
  openSong: string | null;
  locked: boolean;
  onOpenInbox(song: string): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const said = useSaid(ai);
  const state = ai?.state;
  const visible = shown && state !== undefined && state.phase !== 'expired';
  const take = () => root.current?.focus({ preventScroll: true });
  useEffect(() => {
    if (visible && focus) take();
  }, [visible, focus]);
  // Its buttons change with the phase: the keyboard stays in the card when
  // it was there (looked at before the change is drawn).
  const inside = useRef(false);
  const imports = ai?.imports;
  useEffect(
    () =>
      imports?.subscribe(() => {
        inside.current =
          root.current?.contains(document.activeElement) ?? false;
      }),
    [imports],
  );
  const phase = state?.phase;
  useEffect(() => {
    const was = inside.current;
    // For this change only: the next question finds the person elsewhere.
    inside.current = false;
    if (!was) return;
    const at = document.activeElement;
    if (!root.current?.contains(at) || at?.matches(':disabled')) take();
  }, [phase]);
  const id = state?.ask.id ?? 0;
  return (
    <>
      <p role="status" className={styles.live} data-testid="ai-import-live">
        {said}
      </p>
      {ai && visible ? (
        <div ref={root} tabIndex={-1} className={styles.place}>
          {ai.state.phase === 'asking' ? (
            <Asking
              key={id}
              state={ai.state}
              open={ai.state.ask.song === openSong}
              onAllow={() => void ai.imports.allow(id)}
              onRefuse={() => void ai.imports.refuse(id)}
            />
          ) : ai.state.phase === 'expired' ? null : ai.state.phase === 'done' ||
            ai.state.phase === 'failed' ? (
            <Ended
              state={ai.state}
              locked={locked}
              onClose={ai.imports.close}
              onOpenInbox={() => {
                const { song } = ai.state.ask;
                ai.imports.close();
                onOpenInbox(song);
              }}
            />
          ) : (
            <Reading
              key={id}
              state={ai.state}
              onCancel={() => void ai.imports.cancel(id)}
            />
          )}
        </div>
      ) : null}
    </>
  );
}

function LastMinute({ until }: { until: number }) {
  const t = useT();
  const left = until - useNow();
  return left < LAST_MS ? (
    <span>{t('ai.import.chip.left', { time: leftWords(left) })}</span>
  ) : null;
}

/**
 * The label in place of the card while a take or a session goes on, and
 * after a question nobody answered.
 */
export function AiImportChip({
  ai,
  quiet,
  open,
  onToggle,
}: {
  ai: AiImport;
  /** Why the card is not shown by itself; null = it is. */
  quiet: 'recording' | 'session' | null;
  open: boolean;
  onToggle(): void;
}) {
  const t = useT();
  const { state, imports } = ai;
  if (state.phase === 'expired')
    return (
      <button
        type="button"
        className={styles.chip}
        title={t('ai.import.chip.dismiss')}
        onClick={imports.close}
      >
        {t('ai.import.chip.expired')}
      </button>
    );
  if (quiet === null) return null;
  return (
    <button
      type="button"
      className={styles.chip}
      aria-expanded={open}
      title={t('ai.import.chip.open')}
      onClick={onToggle}
    >
      {state.phase === 'asking' ? (
        <>
          {t(
            quiet === 'recording'
              ? 'ai.import.chip.recording'
              : 'ai.import.chip.asking',
          )}
          <LastMinute until={state.until} />
        </>
      ) : state.phase === 'reading' || state.phase === 'writing' ? (
        t('ai.import.chip.reading')
      ) : (
        t('ai.import.chip.result')
      )}
    </button>
  );
}
