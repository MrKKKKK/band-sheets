/**
 * 「自分の送出」 (D8-4; canvas SessionMode and SyncroomBridge): the session
 * mode's right-hand panel while playing with SYNCROOM, in place of パートと
 * シーン (number keys and MIDI still work those). On top how the bridge is
 * doing, which stays there while something is wrong; then the level sent,
 * the amount, the limiter and push to talk. Nothing about the others: that
 * is in SYNCROOM's own window.
 */
import { useState, type KeyboardEvent } from 'react';
import type { Syncroom } from '../../hooks/useSyncroom';
import { useT } from '../../hooks/useT';
import { sampleRateLabel } from '../../lib/engine/audioSettings';
import {
  dbLabel,
  meterPercent,
  peakDb,
  type EngineMeters,
} from '../../lib/engine/engine';
import { faderLabel } from '../../lib/engine/mixView';
import { triggerLabel } from '../../lib/midi/midi';
import { isDead } from '../../lib/engine/syncroom';
import type { DesktopSettingsPage } from '../../lib/desktopSettingsPages';
import styles from './Syncroom.module.css';

export type SendPanelProps = {
  syncroom: Syncroom;
  meters: EngineMeters | null;
  /** The output's rate; null while it is not open. */
  sampleRate: number | null;
  /** A take is being recorded: nothing that reopens the output. */
  recording: boolean;
  /** 「併用をやめる」 of a stopped bridge. */
  onStop(): void;
  onOpenSettings?(page: DesktopSettingsPage): void;
  /** What the number keys and MIDI controls changed (the live region). */
  live: string;
};

/** 3 dB each, −60 … 0; the last ones, from −12 dB, are the loud ones. */
const SEGMENTS = 20;
const LOUD_FROM = 16;

