/**
 * 「書き出し › ミックス・マスター」 (#328, docs/export-design.md; canvas 「ICE
 * デスクトップUI案」 › ExMix…): the song as it sounds in the MIX view into
 * one audio file. One dialog, four contents: the choices with what to know
 * before, how far it is, the result with its levels, what went wrong. The
 * writing goes on when it is closed (`ExportChip` shows it).
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useT } from '../../hooks/useT';
import type { SongExport } from '../../hooks/useSongExport';
import type { InsertEditor } from '../../lib/engine/engine';
import type { InsertState } from '../../lib/engine/inserts';
import type { SongTextSource } from '../../lib/engine/songText';
import type { MessageKey } from '../../lib/i18n/i18n';
import { formatClock } from '../../lib/import/format';
import {
  exportLength,
  exportRequest,
  namedClips,
  readExportSong,
  silentStrips,
  troubledInserts,
  type ExportMix,
  type ExportSong,
} from '../../lib/songExport/exportSong';
import {
  alignedLine,
  bitsLabel,
  clipNames,
  clippedLines,
  contentLine,
  failureLines,
  fileName,
  formatLabel,
  insertLines,
  passedBy,
  rateLabel,
  lufsText,
  riskyLines,
  shortLines,
  signedDb,
  silentLine,
} from '../../lib/songExport/exportWords';
import {
  EXPORT_FORMATS,
  EXPORT_LUFS,
  MAX_LUFS,
  MIN_LUFS,
  levelOf,
  lufsOk,
  shortBy,
  withFormat,
  type ExportFormat,
  type ExportTarget,
  type ExportView,
} from '../../lib/songExport/songExport';
import { Dialog } from '../Dialog/Dialog';
import styles from './SongExport.module.css';

/** What can be exported (the canvas' left side); the others come later. */
const KINDS: readonly { label: MessageKey; here?: boolean }[] = [
  { label: 'export.kind.web' },
  { label: 'export.kind.stems' },
  { label: 'export.kind.mix', here: true },
  { label: 'export.kind.midi' },
  { label: 'export.kind.bandsheet' },
];

const FORMATS: readonly ExportFormat[] = ['wav', 'flac', 'mp3', 'aac'];

/** The open song, as the frame's engine has it. */
export interface ExportSource {
  songId: string;
  title: string;
  songText: SongTextSource;
  /** The engine project it plays in. */
  project: string;
  mix: ExportMix;
  insertStates: Readonly<Record<string, readonly InsertState[]>>;
  /** The meters' stopped / failed inserts of the project. */
  liveInserts?: Record<string, Record<string, 'failed' | 'stopped'>>;
  /** Clips whose file has not come, and those that cannot be read. */
  waitingClips: readonly string[];
  failedClips: readonly string[];
  /** The plugins and recordings are still being looked at. */
  checking: boolean;
  /** My changes not in the mainline; null = the song has no history here. */
  mine: number | null;
}

export type ExportDialogProps = {
  exports: SongExport;
  /** None = nothing can be begun here (the session mode); only followed. */
  source: ExportSource | null;
  /** A take is being recorded: nothing begins now. */
  recording: boolean;
  /** 「MIX で見る」; `master` = with the master chosen. */
  onOpenMix(master: boolean): void;
  onClose(): void;
};

const nothing = { subscribe: () => () => {}, get: () => null };

