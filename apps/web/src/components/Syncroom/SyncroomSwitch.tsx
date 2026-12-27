/**
 * 「SYNCROOM と併用」 in the workspace's header (D8-4, canvas SyncroomStart):
 * the state as a mark with words, and the switch. Turning it on asks first
 * (what will be sent; 「次からは…出さずに」 skips that on this PC), turning it
 * off too, unless nothing was being sent anyway.
 */
import { useRef, useState } from 'react';
import { Button } from '../Button/Button';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { Dialog } from '../Dialog/Dialog';
import type { Syncroom } from '../../hooks/useSyncroom';
import { useT } from '../../hooks/useT';
import {
  SYNCROOM_HEADER,
  SYNCROOM_TONE,
  isDead,
} from '../../lib/engine/syncroom';
import {
  loadSyncroomNoAsk,
  saveSyncroomNoAsk,
  type KeyValueStorage,
} from '../../lib/storage';
import styles from './Syncroom.module.css';

export type SyncroomSwitchProps = {
  syncroom: Syncroom;
  /** A take is being recorded: the switch waits. */
  recording: boolean;
  /** Stops the playback and the sending. */
  onStop(): void;
  /** 設定 › オーディオ. */
  onOpenAudio?(): void;
  storage: KeyValueStorage | null;
};

export function SyncroomSwitch({
  syncroom,
  recording,
  onStop,
  onOpenAudio,
  storage,
}: SyncroomSwitchProps) {
  const t = useT();
  const [asking, setAsking] = useState<'start' | 'stop' | null>(null);
  // Not a 「変える」, which would leave the dialog.
  const first = useRef<HTMLInputElement>(null);
  const [noAsk, setNoAsk] = useState(false);
  const { state, send, bridge, busy } = syncroom;
  const on = state !== 'off';

  const toggle = () => {
    if (on) {
      if (isDead(state)) onStop();
      else setAsking('stop');
    } else if (loadSyncroomNoAsk(storage)) void syncroom.start();
    else {
      setNoAsk(false);
      setAsking('start');
    }
  };
  // Once it is starting it cannot be called off here.
  const cancelStart = () => {
    if (!busy) setAsking(null);
  };
  const start = async () => {
    if (!(await syncroom.start())) return;
    if (noAsk) saveSyncroomNoAsk(storage);
    setAsking(null);
  };

  const inputs = send?.inputs ?? [];
  const same = inputs.findIndex((i) => i.channel === send?.talk?.channel);
  const change = onOpenAudio ? (
    <button
      type="button"
      className={styles.link}
      disabled={busy}
      onClick={onOpenAudio}
    >
      {t('syncroom.start.change')}
    </button>
  ) : null;

  return (
    <span className={styles.chip} data-tone={SYNCROOM_TONE[state]}>
      {on ? <span className={styles.dot} aria-hidden="true" /> : null}
      <span
        role="status"
        className={styles.label}
        title={t(SYNCROOM_HEADER[state])}
        data-testid="syncroom-header"
      >
        {t(SYNCROOM_HEADER[state])}
      </span>
      {recording ? (
        <span className={styles.wait}>{t('syncroom.waitRecording')}</span>
      ) : null}
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={t('syncroom.switch')}
        className={styles.switch}
        title={recording ? t('syncroom.waitRecording') : undefined}
        disabled={recording || busy}
        onClick={toggle}
      >
        <span className={styles.knob} aria-hidden="true" />
      </button>

      <Dialog
        open={asking === 'start'}
        onClose={cancelStart}
        title={t('syncroom.start.title')}
        initialFocusRef={first}
        footer={
          <>
            <Button disabled={busy} onClick={cancelStart}>
              {t('syncroom.start.cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !bridge || !send}
              onClick={() => void start()}
            >
              {t('syncroom.start.go')}
            </Button>
          </>
        }
      >
        <ul className={styles.checks}>
          <li data-ok={Boolean(bridge)}>
            {bridge ? (
              t('syncroom.start.bridge', {
                file: bridge.split(/[\\/]/).at(-1) ?? bridge,
              })
            ) : bridge === null ? (
              <>
                {t('syncroom.missing.title')}{' '}
                <button
                  type="button"
                  className={styles.link}
                  disabled={busy}
                  onClick={() => void syncroom.pickBridge()}
                >
                  {t('audio.send.bridge.pick')}
                </button>
              </>
            ) : (
              '…'
            )}
          </li>
          <li data-ok={inputs.length > 0}>
            {inputs.length > 0
              ? t('syncroom.start.inputs', {
                  inputs: inputs
                    .map((i) => t('syncroom.input', { channel: i.channel }))
                    .join(' · '),
                })
              : t('syncroom.start.noInputs')}{' '}
            {change}
          </li>
          <li data-ok={Boolean(send?.talk)}>
            {!send?.talk
              ? t('syncroom.start.noTalk')
              : same < 0
                ? t('syncroom.start.talk', { channel: send.talk.channel })
                : t('syncroom.start.talkSame', {
                    channel: send.talk.channel,
                    name: t('audio.send.instrument', { n: same + 1 }),
                  })}{' '}
            {send?.talk ? null : change}
          </li>
          <li data-ok={Boolean(send?.backing)}>
            {t(
              send?.backing
                ? 'syncroom.start.backing'
                : 'syncroom.start.noBacking',
            )}{' '}
            {change}
          </li>
        </ul>
        <p className={styles.explain}>{t('syncroom.start.note')}</p>
        <label className={styles.noAsk}>
          <input
            ref={first}
            type="checkbox"
            checked={noAsk}
            onChange={(e) => setNoAsk(e.target.checked)}
          />
          {t('syncroom.start.noAsk')}
        </label>
        {syncroom.error ? (
          <p className={styles.dialogError} role="alert">
            {syncroom.error}
          </p>
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={asking === 'stop'}
        title={t('syncroom.stop.title')}
        message={t('syncroom.stop.message')}
        confirmLabel={t('syncroom.stop.go')}
        cancelLabel={t('syncroom.stop.cancel')}
        onConfirm={() => {
          setAsking(null);
          onStop();
        }}
        onCancel={() => setAsking(null)}
      />
    </span>
  );
}