function Notice(props: SendPanelProps) {
  const { syncroom, sampleRate, recording, onStop, onOpenSettings } = props;
  const { state, busy } = syncroom;
  const t = useT();
  const [more, setMore] = useState(false);
  const off = busy || recording;
  const rate = sampleRate ? sampleRateLabel(sampleRate) : '—';
  const again = (label: string) => (
    <button
      type="button"
      className={styles.action}
      disabled={off}
      onClick={() => void syncroom.retry()}
    >
      {label}
    </button>
  );
  switch (state) {
    case 'off':
      return null;
    case 'loading':
      return (
        <div className={styles.notice} data-tone="busy">
          <strong>{t('syncroom.loading.title')}</strong>
          <span>{t('syncroom.loading.note')}</span>
        </div>
      );
    case 'running':
      return (
        <div className={styles.notice} data-tone="good">
          <span>{t('syncroom.running')}</span>
        </div>
      );
    case 'through':
      return (
        <div className={styles.notice} data-tone="warn">
          <strong>{t('syncroom.through.title')}</strong>
          <ul>
            <li>{t('syncroom.through.vst')}</li>
            <li>{t('syncroom.through.alone')}</li>
            <li>{t('syncroom.through.rate', { rate })}</li>
          </ul>
          <div className={styles.actions}>{again(t('syncroom.reconnect'))}</div>
        </div>
      );
    case 'missing':
      return (
        <div className={styles.notice} data-tone="bad" role="alert">
          <strong>{t('syncroom.missing.title')}</strong>
          <span>{t('syncroom.missing.note')}</span>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.action}
              disabled={off}
              onClick={() => void syncroom.pickBridge()}
            >
              {t('audio.send.bridge.pick')}
            </button>
            <button
              type="button"
              className={styles.action}
              aria-expanded={more}
              onClick={() => setMore(!more)}
            >
              {t('syncroom.missing.more')}
            </button>
            {again(t('syncroom.retry'))}
          </div>
          {more ? (
            <>
              <span>{t('syncroom.missing.howTo')}</span>
              {onOpenSettings ? (
                <button
                  type="button"
                  className={styles.action}
                  onClick={() => onOpenSettings('plugins')}
                >
                  {t('syncroom.missing.addPlace')}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      );
    case 'rate':
      return (
        <div className={styles.notice} data-tone="bad" role="alert">
          <strong>{t('syncroom.rate.title', { rate })}</strong>
          <span>{t('syncroom.rate.note')}</span>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.action}
              disabled={off}
              onClick={() => void syncroom.toRate()}
            >
              {t('syncroom.rate.change')}
            </button>
          </div>
        </div>
      );
    case 'crashed':
    case 'stopped':
    case 'failed':
    case 'down':
      return (
        <div className={styles.notice} data-tone="bad" role="alert">
          <strong>
            {state === 'crashed'
              ? t('syncroom.crashed.title')
              : state === 'stopped'
                ? t('syncroom.stopped.title')
                : state === 'down'
                  ? t('syncroom.down.title')
                  : t('syncroom.failed.title', {
                      error: props.meters?.send?.error ?? '—',
                    })}
          </strong>
          <span>{t('syncroom.crashed.note')}</span>
          <div className={styles.actions}>
            {again(t('syncroom.retry'))}
            <button
              type="button"
              className={styles.action}
              disabled={off}
              onClick={onStop}
            >
              {t('syncroom.stop.short')}
            </button>
          </div>
        </div>
      );
  }
}

export function SendPanel(props: SendPanelProps) {
  const { syncroom, meters, onOpenSettings, live } = props;
  const { state, gain, talking, canTalk, talkControl, send, hold } = syncroom;
  const t = useT();
  const dead = isDead(state);
  const sent = dead ? null : (meters?.send ?? null);
  const peak = sent?.peak ?? 0;
  const lit = Math.round((meterPercent(peak) / 100) * SEGMENTS);
  const reduction = sent?.reduction ?? 0;
  const holdKey = (e: KeyboardEvent, on: boolean) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (!e.repeat) hold('button-key', on);
  };
  return (
    <section
      className={styles.panel}
      aria-label={t('syncroom.panel')}
      data-testid="send-panel"
    >
      <Notice {...props} />
      {syncroom.error ? <p className={styles.error}>{syncroom.error}</p> : null}

      <div className={styles.group} data-dead={dead}>
        <h2 className={styles.heading}>{t('syncroom.sent')}</h2>
        <div
          className={styles.meter}
          role="meter"
          aria-label={t('syncroom.level')}
          aria-valuemin={-60}
          aria-valuemax={0}
          aria-valuenow={Math.round(Math.min(0, peakDb(peak)))}
          aria-valuetext={dead ? t('syncroom.notSent') : dbLabel(peak)}
        >
          {Array.from({ length: SEGMENTS }, (_, i) => (
            <span
              key={i}
              data-lit={i < lit}
              data-loud={i >= LOUD_FROM}
              aria-hidden="true"
            />
          ))}
        </div>
        <div className={styles.scale} aria-hidden="true">
          <span>−60</span>
          <span className={styles.db}>
            {dead ? t('syncroom.notSent') : dbLabel(peak)}
          </span>
          <span>0</span>
        </div>
        <label className={styles.gain}>
          <span>{t('syncroom.gain')}</span>
          <input
            type="range"
            min={-60}
            max={12}
            step={0.5}
            value={gain}
            disabled={!send}
            aria-valuetext={t('audio.send.volumeText', {
              db: faderLabel(gain),
            })}
            onChange={(e) => syncroom.setGain(Number(e.target.value))}
          />
          <span className={styles.db}>{faderLabel(gain)}</span>
        </label>
      </div>

      <div className={styles.limiter}>
        <span className={styles.limiterHead}>
          <strong>{t('syncroom.limiter')}</strong>
          <span className={styles.good}>{t('syncroom.limiter.on')}</span>
        </span>
        <span>{t('syncroom.limiter.note')}</span>
        <span className={styles.reduction}>
          {t('syncroom.limiter.reduction', {
            db: reduction > 0 ? `−${reduction.toFixed(1)}` : '0.0',
          })}
        </span>
      </div>

      <button
        type="button"
        className={styles.talk}
        aria-pressed={talking}
        disabled={!canTalk}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          // Let go of wherever the pointer went meanwhile.
          e.currentTarget.setPointerCapture?.(e.pointerId);
          hold('button', true);
        }}
        onPointerUp={() => hold('button', false)}
        onPointerCancel={() => hold('button', false)}
        onLostPointerCapture={() => hold('button', false)}
        onKeyDown={(e) => holdKey(e, true)}
        onKeyUp={(e) => holdKey(e, false)}
        onBlur={() => hold('button-key', false)}
        onContextMenu={(e) => e.preventDefault()}
        data-testid="talk"
      >
        {t(talking ? 'syncroom.talk.open' : 'syncroom.talk')}
        <span>
          {t(
            dead
              ? 'syncroom.talk.noBridge'
              : send && !send.talk
                ? 'syncroom.talk.noMic'
                : !talkControl
                  ? 'syncroom.talk.keys'
                  : talkControl.kind === 'program'
                    ? 'syncroom.talk.program'
                    : 'syncroom.talk.control',
            { control: talkControl ? triggerLabel(talkControl) : '' },
          )}
        </span>
      </button>

      <p className={styles.note}>{t('syncroom.note')}</p>
      {onOpenSettings ? (
        <div className={styles.links}>
          <button
            type="button"
            className={styles.link}
            onClick={() => onOpenSettings('audio')}
          >
            {t('syncroom.openAudio')}
          </button>
          <button
            type="button"
            className={styles.link}
            onClick={() => onOpenSettings('midi')}
          >
            {t('syncroom.openMidi')}
          </button>
        </div>
      ) : null}
      <p
        className={styles.srOnly}
        aria-live="polite"
        data-testid="session-live"
      >
        {live}
      </p>
    </section>
  );
}
