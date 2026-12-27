/**
 * 設定 › オーディオ › SYNCROOM との併用 (D8-4, #283; canvas 「ICE デスクトップ
 * UI案」 › SyncroomChannels; docs/syncroom-design.md): the bridge's file, the
 * input channels sent as instruments (two at most), the microphone 「押して
 * 話す」 opens and whether the song is sent too. Each change is saved at once
 * (`setSend`, which leaves the sending itself on or off as it is); while one
 * is being saved only the latest waits, so a slider sends no backlog. The
 * levels move while the input is open for something: this page never opens a
 * microphone by itself.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button/Button';
import { useT } from '../../hooks/useT';
import { sampleRateLabel } from '../../lib/engine/audioSettings';
import {
  DEFAULT_SEND,
  MAX_SEND_INPUTS,
  SEND_RATES,
  meterPercent,
  type AudioDevice,
  type EngineCommands,
  type SendInput,
  type SendSettings,
} from '../../lib/engine/engine';
import { faderLabel, panLabel } from '../../lib/engine/mixView';
import page from './AudioSettings.module.css';
import styles from './SyncroomSettings.module.css';

export type SyncroomSettingsProps = {
  engine: EngineCommands;
  /** The settings as saved when the page opened. */
  initial: SendSettings;
  /** The input chosen above. */
  input: AudioDevice | undefined;
  /** The output's rate; undefined while it is not open. */
  sampleRate: number | undefined;
  /** Each input channel's peak; undefined while the input is closed. */
  levels: number[] | undefined;
  disabled: boolean;
  /** The page's one live region. */
  say(text: string): void;
};

type Slots = (SendInput | null)[];

const slotsOf = (inputs: readonly SendInput[]): Slots =>
  Array.from({ length: MAX_SEND_INPUTS }, (_, i) => inputs[i] ?? null);

function Level({ peak }: { peak: number | undefined }) {
  return (
    <span className={`${page.level} ${styles.level}`} aria-hidden="true">
      <span
        className={page.levelFill}
        style={{ width: `${meterPercent(peak ?? 0)}%` }}
      />
    </span>
  );
}

function Volume(props: {
  name: string;
  gain: number;
  disabled: boolean;
  onGain(gain: number): void;
}) {
  const { name, gain } = props;
  const t = useT();
  return (
    <label className={styles.control}>
      <span className={styles.small}>{t('audio.send.volume')}</span>
      <input
        type="range"
        min={-60}
        max={12}
        step={0.5}
        value={gain}
        disabled={props.disabled}
        aria-label={t('audio.send.volumeOf', { name })}
        aria-valuetext={t('audio.send.volumeText', { db: faderLabel(gain) })}
        onChange={(e) => props.onGain(Number(e.target.value))}
      />
      <span className={styles.value}>{faderLabel(gain)}</span>
    </label>
  );
}

