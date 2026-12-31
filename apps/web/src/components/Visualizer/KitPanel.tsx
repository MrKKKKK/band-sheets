/**
 * 「パッドを割り当てる」 of the MIDI visualizer (#315; canvas 「ICE
 * デスクトップUI案」 › VizUnknown): the note hit last, and which pad (and
 * where on it) it is. A choice is kept and used at once, so hitting it again
 * shows the pad light up. Kept per instrument on this PC (`midi_set_kit`).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  PAD_NAMES,
  PADS_IN_ORDER,
  ZONE_NAMES,
  ZONES,
} from '../../lib/visualizer/kit';
import type {
  KitChange,
  KitView,
  VisualizerCommands,
} from '../../lib/visualizer/visualizer';
import styles from './KitPanel.module.css';

export type KitPanelProps = {
  commands: Pick<VisualizerCommands, 'kit' | 'setKit'>;
  device: string;
  /** The last hit, or the note asked about; a new object for each one. */
  hit: { note: number; velocity?: number } | null;
  /** The title's level. */
  heading?: 'h1' | 'h2';
  /** A button is pressed down: no hit may change the note under it. */
  onHold(held: boolean): void;
  /** A note was made something else. */
  onChange(note: number): void;
  onClose(): void;
};

export function KitPanel({
  commands,
  device,
  hit,
  heading: Heading = 'h1',
  onHold,
  onChange,
  onClose,
}: KitPanelProps) {
  const t = useT();
  const title = useId();
  const [kit, setKit] = useState<KitView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** An ignored note chosen from the list, until the next hit. */
  const [picked, setPicked] = useState<{ note: number; hit: unknown } | null>(
    null,
  );
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    let gone = false;
    commands
      .kit(device)
      .then((view) => {
        if (!gone) setKit(view);
      })
      .catch((e: unknown) => {
        if (!gone)
          setError(t('visualizer.assign.failed', { error: String(e) }));
      });
    return () => {
      gone = true;
    };
  }, [commands, device, t]);
  useEffect(() => {
    // The button that opened this is hidden now.
    root.current?.focus();
  }, []);

  useEffect(() => {
    const letGo = () => onHold(false);
    window.addEventListener('pointerup', letGo);
    window.addEventListener('pointercancel', letGo);
    window.addEventListener('blur', letGo);
    return () => {
      window.removeEventListener('pointerup', letGo);
      window.removeEventListener('pointercancel', letGo);
      window.removeEventListener('blur', letGo);
      letGo();
    };
  }, [onHold]);

  const byHand = picked && picked.hit === hit ? picked.note : null;
  const note = byHand ?? hit?.note ?? null;
  const now = kit?.notes.find((n) => n.note === note);
  const ignored = kit?.notes.filter((n) => !n.pad) ?? [];

  const save = async (changes: readonly KitChange[], changed?: number) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setKit(await commands.setKit(device, changes));
      // Stays the one shown, though it is ignored now, until the next hit.
      setPicked(changed === undefined ? null : { note: changed, hit });
      if (changed !== undefined) onChange(changed);
    } catch (e) {
      setError(t('visualizer.assign.failed', { error: String(e) }));
    } finally {
      setBusy(false);
    }
  };
  const assign = (change: KitChange) => {
    if (!kit) return;
    const others = kit.changes.filter((c) => c.note !== change.note);
    void save([...others, change], change.note);
  };

  return (
    <section
      ref={root}
      className={styles.panel}
      tabIndex={-1}
      onPointerDown={(e) => {
        if (e.button === 0) onHold(true);
      }}
      aria-labelledby={title}
      data-testid="kit-panel"
    >
      <header className={styles.head}>
        <Heading id={title}>{t('visualizer.assign.title')}</Heading>
        <button type="button" onClick={onClose}>
          {t('visualizer.assign.close')}
        </button>
      </header>
      {note === null ? (
        <p>{t('visualizer.assign.hint')}</p>
      ) : (
        <>
          <p aria-live="polite">
            <strong className={now ? '' : styles.unknown}>
              {t('visualizer.assign.note', { note })}
            </strong>{' '}
            {byHand === null && hit?.velocity !== undefined
              ? t('visualizer.assign.velocity', { velocity: hit.velocity })
              : null}
          </p>
          <div
            role="group"
            aria-label={t('visualizer.assign.pad')}
            className={styles.choices}
          >
            {PADS_IN_ORDER.map((pad) => (
              <button
                key={pad}
                type="button"
                disabled={!kit}
                aria-pressed={now?.pad === pad}
                onClick={() => {
                  if (now?.pad !== pad) assign({ note, pad });
                }}
              >
                {t(PAD_NAMES[pad])}
              </button>
            ))}
            <button
              type="button"
              className={styles.ignore}
              disabled={!kit}
              aria-pressed={now !== undefined && !now.pad}
              onClick={() => {
                if (!now || now.pad) assign({ note });
              }}
            >
              {t('visualizer.assign.ignore')}
            </button>
          </div>
          {now?.pad && ZONES[now.pad].length > 1 ? (
            <div
              role="group"
              aria-label={t('visualizer.assign.zone')}
              className={styles.choices}
            >
              <span className={styles.label}>
                {t('visualizer.assign.zone')}
              </span>
              {ZONES[now.pad].map((zone) => (
                <button
                  key={zone}
                  type="button"
                  aria-pressed={now.zone === zone}
                  onClick={() => {
                    if (now.zone !== zone) assign({ note, pad: now.pad, zone });
                  }}
                >
                  {t(ZONE_NAMES[zone])}
                </button>
              ))}
            </div>
          ) : null}
          {hit === null || hit.velocity !== undefined ? (
            <p className={styles.again}>{t('visualizer.assign.again')}</p>
          ) : null}
        </>
      )}
      {ignored.length > 0 ? (
        <div
          role="group"
          aria-label={t('visualizer.assign.ignored')}
          className={styles.choices}
        >
          <span className={styles.label}>{t('visualizer.assign.ignored')}</span>
          {ignored.map((n) => (
            <button
              key={n.note}
              type="button"
              onClick={() => setPicked({ note: n.note, hit })}
            >
              {t('visualizer.assign.note', { note: n.note })}
            </button>
          ))}
        </div>
      ) : null}
      {kit && kit.changes.length > 0 ? (
        <button type="button" disabled={busy} onClick={() => void save([])}>
          {t('visualizer.assign.reset')}
        </button>
      ) : null}
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
