/**
 * The MIX view's 「初期バランスをそろえる」 band (D7-4, docs/mix-design.md §1;
 * canvas 「ICE デスクトップUI案」 › Mix): a template, 「測って適用」 (the
 * engine measures each channel, `lib/engine/balance.ts` puts the faders at
 * the template's ratios: one edit, 「元に戻す」 until the text changes
 * otherwise) and 「今の比率をテンプレートに保存」 (measured again, kept on
 * this device under a name).
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useT } from '../../hooks/useT';
import {
  TEMPLATE_NAME_MAX,
  applyBalance,
  balanceChannels,
  balanceGains,
  currentOffsets,
  loadChoice,
  loadTemplates,
  saveChoice,
  saveTemplate,
  type BalanceTemplate,
  type LoudnessMeasured,
} from '../../lib/engine/balance';
import { mixModel } from '../../lib/engine/mixView';
import { songToEngine } from '../../lib/engine/songParts';
import type { SongTextSource } from '../../lib/engine/songText';
import { parseSong } from '../../lib/parseSong';
import type { KeyValueStorage } from '../../lib/storage';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import styles from './MixView.module.css';

export type BalanceBandProps = {
  songText: SongTextSource | null;
  /** The text the view shows (「元に戻す」 lasts while it is the one written). */
  text: string;
  /** Measures the song's channels; none = no engine (the buttons are off). */
  measure?: (() => Promise<LoudnessMeasured>) | null;
  /** A take is being recorded: nothing is measured or written. */
  recording: boolean;
  storage: KeyValueStorage | null;
  /** The open song: a measurement that ends in another song is dropped. */
  songKey: string | null;
  /** Says it in the view's one live region. */
  say(message: string): void;
};

/** `seen` = the view showed `after` once (then `before` is a new change). */
type Undo = { before: string; after: string; seen: boolean };