export function ExportDialog(props: ExportDialogProps) {
  const t = useT();
  const { exports, source, recording, onOpenMix, onClose } = props;
  const { view } = exports;
  const from = useExportSong(source);
  const [target, setTarget] = useState<ExportTarget | null>(null);
  /** The place was picked here: no need to ask again. */
  const [picked, setPicked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  /** 「やめる」 was pressed here. */
  const [cancelled, setCancelled] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  // Closed while the place was asked for: nothing begins behind it.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const { commands } = exports;
  const songId = source?.songId ?? null;
  const title = source?.title ?? '';
  useEffect(() => {
    if (songId === null) return;
    let gone = false;
    commands.target(songId, title).then(
      (next) => {
        // What was chosen meanwhile stays (the title may still change).
        if (!gone) setTarget((was) => was ?? next);
      },
      (e: unknown) => {
        if (!gone) setProblem(t('export.problem', { message: String(e) }));
      },
    );
    return () => {
      gone = true;
    };
  }, [commands, songId, title, t]);

  const phase = view?.phase ?? 'choose';
  const stage =
    phase === 'writing' || phase === 'finishing' ? 'preparing' : phase;
  // The button pressed goes with its contents.
  const shown = useRef(stage);
  useEffect(() => {
    if (shown.current === stage) return;
    shown.current = stage;
    heading.current?.focus();
  }, [stage]);

  // A button that was off for a while has lost the focus.
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    if (busy) return;
    const button = pressed.current;
    pressed.current = null;
    if (
      document.activeElement === document.body &&
      button instanceof HTMLElement
    )
      button.focus();
  }, [busy]);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    pressed.current = document.activeElement;
    setBusy(true);
    setProblem('');
    try {
      await work();
    } catch (e) {
      setProblem(t('export.problem', { message: String(e) }));
    } finally {
      setBusy(false);
    }
  };
  /** 「名前を付けて保存」; whether a place was chosen. */
  const pick = async () => {
    if (!source || !target) return false;
    const answer = await commands.pick(
      source.songId,
      source.title,
      target.format,
    );
    if (!answer) return false;
    if ('refused' in answer) {
      setPicked(false);
      setProblem(
        t(
          answer.refused === 'syncFolder'
            ? 'export.refused.syncFolder'
            : 'export.refused.exists',
        ),
      );
      return false;
    }
    setTarget((was) => was && { ...was, path: answer.path });
    setPicked(true);
    return true;
  };
  const begin = async (left: InsertEditor[]) => {
    const text = source?.songText.get();
    const now = typeof text === 'string' ? readExportSong(text) : null;
    if (!source || !now || !target || closed.current) return;
    const request = await exportRequest(now, source.mix, {
      song: source.songId,
      project: source.project,
      choice: target,
      skip: left,
    });
    if (closed.current) return;
    await exports.start(request, source.title);
  };
  const go = (ask: boolean, left: InsertEditor[] = []) =>
    act(async () => {
      if (ask && !(await pick())) return;
      await begin(left);
    });
  const close = () => {
    if (phase === 'done' || phase === 'failed')
      void exports.dismiss().catch(() => {});
    onClose();
  };
  const giveUp = () => {
    setCancelled(true);
    void act(async () => {
      await exports.cancel();
      // There is nothing to go back to.
      if (!source) onClose();
    });
  };
  /** The file made stays: where the next one goes is asked again. */
  const another = async () => {
    setPicked(false);
    await exports.dismiss();
  };
  const openMix = (master: boolean) => {
    close();
    onOpenMix(master);
  };
  const reveal = () => act(() => commands.reveal());

  const canBegin = source !== null && from !== null && target !== null;
  const ofThis = view === null || view.song === songId;
  const beginOff =
    !canBegin || busy || recording || (target.align && !lufsOk(target.lufs));

  const said = stageSaid(view, cancelled && exports.gaveUp);

  let content: ReactNode;
  let footer: ReactNode;
  if (!view) {
    const silent = from && source ? silentStrips(from, source.mix) : null;
    const silentCount = silent
      ? silent.strips.length + (silent.master ? 1 : 0)
      : 0;
    const troubled =
      from && source
        ? troubledInserts(
            from,
            source.project,
            source.insertStates,
            source.liveInserts,
          )
        : [];
    const late =
      from && source ? namedClips(from, source.mix, source.waitingClips) : [];
    const broken =
      from && source ? namedClips(from, source.mix, source.failedClips) : [];
    const notices = [silentCount, troubled.length, late.length, broken.length];
    const count = notices.filter((n) => n > 0).length;
    content = (
      <>
        {source && from ? (
          <SongRows source={source} from={from} title={source.title} />
        ) : null}
        {count > 0 && source && from && silent ? (
          <section
            className={styles.warn}
            aria-label={t('export.warn.title')}
            data-testid="export-notices"
          >
            <p className={styles.warnHead}>
              {t('export.warn.head', { count: String(count) })}
            </p>
            <ul>
              {silentCount > 0 ? (
                <Notice
                  mark="M"
                  what={t('export.warn.silent', { count: String(silentCount) })}
                  note={silentLine(silent, from, t)}
                  end={
                    <FootButton
                      label={t('export.warn.openMix')}
                      onClick={() => openMix(false)}
                    />
                  }
                />
              ) : null}
              {troubled.length > 0 ? (
                <Notice
                  mark="P"
                  what={t('export.warn.inserts', {
                    count: String(troubled.length),
                  })}
                  note={insertLines(troubled, from, t)}
                />
              ) : null}
              {late.length > 0 ? (
                <Notice
                  mark="…"
                  what={t('export.warn.late')}
                  note={t('export.warn.late.note', {
                    clips: clipNames(late, t),
                  })}
                />
              ) : null}
              {broken.length > 0 ? (
                <Notice
                  mark="…"
                  what={t('export.warn.broken')}
                  note={t('export.warn.broken.note', {
                    clips: clipNames(broken, t),
                  })}
                />
              ) : null}
            </ul>
          </section>
        ) : null}
        {target ? (
          <Choices
            target={target}
            picked={picked}
            busy={busy}
            onChange={(next) => {
              // The place was given for a file of the other kind.
              if (next.format !== target.format) setPicked(false);
              setTarget(next);
            }}
            onPick={() => void act(async () => void (await pick()))}
          />
        ) : null}
        <p className={styles.kept}>{t('export.kept')}</p>
      </>
    );
    footer = (
      <>
        <span className={styles.footNote}>
          {recording
            ? t('export.recording')
            : cancelled && exports.gaveUp
              ? t('export.gaveUp')
              : source?.checking
                ? t('export.checking')
                : count > 0
                  ? t('export.warn.foot', { count: String(count) })
                  : ''}
        </span>
        <FootButton label={t('export.close')} onClick={close} />
        <FootButton
          label={t(picked ? 'export.begin' : 'export.beginAsk')}
          onClick={() => void go(!picked)}
          primary
          disabled={beginOff}
        />
      </>
    );
  } else if (stage === 'preparing') {
    const name =
      exports.job?.title ?? (ofThis && title ? title : fileName(view.path));
    content = (
      <>
        <dl className={styles.rows}>
          <dt>{t('export.row.song')}</dt>
          <dd>{name}</dd>
          <dt>{t('export.row.file')}</dt>
          <dd className={styles.path}>{view.path}</dd>
        </dl>
        <Progress exports={exports} view={view} />
      </>
    );
    footer = (
      <>
        <span className={styles.footNote}>{t('export.goesOn')}</span>
        <FootButton
          label={t('export.cancel')}
          onClick={giveUp}
          disabled={busy}
        />
        <FootButton label={t('export.close')} onClick={close} />
      </>
    );
  } else if (view.phase === 'done' && view.result) {
    // Something to do at the master.
    const fine = levelOf(view.result) === 'ok' && shortBy(view.result) === 0;
    content = <Result view={view} from={ofThis ? from : null} />;
    footer = (
      <>
        {!fine && ofThis && source ? (
          <FootButton
            label={t('export.openMaster')}
            onClick={() => openMix(true)}
            start
          />
        ) : null}
        {ofThis && source ? (
          <FootButton
            label={t('export.again')}
            onClick={() => void act(another)}
            start={fine}
            disabled={busy}
          />
        ) : null}
        <FootButton
          label={t('export.reveal')}
          onClick={() => void reveal()}
          disabled={busy}
        />
        <FootButton label={t('export.close')} onClick={close} primary />
      </>
    );
  } else {
    const failure = view.failure;
    const at =
      exports.reached !== null && exports.job
        ? exports.reached * exports.job.seconds
        : null;
    const lines = failure
      ? failureLines(failure, at, ofThis ? from : null, t)
      : null;
    const place =
      failure?.reason === 'full' || failure?.reason === 'cannotWrite';
    const insert = failure?.reason === 'plugin' ? failure.insert : null;
    // Again as it was, without the plugins it already passed by.
    const skip = exports.job?.skip ?? [];
    content = (
      <>
        <div role="alert" className={`${styles.box} ${styles.bad}`}>
          <strong>{t('export.fail.title')}</strong>
          <span>{lines?.what}</span>
          <span className={styles.muted}>{lines?.help}</span>
        </div>
        <dl className={styles.rows}>
          <dt>{t('export.row.file')}</dt>
          <dd className={styles.path}>{view.path}</dd>
        </dl>
      </>
    );
    footer = (
      <>
        {ofThis && source ? (
          <>
            {place ? (
              <FootButton
                label={t('export.elsewhere')}
                onClick={() => void go(true, skip)}
                start
                disabled={beginOff}
              />
            ) : (
              <FootButton
                label={t('export.again')}
                onClick={() => void act(exports.dismiss)}
                start
                disabled={busy}
              />
            )}
            {insert ? (
              <FootButton
                label={t('export.without', { plugin: lines?.plugin ?? '' })}
                onClick={() => void go(false, [...skip, insert])}
                disabled={beginOff}
              />
            ) : null}
          </>
        ) : null}
        <FootButton
          label={t('export.close')}
          onClick={close}
          primary={!(ofThis && source)}
        />
        {ofThis && source ? (
          <FootButton
            label={t('export.retry')}
            onClick={() => void go(false, skip)}
            primary
            disabled={beginOff}
          />
        ) : null}
      </>
    );
  }

  return (
    <Dialog
      open
      frame
      onClose={close}
      title={t('export.title')}
      initialFocusRef={heading}
    >
      <nav className={styles.nav} aria-label={t('export.kinds')}>
        <p className={styles.navTitle}>{t('export.nav')}</p>
        <ul>
          {KINDS.map((k) => (
            <li key={k.label}>
              <button
                type="button"
                disabled={!k.here}
                aria-current={k.here ? 'true' : undefined}
              >
                {t(k.label)}
                {k.here ? null : <small>{t('export.later')}</small>}
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className={styles.main} data-testid="export" data-stage={stage}>
        <p role="status" className={styles.srOnly} data-testid="export-live">
          {said ? t(said) : ''}
        </p>
        <div className={styles.head}>
          <h2 ref={heading} tabIndex={-1}>
            {t('export.heading')}
          </h2>
          <p className={styles.muted}>{t('export.lead')}</p>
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

/** The open song, read again whenever its text changes. */
function useExportSong(source: ExportSource | null): ExportSong | null {
  const store = source?.songText ?? nothing;
  const text = useSyncExternalStore<string | null>(store.subscribe, store.get);
  const has = source !== null;
  return useMemo(
    () => (has && typeof text === 'string' ? readExportSong(text) : null),
    [has, text],
  );
}

function FootButton({
  label,
  onClick,
  primary = false,
  start = false,
  disabled = false,
}: {
  label: string;
  onClick(): void;
  primary?: boolean;
  /** At the left end. */
  start?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={[
        styles.button,
        primary ? styles.primary : '',
        start ? styles.start : '',
      ].join(' ')}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

function SongRows({
  source,
  from,
  title,
}: {
  source: ExportSource;
  from: ExportSong;
  title: string;
}) {
  const t = useT();
  const { seconds, until } = exportLength(from, source.mix);
  return (
    <dl className={styles.rows}>
      <dt>{t('export.row.song')}</dt>
      <dd>
        {title}
        <span className={`${styles.muted} ${styles.length}`}>
          {t(until === 'clip' ? 'export.length.clip' : 'export.length.chart', {
            time: formatClock(seconds),
          })}
        </span>
      </dd>
      <dt>{t('export.row.version')}</dt>
      <dd>
        {source.mine === null
          ? t('export.version.here')
          : t('export.version.mainline')}
        {source.mine ? (
          <span className={styles.mine}>
            {t('export.version.mine', { count: String(source.mine) })}
          </span>
        ) : null}
      </dd>
    </dl>
  );
}

function Notice({
  mark,
  what,
  note,
  end,
}: {
  mark: string;
  what: string;
  note: string;
  end?: ReactNode;
}) {
  return (
    <li>
      <span className={styles.mark} aria-hidden="true">
        {mark}
      </span>
      <span className={styles.notice}>
        <strong>{what}</strong>
        <span className={styles.muted}>{note}</span>
      </span>
      {end}
    </li>
  );
}

function Choices({
  target,
  picked,
  busy,
  onChange,
  onPick,
}: {
  target: ExportTarget;
  picked: boolean;
  busy: boolean;
  onChange(next: ExportTarget): void;
  onPick(): void;
}) {
  const t = useT();
  const id = useId();
  const radio = (
    name: string,
    label: string,
    checked: boolean,
    choose: () => void,
  ) => (
    <label key={label} className={styles.radio}>
      <input
        type="radio"
        name={`${id}-${name}`}
        checked={checked}
        disabled={busy}
        onChange={choose}
      />
      {label}
    </label>
  );
  const group = (label: string, radios: ReactNode) => (
    <div role="radiogroup" aria-label={label} className={styles.group}>
      <span className={styles.groupName} aria-hidden="true">
        {label}
      </span>
      <div className={styles.radios}>{radios}</div>
    </div>
  );
  const offers = EXPORT_FORMATS[target.format];
  return (
    <div className={styles.choices}>
      {group(
        t('export.format'),
        FORMATS.map((format) =>
          radio(
            'format',
            formatLabel(format, t),
            target.format === format,
            () => onChange(withFormat(target, format)),
          ),
        ),
      )}
      {offers.bits
        ? group(
            t('export.bits'),
            offers.bits.map((bits) =>
              radio('bits', bitsLabel(bits, t), target.bits === bits, () =>
                onChange({ ...target, bits }),
              ),
            ),
          )
        : null}
      {offers.kbps
        ? group(
            t('export.kbps'),
            offers.kbps.map((kbps) =>
              radio(
                'kbps',
                t('export.kbps.value', { kbps: String(kbps) }),
                target.kbps === kbps,
                () => onChange({ ...target, kbps }),
              ),
            ),
          )
        : null}
      {group(
        t('export.rate'),
        offers.rates.map((rate) =>
          radio('rate', rateLabel(rate), target.rate === rate, () =>
            onChange({ ...target, rate }),
          ),
        ),
      )}
      {group(
        t('export.level'),
        <>
          {radio('level', t('export.level.asIs'), !target.align, () =>
            onChange({ ...target, align: false }),
          )}
          {radio('level', t('export.level.align'), target.align, () =>
            onChange({ ...target, align: true }),
          )}
        </>,
      )}
      {target.align ? (
        <Lufs
          lufs={target.lufs}
          busy={busy}
          onChange={(lufs) => onChange({ ...target, lufs })}
        />
      ) : null}
      <div className={styles.group}>
        <span className={styles.groupName}>{t('export.row.place')}</span>
        <div className={styles.place}>
          <span className={styles.placeLine}>
            <span
              className={`${styles.path} ${styles.pathBox}`}
              data-testid="export-path"
            >
              {target.path}
            </span>
            <button
              type="button"
              className={styles.button}
              disabled={busy}
              onClick={onPick}
            >
              {t('export.pick')}
            </button>
          </span>
          <span className={styles.muted}>
            {t(picked ? 'export.place.picked' : 'export.place.asks')}
          </span>
        </div>
      </div>
    </div>
  );
}

/** The target loudness: one of the usual ones, or a number typed. */
function Lufs({
  lufs,
  busy,
  onChange,
}: {
  lufs: number;
  busy: boolean;
  /** NaN = what is typed is no number yet. */
  onChange(lufs: number): void;
}) {
  const t = useT();
  const id = useId();
  const [typed, setTyped] = useState<string | null>(
    EXPORT_LUFS.includes(lufs) ? null : Number.isNaN(lufs) ? '' : String(lufs),
  );
  const wrong = !lufsOk(lufs);
  const NAMES: Record<number, MessageKey> = {
    [-14]: 'export.level.streaming',
    [-9]: 'export.level.loud',
  };
  return (
    <div className={styles.group}>
      <span />
      <div className={styles.lufs}>
        <span className={styles.lufsLine}>
          <label>
            {t('export.level.target')}
            <select
              value={typed === null ? lufs : 'typed'}
              disabled={busy}
              onChange={(e) => {
                const typing = e.target.value === 'typed';
                setTyped(typing ? String(lufs) : null);
                if (!typing) onChange(Number(e.target.value));
              }}
            >
              {EXPORT_LUFS.map((v) => (
                <option key={v} value={v}>
                  {t(NAMES[v] ?? 'export.level.lufs', { lufs: lufsText(v) })}
                </option>
              ))}
              <option value="typed">{t('export.level.typed')}</option>
            </select>
          </label>
          {typed === null ? null : (
            <label>
              <input
                type="number"
                aria-label={t('export.level.number')}
                aria-invalid={wrong}
                aria-describedby={wrong ? `${id}-wrong` : undefined}
                min={MIN_LUFS}
                max={MAX_LUFS}
                step="any"
                value={typed}
                disabled={busy}
                onChange={(e) => {
                  setTyped(e.target.value);
                  onChange(
                    e.target.value === '' ? NaN : Number(e.target.value),
                  );
                }}
              />
              LUFS
            </label>
          )}
        </span>
        {wrong ? (
          <span id={`${id}-wrong`} className={styles.wrong}>
            {t('export.level.wrong', {
              min: lufsText(MIN_LUFS),
              max: lufsText(MAX_LUFS),
            })}
          </span>
        ) : null}
        <span className={styles.muted}>{t('export.level.note')}</span>
      </div>
    </div>
  );
}

const phaseLabel = (view: ExportView): MessageKey =>
  view.phase === 'preparing'
    ? 'export.progress.preparing'
    : view.phase === 'finishing'
      ? 'export.progress.finishing'
      : 'export.progress.writing';

/** What the one live region says; the red boxes are alerts of their own. */
function stageSaid(
  view: ExportView | null,
  cancelled: boolean,
): MessageKey | null {
  if (!view) return cancelled ? 'export.gaveUp' : null;
  if (view.phase === 'failed') return null;
  if (view.phase !== 'done') return phaseLabel(view);
  const level = view.result ? levelOf(view.result) : 'ok';
  if (level === 'clipped') return null;
  if (level === 'risky') return 'export.risky.title';
  return view.result && shortBy(view.result) > 0
    ? 'export.short.title'
    : 'export.said.done';
}

function Progress({
  exports,
  view,
}: {
  exports: SongExport;
  view: ExportView;
}) {
  const t = useT();
  const steps: { label: MessageKey; phase: ExportView['phase'] }[] = [
    { label: 'export.step.prepare', phase: 'preparing' },
    { label: 'export.step.write', phase: 'writing' },
    { label: 'export.step.finish', phase: 'finishing' },
  ];
  const now = steps.findIndex((s) => s.phase === view.phase);
  const { job, remaining } = exports;
  const percent = Math.round(view.progress * 100);
  const detail =
    view.phase === 'preparing'
      ? t('export.progress.loading', {
          plugins: String(view.plugins),
          clips: String(view.clips),
        })
      : view.phase === 'finishing'
        ? ''
        : [
            job
              ? `${formatClock(view.progress * job.seconds)} / ${formatClock(job.seconds)}`
              : `${percent}%`,
            remaining === null
              ? ''
              : t('export.progress.left', {
                  seconds: String(Math.max(1, Math.ceil(remaining))),
                }),
          ]
            .filter(Boolean)
            .join(' · ');
  const said = t(phaseLabel(view));
  return (
    <section
      className={styles.progress}
      aria-label={t('export.progress')}
      data-testid="export-progress"
    >
      <p>
        <strong>{said}</strong>
        <span className={styles.detail}>{detail}</span>
      </p>
      <div
        className={styles.bar}
        role="progressbar"
        aria-label={said}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={view.phase === 'preparing' ? undefined : percent}
      >
        <div
          className={view.phase === 'preparing' ? styles.unknown : undefined}
          style={
            view.phase === 'preparing' ? undefined : { width: `${percent}%` }
          }
        />
      </div>
      <ol>
        {steps.map((s, i) => (
          <li
            key={s.phase}
            className={
              i < now ? styles.stepDone : i === now ? styles.stepNow : ''
            }
            aria-current={i === now ? 'step' : undefined}
          >
            <span aria-hidden="true">
              {i < now ? '✓' : i === now ? '●' : '○'}
            </span>
            {t(s.label)}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Result({ view, from }: { view: ExportView; from: ExportSong | null }) {
  const t = useT();
  const result = view.result!;
  const level = levelOf(result);
  const clipped = level === 'clipped' ? clippedLines(result, t) : null;
  const risky = level === 'risky' ? riskyLines(result, t) : null;
  const short =
    level === 'ok' && shortBy(result) > 0 ? shortLines(result, t) : null;
  const aligned = alignedLine(result, t);
  const passed = passedBy(view.notes.inserts, result);
  const silent = view.notes.clips;
  const tone =
    level === 'clipped' ? styles.red : level === 'risky' ? styles.yellow : '';
  const tile = (label: string, value: string, unit: string, color = '') => (
    <div className={styles.tile}>
      <dt>{label}</dt>
      <dd>
        <span className={`${styles.value} ${color}`}>{value}</span>
        <span className={styles.muted}>{unit}</span>
      </dd>
    </div>
  );
  // What was written: whole numbers end at 0 dBFS (an MP3 or AAC file is
  // made from them).
  const sample = level === 'clipped' ? 0 : result.samplePeak;
  return (
    <>
      {clipped ? (
        <div role="alert" className={`${styles.box} ${styles.bad}`}>
          <strong>{t('export.clipped.title')}</strong>
          <span>{clipped.what}</span>
          <span>{clipped.help}</span>
        </div>
      ) : risky ? (
        <div className={`${styles.box} ${styles.care}`}>
          <strong>{t('export.risky.title')}</strong>
          <span>{risky.what}</span>
          <span>{risky.help}</span>
        </div>
      ) : short ? (
        <div className={`${styles.box} ${styles.care}`}>
          <strong>{t('export.short.title')}</strong>
          <span>{short.what}</span>
          <span>{short.help}</span>
        </div>
      ) : (
        <div className={`${styles.box} ${styles.good}`}>
          <strong>
            {t('export.done', {
              seconds: String(Math.max(1, Math.round(view.elapsedMs / 1000))),
            })}
          </strong>
        </div>
      )}
      <dl className={styles.rows}>
        <dt>{t('export.row.file')}</dt>
        <dd className={styles.path}>{view.path}</dd>
        <dt>{t('export.row.content')}</dt>
        <dd>{contentLine(result, t)}</dd>
        {aligned ? (
          <>
            <dt>{t('export.level')}</dt>
            <dd>{aligned}</dd>
          </>
        ) : null}
      </dl>
      <dl className={styles.tiles} data-testid="export-levels">
        {tile(t('export.loudness'), signedLufs(result.loudness), 'LUFS')}
        {tile(
          t('export.truePeak'),
          signedDb(result.truePeak),
          t('export.truePeak.unit'),
          tone || styles.green,
        )}
        {tile(
          t('export.samplePeak'),
          signedDb(sample),
          'dBFS',
          level === 'clipped' ? styles.red : '',
        )}
      </dl>
      {passed.length > 0 || silent.length > 0 || result.latencyCapped ? (
        <section
          className={styles.warn}
          aria-label={t('export.left.title')}
          data-testid="export-left"
        >
          <ul>
            {passed.length > 0 ? (
              <Notice
                mark="P"
                what={t('export.left.inserts', {
                  count: String(passed.length),
                })}
                note={insertLines(passed, from, t)}
              />
            ) : null}
            {silent.length > 0 ? (
              <Notice
                mark="…"
                what={t('export.left.clips', { count: String(silent.length) })}
                note={silent.map((c) => c.id).join(t('export.warn.join'))}
              />
            ) : null}
            {result.latencyCapped ? (
              <Notice
                mark="P"
                what={t('export.left.latency')}
                note={t('export.left.latency.note')}
              />
            ) : null}
          </ul>
        </section>
      ) : null}
    </>
  );
}

const signedLufs = (v: number | null) =>
  v === null ? '—' : v.toFixed(1).replace('-', '−');