export function SyncroomSettings(props: SyncroomSettingsProps) {
  const { engine, input, sampleRate, levels, disabled, say } = props;
  const t = useT();
  const id = useId();
  const [value, setValue] = useState(props.initial);
  // The rows, one possibly unused before a used one (saved without it).
  const [slots, setSlots] = useState(() => slotsOf(props.initial.inputs));
  // undefined = not read yet.
  const [bridge, setBridge] = useState<string | null | undefined>();
  const [pickError, setPickError] = useState('');
  const [picking, setPicking] = useState(false);
  const latest = useRef(value);
  const latestSlots = useRef(slots);
  const waiting = useRef<{ next: SendSettings; tell: boolean } | null>(null);
  const saving = useRef(false);

  useEffect(() => {
    let cancelled = false;
    engine
      .sendBridge()
      .then((b) => {
        if (!cancelled) setBridge(b.path);
      })
      .catch(() => {
        if (!cancelled) setBridge(null);
      });
    return () => {
      cancelled = true;
    };
  }, [engine]);

  const save = async (next: SendSettings, tell: boolean) => {
    latest.current = next;
    setValue(next);
    waiting.current = { next, tell };
    if (saving.current) return;
    saving.current = true;
    try {
      while (waiting.current) {
        const now: { next: SendSettings; tell: boolean } = waiting.current;
        waiting.current = null;
        try {
          await engine.setSend(now.next);
          if (now.tell) say(t('audio.send.saved'));
        } catch (e) {
          say(t('audio.saveFailed', { error: String(e) }));
          // Show what is kept, unless a newer change is on its way.
          const kept = await engine.audioSettings().catch(() => null);
          if (kept && !waiting.current) {
            const send = kept.send ?? DEFAULT_SEND;
            latest.current = send;
            latestSlots.current = slotsOf(send.inputs);
            setValue(send);
            setSlots(latestSlots.current);
          }
        }
      }
    } finally {
      saving.current = false;
    }
  };

  const change = (over: Partial<SendSettings>, tell = true) =>
    void save({ ...latest.current, ...over }, tell);

  const changeSlot = (at: number, slot: SendInput | null, tell = true) => {
    const next = latestSlots.current.map((s, i) => (i === at ? slot : s));
    latestSlots.current = next;
    setSlots(next);
    change({ inputs: next.filter((s) => s !== null) }, tell);
  };

  const pick = async () => {
    setPicking(true);
    setPickError('');
    try {
      const { path } = await engine.pickBridge();
      if (path !== bridge) {
        setBridge(path);
        // One that runs is replaced by the new file.
        change({}, false);
        say(t('audio.send.bridge.picked'));
      }
    } catch (e) {
      const text = t('audio.send.bridge.pickFailed', { error: String(e) });
      setPickError(text);
      say(text);
    } finally {
      setPicking(false);
    }
  };

  const device = input?.name ?? '—';
  const nameOf = (at: number) => t('audio.send.instrument', { n: at + 1 });
  const talk = value.talk;
  const sameAs = (channel: number) =>
    slots.findIndex((s) => s?.channel === channel);
  /** The input's channels, and `kept` even when the input lacks it. */
  const channels = (kept: number | undefined) => {
    const list = Array.from({ length: input?.channels ?? 2 }, (_, i) => i + 1);
    if (kept !== undefined && !list.includes(kept)) list.push(kept);
    return list;
  };
  const talkSame = talk ? sameAs(talk.channel) : -1;
  const rateOk = sampleRate === undefined || SEND_RATES.includes(sampleRate);

  return (
    <section
      className={page.card}
      aria-labelledby={`${id}-heading`}
      data-testid="syncroom-settings"
    >
      <div>
        <h4 id={`${id}-heading`} className={page.heading}>
          {t('audio.send.heading')}
        </h4>
        <p className={page.hint}>{t('audio.send.note')}</p>
      </div>

      <div className={styles.block}>
        <div className={page.inline}>
          <h5 className={styles.title}>{t('audio.send.bridge')}</h5>
          {bridge === undefined ? null : (
            <span
              className={bridge ? page.on : page.wait}
              data-testid="bridge-state"
            >
              {t(
                bridge
                  ? 'audio.send.bridge.found'
                  : 'audio.send.bridge.missing',
              )}
            </span>
          )}
          {bridge ? <span className={styles.path}>{bridge}</span> : null}
          <Button
            variant="secondary"
            className={styles.end}
            disabled={disabled || picking || bridge === undefined}
            onClick={() => void pick()}
          >
            {t(
              bridge ? 'audio.send.bridge.pickOther' : 'audio.send.bridge.pick',
            )}
          </Button>
        </div>
        {bridge === null ? (
          <p className={page.hint}>{t('audio.send.bridge.howTo')}</p>
        ) : null}
        {pickError ? <p className={page.warning}>{pickError}</p> : null}
        {sampleRate === undefined ? null : (
          <p className={rateOk ? page.hint : page.warning}>
            {t(rateOk ? 'audio.send.rate' : 'audio.send.rateWrong', {
              rate: sampleRateLabel(sampleRate),
            })}
          </p>
        )}
      </div>

      <div className={styles.block}>
        <div className={page.inline}>
          <h5 className={styles.title}>{t('audio.send.inputs')}</h5>
          <span className={page.hint}>{t('audio.send.inputs.max')}</span>
        </div>
        {slots.map((slot, at) => {
          const name = nameOf(at);
          const off = disabled || !slot;
          const set = (over: Partial<SendInput>, tell?: boolean) => {
            if (slot) changeSlot(at, { ...slot, ...over }, tell);
          };
          return (
            <div key={at} className={styles.row} role="group" aria-label={name}>
              <strong>{name}</strong>
              <select
                className={`${page.select} ${styles.select}`}
                aria-label={t('audio.send.channelOf', { name })}
                value={slot?.channel ?? ''}
                disabled={disabled}
                onChange={(e) => {
                  const channel = Number(e.target.value);
                  changeSlot(
                    at,
                    channel
                      ? { gain: 0, pan: 0, mute: false, ...slot, channel }
                      : null,
                  );
                }}
              >
                {channels(slot?.channel).map((channel) => (
                  <option key={channel} value={channel}>
                    {t('audio.send.channel', { channel, device })}
                  </option>
                ))}
                <option value="">{t('audio.send.none')}</option>
              </select>
              <Level peak={slot ? levels?.[slot.channel - 1] : 0} />
              <Volume
                name={name}
                gain={slot?.gain ?? 0}
                disabled={off}
                onGain={(gain) => set({ gain }, false)}
              />
              <label className={styles.control}>
                <span className={styles.small}>{t('audio.send.pan')}</span>
                <input
                  type="range"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={slot?.pan ?? 0}
                  disabled={off}
                  aria-label={t('audio.send.panOf', { name })}
                  aria-valuetext={panLabel(slot?.pan ?? 0)}
                  onChange={(e) => set({ pan: Number(e.target.value) }, false)}
                />
                <span className={styles.value}>{panLabel(slot?.pan ?? 0)}</span>
              </label>
              <button
                type="button"
                className={styles.mute}
                aria-label={t('audio.send.muteOf', { name })}
                aria-pressed={slot?.mute ?? false}
                disabled={off}
                onClick={() => set({ mute: !slot?.mute })}
              >
                M
              </button>
            </div>
          );
        })}
        <p className={page.hint}>{t('audio.send.inputs.note')}</p>
        {levels ? null : (
          <p className={page.hint}>{t('audio.send.levels.note')}</p>
        )}
      </div>

      <div className={styles.block}>
        <div className={page.inline}>
          <h5 className={styles.title}>{t('audio.send.talk')}</h5>
          <select
            className={page.select}
            aria-label={t('audio.send.talk')}
            value={talk?.channel ?? ''}
            disabled={disabled}
            onChange={(e) => {
              const channel = Number(e.target.value);
              change({
                talk: channel ? { gain: 0, ...talk, channel } : null,
              });
            }}
          >
            {channels(talk?.channel).map((channel) => {
              const same = sameAs(channel);
              return (
                <option key={channel} value={channel}>
                  {same < 0
                    ? t('audio.send.channel', { channel, device })
                    : t('audio.send.channelSame', {
                        channel,
                        device,
                        name: nameOf(same),
                      })}
                </option>
              );
            })}
            <option value="">{t('audio.send.none')}</option>
          </select>
          <Level peak={talk ? levels?.[talk.channel - 1] : 0} />
          <Volume
            name={t('audio.send.talkShort')}
            gain={talk?.gain ?? 0}
            disabled={disabled || !talk}
            onGain={(gain) => {
              if (talk) change({ talk: { ...talk, gain } }, false);
            }}
          />
        </div>
        {talk ? (
          <p className={styles.note} data-testid="talk-note">
            {talkSame < 0
              ? null
              : t('audio.send.talk.same', {
                  name: nameOf(talkSame),
                  channel: talk.channel,
                })}
            {t('audio.send.talk.hold')}
          </p>
        ) : null}
      </div>

      <div className={styles.block}>
        <button
          type="button"
          role="switch"
          aria-checked={value.backing}
          className={styles.switch}
          disabled={disabled}
          onClick={() => change({ backing: !value.backing })}
        >
          <span className={styles.title}>{t('audio.send.backing')}</span>
          <span className={styles.track} aria-hidden="true">
            <span className={styles.knob} />
          </span>
        </button>
        <p className={page.hint}>{t('audio.send.backing.note')}</p>
        <p className={styles.monitor}>{t('audio.send.backing.monitor')}</p>
      </div>
    </section>
  );
}