export function BalanceBand({
  songText,
  text,
  measure = null,
  recording,
  storage,
  songKey,
  say,
}: BalanceBandProps) {
  const t = useT();
  const selectId = useId();
  const [templates, setTemplates] = useState(() => loadTemplates(storage));
  const [choice, setChoice] = useState(() => loadChoice(storage, templates));
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState(false);
  const [result, setResult] = useState('');
  const [undo, setUndo] = useState<Undo | null>(null);
  // Another change of the text ends it (the one written, or the text
  // before it while the view catches up, keep it).
  if (undo && text === undo.after && !undo.seen)
    setUndo({ ...undo, seen: true });
  if (undo && text !== undo.after && (undo.seen || text !== undo.before))
    setUndo(null);
  // The song and the band now, for a measurement that ends later.
  const live = useRef({ songKey, mounted: false });
  useEffect(() => {
    live.current.songKey = songKey;
  }, [songKey]);
  useEffect(() => {
    const now = live.current;
    now.mounted = true;
    return () => {
      now.mounted = false;
    };
  }, []);

  const label = (tpl: BalanceTemplate) =>
    tpl.name ?? t('mix.balance.bandStandard');
  const tell = (message: string) => {
    setResult(message);
    say(message);
  };
  const off = busy || recording || !measure || !songText;

  /** The current text's channels with what the engine measured. */
  const channelsOf = (now: string, measured: LoudnessMeasured) => {
    const song = parseSong(now);
    const engine = songToEngine(song);
    const model = mixModel(song, engine);
    return {
      song,
      model,
      channels: balanceChannels(model.strips, song, engine, measured),
    };
  };
  const unreadable = (measured: LoudnessMeasured) =>
    measured.errors.length > 0
      ? ` ${t('mix.said.balanceUnreadable', { n: String(measured.errors.length) })}`
      : '';

  const run = async (job: (measured: LoudnessMeasured) => void) => {
    if (off || !measure) return;
    const started = songKey;
    setBusy(true);
    setResult(t('mix.balance.measuring'));
    // Gone (another view) or another song: nothing is written or said.
    const stale = () =>
      !live.current.mounted || live.current.songKey !== started;
    try {
      const measured = await measure();
      if (stale()) return;
      job(measured);
    } catch (e) {
      if (!stale()) tell(t('mix.said.balanceFailed', { error: String(e) }));
    } finally {
      if (live.current.mounted) {
        setBusy(false);
        if (live.current.songKey !== started) setResult('');
      }
    }
  };

  const apply = () =>
    run((measured) => {
      if (!songText) return;
      let before = '';
      let after: string | null = null;
      let count = 0;
      const taken = songText.edit((now) => {
        before = now;
        const { song, model, channels } = channelsOf(now, measured);
        count = channels.length;
        if (count === 0) return now;
        after = applyBalance(
          now,
          song,
          model.strips,
          balanceGains(channels, choice.offsets),
        );
        return after ?? now;
      });
      if (!taken) {
        tell(t('arrange.edit.failed'));
        return;
      }
      if (count === 0) {
        tell(t('mix.said.balanceNothing') + unreadable(measured));
        return;
      }
      if (after === null) {
        tell(t('arrange.edit.failed'));
        return;
      }
      if (after !== before) setUndo({ before, after, seen: false });
      tell(
        t('mix.said.balanceApplied', {
          n: String(count),
          template: label(choice),
        }) + unreadable(measured),
      );
    });

  const save = (name: string) => {
    setNaming(false);
    void run((measured) => {
      const { channels } = channelsOf(songText?.get() ?? text, measured);
      if (channels.length === 0) {
        tell(t('mix.said.balanceNothing') + unreadable(measured));
        return;
      }
      const next = saveTemplate(
        storage,
        name,
        currentOffsets(channels, choice.offsets),
      );
      setTemplates(next.templates);
      if (!next.saved) {
        tell(t('mix.said.templateNotSaved'));
        return;
      }
      const saved = next.templates.find((tpl) => tpl.name === name.trim());
      if (saved) {
        setChoice(saved);
        saveChoice(storage, saved.id);
      }
      tell(
        t('mix.said.templateSaved', { name: name.trim() }) +
          unreadable(measured),
      );
    });
  };

  const back = () => {
    if (!undo || !songText) return;
    const { before, after } = undo;
    let ok = false;
    const taken = songText.edit((now) => {
      ok = now === after;
      return ok ? before : now;
    });
    setUndo(null);
    tell(t(taken && ok ? 'mix.said.balanceUndone' : 'arrange.edit.failed'));
  };

  return (
    <section
      className={styles.balance}
      aria-label={t('mix.balance.region')}
      data-testid="mix-balance"
    >
      <strong className={styles.balanceTitle}>{t('mix.balance.title')}</strong>
      <span className={styles.balanceText}>
        {result || t('mix.balance.text')}
      </span>
      <label className={styles.balanceTemplate} htmlFor={selectId}>
        {t('mix.balance.template')}
        <select
          id={selectId}
          value={choice.id}
          disabled={busy}
          onChange={(e) => {
            const next = templates.find((tpl) => tpl.id === e.target.value);
            if (!next) return;
            setChoice(next);
            saveChoice(storage, next.id);
          }}
        >
          {templates.map((tpl) => (
            <option key={tpl.id} value={tpl.id}>
              {label(tpl)}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className={styles.balancePrimary}
        disabled={off}
        onClick={() => void apply()}
      >
        {busy ? t('mix.balance.measuring') : t('mix.balance.apply')}
      </button>
      <button
        type="button"
        className={styles.balanceButton}
        disabled={off}
        onClick={() => setNaming(true)}
      >
        {t('mix.balance.save')}
      </button>
      {undo ? (
        <button
          type="button"
          className={styles.balanceButton}
          disabled={busy || recording}
          onClick={back}
        >
          {t('mix.balance.undo')}
        </button>
      ) : null}
      <Dialog
        open={naming}
        onClose={() => setNaming(false)}
        title={t('mix.balance.nameTitle')}
        size="sm"
      >
        <NameForm
          initial={choice.name ?? ''}
          onSubmit={save}
          onCancel={() => setNaming(false)}
        />
      </Dialog>
    </section>
  );
}

function NameForm({
  initial,
  onSubmit,
  onCancel,
}: {
  initial: string;
  onSubmit(name: string): void;
  onCancel(): void;
}) {
  const t = useT();
  const id = useId();
  const [value, setValue] = useState(initial);
  const empty = value.trim() === '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!empty) onSubmit(value.trim());
  };
  return (
    <form className={styles.nameForm} onSubmit={submit}>
      <label htmlFor={id}>{t('mix.balance.name')}</label>
      <input
        id={id}
        value={value}
        maxLength={TEMPLATE_NAME_MAX}
        autoComplete="off"
        aria-describedby={`${id}-hint`}
        onChange={(e) => setValue(e.target.value)}
      />
      <p id={`${id}-hint`} className={styles.nameHint}>
        {t('mix.balance.nameHint')}
      </p>
      <div className={styles.nameButtons}>
        <Button onClick={onCancel}>{t('mix.balance.cancel')}</Button>
        <Button type="submit" variant="primary" disabled={empty}>
          {t('mix.balance.saveButton')}
        </Button>
      </div>
    </form>
  );
}
