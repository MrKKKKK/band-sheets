/**
 * 「書き出し › ミックス・マスター」 and 「ステム」 (#328, docs/export-design.md;
 * canvas 「ICE デスクトップUI案」 › ExMix…, ExStem…): the song as it sounds in
 * the MIX view into one audio file, or each channel into its own. One dialog, four contents: the choices with what to know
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
  stemRows,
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
  rateLabel,
  lufsText,
  riskyLines,
  shortLines,
  signedDb,
  silentLine,
  stemName,
  stripName,
} from '../../lib/songExport/exportWords';
import {
  DEFAULT_LUFS,
  EXPORT_FORMATS,
  EXPORT_LUFS,
  MAX_LUFS,
  MIN_LUFS,
  clippedStems,
  levelOf,
  levelOfView,
  lufsOk,
  shortBy,
  withFormat,
  type ExportFormat,
  type ExportStems,
  type ExportTarget,
  type ExportView,
  type StemsTarget,
} from '../../lib/songExport/songExport';
import { Dialog } from '../Dialog/Dialog';
import { FootButton, LeftOut, Notice } from './ExportParts';
import { radios } from './radios';
import { StemChoices, StemResult } from './Stems';
import styles from './SongExport.module.css';

/** What can be exported (the canvas' left side); the others come later. */
type Kind = 'stems' | 'mix';
const KINDS: readonly { label: MessageKey; kind?: Kind }[] = [
  { label: 'export.kind.web' },
  { label: 'export.kind.stems', kind: 'stems' },
  { label: 'export.kind.mix', kind: 'mix' },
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
  const [chosenKind, setKind] = useState<Kind>(
    view && view.stems > 0 ? 'stems' : 'mix',
  );
  const kind: Kind = view ? (view.stems > 0 ? 'stems' : 'mix') : chosenKind;
  const [stems, setStems] = useState<StemsTarget | null>(null);
  const [stemsPicked, setStemsPicked] = useState(false);
  /** The folder that is there to write into; counts while it is the last. */
  const [over, setOver] = useState<string | null>(null);
  const overwrite = over !== null && over === stems?.last;
  /** The channels not to write, by their strips' keys. */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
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

  const folder = t('export.stems.folder', { title });
  const choosing = view === null;
  // Again after each run: its folder is there then.
  useEffect(() => {
    if (songId === null || kind !== 'stems') return;
    let gone = false;
    commands.stemsTarget(songId, folder).then(
      (next) => {
        if (gone) return;
        setStems((was) =>
          was ? { ...was, path: next.path, last: next.last } : next,
        );
      },
      (e: unknown) => {
        if (!gone) setProblem(t('export.problem', { message: String(e) }));
      },
    );
    return () => {
      gone = true;
    };
  }, [commands, songId, folder, kind, choosing, t]);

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
  const refused = (why: 'syncFolder' | 'exists') =>
    setProblem(
      t(
        why === 'syncFolder'
          ? 'export.refused.syncFolder'
          : 'export.refused.exists',
      ),
    );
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
      refused(answer.refused);
      return false;
    }
    setTarget((was) => was && { ...was, path: answer.path });
    setPicked(true);
    // One place for both.
    setStemsPicked(false);
    setOver(null);
    return true;
  };
  /** Where the stems' folder is made; always a new one. */
  const pickStems = async () => {
    if (!source) return false;
    const answer = await commands.pickStems(source.songId, folder);
    if (!answer) return false;
    if ('refused' in answer) {
      setStemsPicked(false);
      refused(answer.refused);
      return false;
    }
    setStems((was) => was && { ...was, ...answer });
    setOver(null);
    setStemsPicked(true);
    const mix = await commands.target(source.songId, source.title);
    setTarget(
      (was) => was && { ...was, path: withFormat(mix, was.format).path },
    );
    setPicked(false);
    return true;
  };
  /** The song as it is now. */
  const readNow = () => {
    const text = source?.songText.get();
    return typeof text === 'string' ? readExportSong(text) : null;
  };
  const begin = async (skip: InsertEditor[]) => {
    const now = readNow();
    if (!source || !now || !target || closed.current) return;
    const request = await exportRequest(now, source.mix, {
      song: source.songId,
      project: source.project,
      choice: target,
      skip,
    });
    if (closed.current) return;
    await exports.start(request, source.title);
  };
  /** `last` = the run it is again: its channels, whatever is ticked here. */
  const beginStems = async (
    skip: InsertEditor[],
    into: string | null,
    last: Pick<ExportStems, 'channels'> | null = null,
    to = stems,
  ) => {
    const now = readNow();
    if (!source || !now || !to || closed.current) return;
    const again =
      last && new Set(last.channels.map((c) => `${c.kind}:${c.id}`));
    const channels = stemRows(now, source.mix)
      .filter(({ silent, strip }) =>
        silent ? false : again ? again.has(strip.key) : !left.has(strip.key),
      )
      .map(({ strip, number }) => ({
        strip,
        name: stemName(number, stripName(strip, now, t)),
      }));
    if (channels.length === 0) {
      setProblem(t('export.stems.none'));
      return;
    }
    const { format, bits, rate } = to;
    const request = await exportRequest(now, source.mix, {
      song: source.songId,
      project: source.project,
      choice: {
        format,
        bits,
        rate,
        kbps: 320,
        align: false,
        lufs: DEFAULT_LUFS,
      },
      skip,
      stems: { folder, overwrite: into, channels },
    });
    if (closed.current) return;
    await exports.start(request, source.title);
  };
  const go = (ask: boolean, skip: InsertEditor[] = []) =>
    act(async () => {
      if (kind === 'mix') {
        if (ask && !(await pick())) return;
        await begin(skip);
        return;
      }
      if (ask && !(await pickStems())) return;
      const last = view ? (exports.job?.stems ?? null) : null;
      const into = last ? last.overwrite : overwrite ? over : null;
      await beginStems(skip, ask ? null : into, last);
    });
  /**
   * The same stems again, in 32 bits (nothing is cut off there): into a new
   * folder.
   */
  const inFloat = () =>
    act(async () => {
      const was = view?.stemsResult;
      if (!stems || !was) return;
      const rate = EXPORT_FORMATS.wav.rates.find((r) => r === was.rate);
      const to: StemsTarget = {
        ...stems,
        format: 'wav',
        bits: 32,
        rate: rate ?? stems.rate,
      };
      setStems(to);
      setOver(null);
      const channels = was.stems.map((s) => ({ ...s, name: s.file }));
      await beginStems(exports.job?.skip ?? [], null, { channels }, to);
    });
  const close = () => {
    if (phase === 'done' || phase === 'failed')
      void exports.dismiss().catch(() => {});
    onClose();
  };
  const ofThis = view === null || view.song === songId;
  /** Back to the choices the run was begun with, also after a reopening. */
  const keepChoices = () => {
    setKind(kind);
    const wrote = view?.stemsResult?.stems ?? exports.job?.stems?.channels;
    const now = readNow();
    if (!ofThis || kind !== 'stems' || !wrote || !source || !now) return;
    const keys = new Set(wrote.map((c) => `${c.kind}:${c.id}`));
    setLeft(
      new Set(
        stemRows(now, source.mix)
          .filter((row) => !row.silent && !keys.has(row.strip.key))
          .map((row) => row.strip.key),
      ),
    );
  };
  const giveUp = () => {
    keepChoices();
    setCancelled(true);
    void act(async () => {
      await exports.cancel();
      // There is nothing to go back to.
      if (!source) onClose();
    });
  };
  /** The file made stays: where the next one goes is asked again. */
  const another = async (next: Kind = kind) => {
    keepChoices();
    setKind(next);
    setPicked(false);
    setStemsPicked(false);
    setOver(null);
    await exports.dismiss();
  };
  const openMix = (master: boolean) => {
    close();
    onOpenMix(master);
  };
  const reveal = () => act(() => commands.reveal());

  const canBegin =
    source !== null &&
    from !== null &&
    (kind === 'mix' ? target : stems) !== null;
  const beginOff =
    !canBegin ||
    busy ||
    recording ||
    (kind === 'mix' && target !== null && target.align && !lufsOk(target.lufs));

  const placeRow: MessageKey =
    kind === 'stems' ? 'export.row.folder' : 'export.row.file';

  const said = stageSaid(view, cancelled && exports.gaveUp);

  let content: ReactNode;
  let footer: ReactNode;
  if (!view) {
    // The stems' own list says which channels are silent.
    const silent =
      from && source && kind === 'mix' ? silentStrips(from, source.mix) : null;
    const rows =
      from && source && kind === 'stems' ? stemRows(from, source.mix) : [];
    const count = rows.filter(
      (row) => !row.silent && !left.has(row.strip.key),
    ).length;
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
          ).filter((i) => kind === 'mix' || i.kind !== 'master')
        : [];
    const late =
      from && source ? namedClips(from, source.mix, source.waitingClips) : [];
    const broken =
      from && source ? namedClips(from, source.mix, source.failedClips) : [];
    const notices = [silentCount, troubled.length, late.length, broken.length];
    const known = notices.filter((n) => n > 0).length;
    const asks = kind === 'stems' ? !stemsPicked && !overwrite : !picked;
    content = (
      <>
        {source && from ? (
          <SongRows source={source} from={from} title={source.title} />
        ) : null}
        {known > 0 && source && from ? (
          <section
            className={styles.warn}
            aria-label={t('export.warn.title')}
            data-testid="export-notices"
          >
            <p className={styles.warnHead}>
              {t('export.warn.head', { count: String(known) })}
            </p>
            <ul>
              {silent && silentCount > 0 ? (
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
        {kind === 'stems' && from && stems ? (
          <StemChoices
            from={from}
            rows={rows}
            left={left}
            target={stems}
            overwrite={overwrite}
            picked={stemsPicked}
            busy={busy}
            onLeft={setLeft}
            onChange={setStems}
            onOverwrite={(on) => setOver(on ? stems.last : null)}
            onPick={() => void act(async () => void (await pickStems()))}
          />
        ) : null}
        {kind === 'mix' && target ? (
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
        <p className={styles.kept}>
          {t(kind === 'stems' ? 'export.stems.kept' : 'export.kept')}
        </p>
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
                : known > 0
                  ? t('export.warn.foot', { count: String(known) })
                  : ''}
        </span>
        <FootButton label={t('export.close')} onClick={close} />
        <FootButton
          label={
            kind === 'stems'
              ? t(asks ? 'export.stems.beginAsk' : 'export.stems.begin', {
                  count: String(count),
                })
              : t(asks ? 'export.beginAsk' : 'export.begin')
          }
          onClick={() => void go(asks)}
          primary
          disabled={beginOff || (kind === 'stems' && count === 0)}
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
          <dt>{t(placeRow)}</dt>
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
            onClick={() => void act(() => another())}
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
  } else if (view.phase === 'done' && view.stemsResult) {
    const cut = clippedStems(view.stemsResult).length > 0;
    content = (
      <StemResult
        view={view}
        result={view.stemsResult}
        from={ofThis ? from : null}
      />
    );
    footer = (
      <>
        {ofThis && source ? (
          <>
            {cut ? (
              <FootButton
                label={t('export.stems.float')}
                onClick={() => void inFloat()}
                start
                disabled={beginOff}
              />
            ) : null}
            <FootButton
              label={t('export.again')}
              onClick={() => void act(() => another())}
              start={!cut}
              disabled={busy}
            />
          </>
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
          <dt>{t(placeRow)}</dt>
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
                onClick={() => void act(() => another())}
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
      title={t(kind === 'stems' ? 'export.stems.heading' : 'export.title')}
      initialFocusRef={heading}
    >
      <nav className={styles.nav} aria-label={t('export.kinds')}>
        <p className={styles.navTitle}>{t('export.nav')}</p>
        <ul>
          {KINDS.map((k) => (
            <li key={k.label}>
              <button
                type="button"
                disabled={
                  !k.kind ||
                  ((busy || stage === 'preparing') && k.kind !== kind)
                }
                aria-current={k.kind === kind ? 'true' : undefined}
                onClick={() => {
                  if (!k.kind || k.kind === kind) return;
                  setKind(k.kind);
                  setProblem('');
                  if (view) void act(() => another(k.kind));
                }}
              >
                {t(k.label)}
                {k.kind ? null : <small>{t('export.later')}</small>}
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
            {t(kind === 'stems' ? 'export.stems.heading' : 'export.heading')}
          </h2>
          <p className={styles.muted}>
            {t(kind === 'stems' ? 'export.stems.lead' : 'export.lead')}
          </p>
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
  const { radio, group } = radios(`${id}-`, busy);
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
  const level = levelOfView(view);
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
      {view.stems > 0 ? (
        <p className={styles.muted}>
          {t('export.stems.together', { count: String(view.stems) })}
        </p>
      ) : null}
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
      <LeftOut view={view} result={result} from={from} />
    </>
  );
}

const signedLufs = (v: number | null) =>
  v === null ? '—' : v.toFixed(1).replace('-', '−');
