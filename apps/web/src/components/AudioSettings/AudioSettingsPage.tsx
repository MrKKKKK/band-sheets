import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button/Button';
import { useT } from '../../hooks/useT';
import {
  AUDIO_STATE_LABELS,
  BUFFER_CHOICES,
  chosenDevice,
  chosenInput,
  deviceLabel,
  engineErrorText,
  inputFault,
  outputLatencyMs,
  rateChoices,
  sampleRateLabel,
} from '../../lib/engine/audioSettings';
import {
  DEFAULT_SEND,
  dbLabel,
  latencyOffsetFor,
  meterPercent,
  type AudioDevice,
  type AudioSettings,
  type EngineCommands,
  type EngineDevices,
  type EngineStatus,
  type LatencyFault,
} from '../../lib/engine/engine';
import type { MessageKey } from '../../lib/i18n/i18n';
import { SyncroomSettings } from './SyncroomSettings';
import styles from './AudioSettings.module.css';

/** What to say when a loopback measurement does not count. */
const FAULTS: Record<LatencyFault, MessageKey> = {
  tooFew: 'audio.test.failed.tooFew',
  unstable: 'audio.test.failed.unstable',
  outOfRange: 'audio.test.failed.outOfRange',
  noInput: 'audio.test.failed.noInput',
};

/** How often the page reads the engine's state while shown. */
export const STATUS_EVERY_MS = 500;
/** … and the devices, while a chosen one is not there. */
export const DEVICES_EVERY_MS = 3000;
/** … and while the input's level shows (it moves quickly). */
export const LEVEL_EVERY_MS = 50;

export type AudioSettingsPageProps = {
  engine: EngineCommands;
};

/**
 * 設定 › オーディオ (#231, D5-1b; canvas 「ICE デスクトップUI案」 › SetAudio):
 * the engine's output and input, sample rate and buffer (with the latency
 * they give), glitches of the last 10 minutes, the engine's state with
 * 「エンジンを再起動」, the test tone, and (D6-2) the input's level and the
 * loopback measurement of the recording latency, kept per output / input /
 * buffer (`latencyOffsets`). Every choice is applied at once
 * (`engine_set_audio` saves it and reopens the output). Last, what this PC
 * sends to SYNCROOM (`SyncroomSettings`, D8-4). 「WASAPI 排他」 (#257) opens
 * the input alone, with every channel it has (the output stays shared); ASIO
 * is shown but cannot be chosen yet. Replaces the D4 trial page in the
 * desktop settings' `audio` slot.
 */
export function AudioSettingsPage({ engine }: AudioSettingsPageProps) {
  const t = useT();
  const id = useId();
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [devices, setDevices] = useState<EngineDevices | null>(null);
  const [settings, setSettings] = useState<AudioSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState('');
  const [busy, setBusy] = useState(false);
  const [tone, setTone] = useState(false);
  const toneRef = useRef(false);
  // The input open for its level; a loopback measurement running.
  const [level, setLevel] = useState(false);
  const levelRef = useRef(false);
  const [measuring, setMeasuring] = useState(false);
  const [measured, setMeasured] = useState('');
  const lastState = useRef<EngineStatus['state'] | null>(null);

  const say = (text: string) =>
    setLive((prev) => (prev === text ? `${text} ` : text));

  // Start the engine and read the saved choice. The devices come from the
  // running engine (`engine_devices` fails before it runs), below.
  useEffect(() => {
    let cancelled = false;
    Promise.all([engine.start(), engine.audioSettings()])
      .then(([s, a]) => {
        if (cancelled) return;
        lastState.current = s.state;
        setStatus(s);
        setSettings(a);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setError(t('audio.startFailed', { error: String(e) }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [engine, t]);

  // The devices, once the engine runs (again, if it was down at first).
  const running = status?.state === 'running';
  const needDevices = running && devices === null;
  useEffect(() => {
    if (!needDevices) return;
    let cancelled = false;
    engine
      .devices()
      .then((d) => {
        if (!cancelled) setDevices(d);
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setError(t('audio.startFailed', { error: String(e) }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [engine, needDevices, t]);

  // A chosen device that is not there may be plugged in again.
  const isGone = (id: string | null | undefined, list?: AudioDevice[]) =>
    Boolean(id && list && !list.some((d) => d.id === id));
  const outputGone = isGone(settings?.output, devices?.outputs);
  const inputGone = isGone(settings?.input, devices?.inputs);
  const watchDevices = running && (outputGone || inputGone);
  useEffect(() => {
    if (!watchDevices) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void engine
        .devices()
        .then((d) => {
          if (!cancelled) setDevices(d);
        })
        .catch(() => {});
    }, DEVICES_EVERY_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine, watchDevices]);

  // Also while it is open for a take or for SYNCROOM.
  const inputOpen = Boolean(status?.meters?.input);
  const every =
    level || measuring || inputOpen ? LEVEL_EVERY_MS : STATUS_EVERY_MS;
  useEffect(() => {
    let cancelled = false;
    const timer = window.setInterval(() => {
      void engine
        .status()
        .then((s) => {
          if (cancelled) return;
          const was = lastState.current;
          lastState.current = s.state;
          if (was && was !== s.state) {
            if (s.state === 'restarting') say(t('audio.engineCrashed'));
            if (s.state === 'down') say(t('audio.engineDown'));
            if (s.state === 'running' && was !== 'starting') {
              say(t('audio.engineBack'));
            }
            if (s.state !== 'running') {
              toneRef.current = false;
              setTone(false);
              levelRef.current = false;
              setLevel(false);
            }
          }
          setStatus(s);
        })
        .catch(() => {});
    }, every);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine, t, every]);

  // Leaving the page silences the test tone and closes the input.
  useEffect(
    () => () => {
      if (toneRef.current) {
        void engine.call('test.tone', { on: false }).catch(() => {});
      }
      if (levelRef.current) {
        void engine.monitorInput(false).catch(() => {});
      }
    },
    [engine],
  );

  const change = async (over: Partial<AudioSettings>) => {
    if (!settings) return;
    const before = settings;
    const next = { ...settings, ...over };
    setSettings(next);
    // A result shown was for the setup before.
    setMeasured('');
    setBusy(true);
    try {
      const s = await engine.setAudio(next);
      lastState.current = s.state;
      setStatus(s);
      say(t('audio.saved'));
    } catch (e) {
      setSettings(before);
      say(t('audio.saveFailed', { error: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const restart = async () => {
    setBusy(true);
    try {
      const s = await engine.restart();
      lastState.current = s.state;
      setStatus(s);
      toneRef.current = false;
      setTone(false);
      // A new engine has no input open.
      levelRef.current = false;
      setLevel(false);
      setError(null);
      say(t('audio.restarted'));
    } catch (e) {
      say(t('audio.restartFailed', { error: String(e) }));
    } finally {
      setBusy(false);
    }
  };

  const toggleTone = async () => {
    const on = !tone;
    try {
      await engine.call('test.tone', { on });
      toneRef.current = on;
      setTone(on);
      say(t(on ? 'audio.toneOn' : 'audio.toneOff'));
    } catch (e) {
      say(t('audio.callFailed', { error: String(e) }));
    }
  };

  const toggleLevel = async () => {
    const on = !level;
    setMeasured('');
    try {
      await engine.monitorInput(on);
      levelRef.current = on;
      setLevel(on);
      say(t(on ? 'audio.test.inputOn' : 'audio.test.inputOff'));
    } catch (e) {
      const text = t('audio.test.inputFailed', {
        error: engineErrorText(e, t),
      });
      setMeasured(text);
      say(text);
    }
  };

  const measure = async () => {
    setMeasuring(true);
    setMeasured('');
    // The test tone would bury the clicks.
    if (toneRef.current) {
      await engine.call('test.tone', { on: false }).catch(() => {});
      toneRef.current = false;
      setTone(false);
    }
    // The measurement takes the input over.
    levelRef.current = false;
    setLevel(false);
    say(t('audio.test.measuring'));
    try {
      const answer = await engine.measureLatency();
      const text =
        'failed' in answer
          ? t(FAULTS[answer.failed])
          : t('audio.test.measured', {
              ms: answer.offsetMs.toFixed(1),
              spread: answer.spreadMs.toFixed(1),
              found: answer.found,
              clicks: answer.clicks,
            });
      if (!('failed' in answer)) setSettings(await engine.audioSettings());
      setMeasured(text);
      say(text);
    } catch (e) {
      const text = inputFault(e)
        ? t('audio.test.inputFailed', { error: engineErrorText(e, t) })
        : t('audio.callFailed', { error: String(e) });
      setMeasured(text);
      say(text);
    } finally {
      setMeasuring(false);
    }
  };

  const hello = status?.hello ?? null;
  const meters = status?.meters ?? null;
  const inputPeak = meters?.input?.peak ?? 0;
  const offset = settings ? latencyOffsetFor(settings) : null;
  const output = devices
    ? chosenDevice(devices.outputs, settings?.output ?? null)
    : undefined;
  // With the channels it has in the mode chosen.
  const input =
    devices && settings ? chosenInput(devices.inputs, settings) : undefined;
  const exclusive = settings?.inputMode === 'exclusive';
  const canBeAlone = (id: string | null) =>
    chosenInput(devices?.inputs ?? [], {
      input: id,
      inputMode: 'exclusive',
    }) !== undefined;
  const defaultOutput = devices?.outputs.find((d) => d.isDefault);
  const defaultInput = devices?.inputs.find((d) => d.isDefault);
  const latency = outputLatencyMs(meters?.bufferFrames, hello?.sampleRate);
  const underruns = meters?.underruns10m ?? 0;
  const ready = settings !== null && devices !== null;
  const stateClass = running
    ? styles.on
    : status?.state === 'down' || status?.state === 'stopped'
      ? styles.off
      : styles.wait;

  return (
    <>
      <p className={styles.live} aria-live="polite" data-testid="audio-live">
        {live}
      </p>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      <section className={styles.card} aria-labelledby={`${id}-io`}>
        <h4 id={`${id}-io`} className={styles.heading}>
          {t('audio.io.heading')}
        </h4>
        <div className={styles.grid}>
          <span className={styles.label} id={`${id}-method`}>
            {t('audio.method')}
          </span>
          <div>
            <div
              className={styles.radios}
              role="radiogroup"
              aria-labelledby={`${id}-method`}
            >
              <label
                className={`${styles.radio} ${exclusive ? '' : styles.radioOn}`}
              >
                <input
                  type="radio"
                  name={`${id}-method`}
                  checked={!exclusive}
                  disabled={!ready || busy || measuring}
                  onChange={() => void change({ inputMode: 'shared' })}
                />
                {t('audio.method.shared')}
              </label>
              <label
                className={`${styles.radio} ${exclusive ? styles.radioOn : ''}`}
              >
                <input
                  type="radio"
                  name={`${id}-method`}
                  checked={exclusive}
                  // Only an input that can be opened alone.
                  disabled={
                    !ready ||
                    busy ||
                    measuring ||
                    (!exclusive && !canBeAlone(settings.input))
                  }
                  onChange={() => void change({ inputMode: 'exclusive' })}
                />
                {t('audio.method.exclusive')}
              </label>
              <label className={styles.radio}>
                <input type="radio" name={`${id}-method`} disabled />
                {t('audio.method.asio')}
              </label>
            </div>
            <p className={styles.hint}>{t('audio.method.note')}</p>
          </div>

          <label className={styles.label} htmlFor={`${id}-output`}>
            {t('audio.output')}
          </label>
          <div>
            <select
              id={`${id}-output`}
              className={styles.select}
              value={settings?.output ?? ''}
              disabled={!ready || busy || measuring}
              onChange={(e) =>
                void change({
                  output: e.target.value || null,
                  // Another device may not have this rate.
                  sampleRate: null,
                })
              }
            >
              <option value="">
                {t('audio.deviceDefault', {
                  name: defaultOutput?.name ?? '—',
                })}
              </option>
              {outputGone ? (
                <option value={settings?.output ?? ''}>
                  {t('audio.deviceGone')}
                </option>
              ) : null}
              {devices?.outputs.map((d) => (
                <option key={d.id} value={d.id}>
                  {deviceLabel(d, devices.outputs, t)}
                </option>
              ))}
            </select>
            {hello && running && !hello.error ? (
              <p className={styles.hint} data-testid="audio-in-use">
                {t('audio.inUse', {
                  device: hello.device,
                  rate: sampleRateLabel(hello.sampleRate),
                  format: hello.format ?? 'f32',
                })}
              </p>
            ) : null}
            {hello?.error ? <p className={styles.hint}>{hello.error}</p> : null}
            {devices && devices.outputs.length === 0 ? (
              <p className={styles.hint}>{t('audio.noDevices')}</p>
            ) : null}
          </div>

          <label className={styles.label} htmlFor={`${id}-input`}>
            {t('audio.input')}
          </label>
          <div>
            <div className={styles.inline}>
              <select
                id={`${id}-input`}
                className={styles.select}
                value={settings?.input ?? ''}
                disabled={!ready || busy || measuring}
                onChange={(e) => {
                  const next = e.target.value || null;
                  void change({
                    input: next,
                    // One that cannot be opened alone: shared again.
                    ...(exclusive && !canBeAlone(next)
                      ? { inputMode: 'shared' as const }
                      : {}),
                  });
                }}
              >
                <option value="">
                  {t('audio.deviceDefault', {
                    name: defaultInput?.name ?? '—',
                  })}
                </option>
                {inputGone ? (
                  <option value={settings?.input ?? ''}>
                    {t('audio.deviceGone')}
                  </option>
                ) : null}
                {devices?.inputs.map((d) => (
                  <option key={d.id} value={d.id}>
                    {deviceLabel(d, devices.inputs, t)}
                  </option>
                ))}
              </select>
              {input && output ? (
                <span className={styles.muted}>
                  {t('audio.channels', {
                    inputs: input.channels ?? '—',
                    outputs: output.channels ?? '—',
                  })}
                </span>
              ) : null}
            </div>
            {ready && exclusive && !input ? (
              <p
                className={styles.warning}
                data-testid="audio-exclusive-cannot"
              >
                {t('audio.method.exclusiveCannot')}
              </p>
            ) : meters?.input?.lost ? (
              <p className={styles.warning} data-testid="audio-input-lost">
                {t('audio.inputLost')}
              </p>
            ) : null}
          </div>
        </div>
        {meters?.outputLost ? (
          <p className={styles.warning} role="alert">
            {t('audio.outputLost')}
          </p>
        ) : hello?.fallback ? (
          <p className={styles.warning} data-testid="audio-fallback">
            {t('audio.fallback')}
          </p>
        ) : null}
      </section>

      <section className={styles.card} aria-labelledby={`${id}-latency`}>
        <h4 id={`${id}-latency`} className={styles.heading}>
          {t('audio.latency.heading')}
        </h4>
        <div className={styles.grid}>
          <label className={styles.label} htmlFor={`${id}-rate`}>
            {t('audio.sampleRate')}
          </label>
          <div>
            <select
              id={`${id}-rate`}
              className={styles.select}
              value={settings?.sampleRate ?? ''}
              disabled={!ready || busy || measuring}
              onChange={(e) =>
                void change({
                  sampleRate: e.target.value ? Number(e.target.value) : null,
                })
              }
            >
              <option value="">
                {t('audio.rateDefault', {
                  rate: sampleRateLabel(output?.defaultSampleRate ?? 48000),
                })}
              </option>
              {rateChoices(output).map((r) => (
                <option key={r} value={r}>
                  {sampleRateLabel(r)}
                </option>
              ))}
            </select>
          </div>

          <label className={styles.label} htmlFor={`${id}-buffer`}>
            {t('audio.buffer')}
          </label>
          <div>
            <div className={styles.inline}>
              <select
                id={`${id}-buffer`}
                className={styles.select}
                value={settings?.bufferFrames ?? ''}
                disabled={!ready || busy || measuring}
                onChange={(e) =>
                  void change({
                    bufferFrames: e.target.value
                      ? Number(e.target.value)
                      : null,
                  })
                }
              >
                <option value="">{t('audio.bufferDefault')}</option>
                {BUFFER_CHOICES.map((f) => (
                  <option key={f} value={f}>
                    {t('audio.bufferFrames', { frames: f })}
                  </option>
                ))}
              </select>
              <span className={styles.latency} data-testid="audio-latency">
                {latency !== null && running
                  ? t('audio.latencyMs', { ms: latency.toFixed(1) })
                  : t('audio.latencyUnknown')}
              </span>
            </div>
            <p className={styles.hint}>{t('audio.sharedPeriod')}</p>
          </div>

          <span className={styles.label}>{t('audio.underruns')}</span>
          <div className={styles.inline}>
            <span
              className={underruns > 0 ? styles.wait : styles.on}
              data-testid="audio-underruns"
            >
              {t('audio.underrunsCount', { count: underruns })}
            </span>
            <span className={styles.hint}>{t('audio.underrunsHint')}</span>
          </div>

          <span className={styles.label}>{t('audio.engine')}</span>
          <div className={styles.inline}>
            <span className={stateClass} data-testid="audio-state">
              {status
                ? t(AUDIO_STATE_LABELS[status.state])
                : t('audio.loading')}
            </span>
            <Button
              variant="secondary"
              disabled={busy || measuring}
              onClick={() => void restart()}
            >
              {t('audio.restart')}
            </Button>
            <span className={styles.hint}>{t('audio.engineNote')}</span>
          </div>
        </div>
      </section>

      <section className={styles.card} aria-labelledby={`${id}-test`}>
        <h4 id={`${id}-test`} className={styles.heading}>
          {t('audio.test.heading')}
        </h4>
        <div className={styles.inline}>
          <Button
            variant="secondary"
            disabled={!running || measuring || Boolean(hello?.error)}
            aria-pressed={tone}
            onClick={() => void toggleTone()}
          >
            {t(tone ? 'audio.test.toneStop' : 'audio.test.tone')}
          </Button>
          <Button
            variant="secondary"
            disabled={!running || measuring}
            aria-pressed={level}
            onClick={() => void toggleLevel()}
          >
            {t(level ? 'audio.test.inputLevelStop' : 'audio.test.inputLevel')}
          </Button>
          <Button
            variant="secondary"
            disabled={!running || measuring || Boolean(hello?.error)}
            onClick={() => void measure()}
          >
            {t('audio.test.loopback')}
          </Button>
        </div>
        {level || measuring ? (
          <div className={styles.inline} data-testid="audio-input-level">
            <span className={styles.muted}>{t('audio.test.levelLabel')}</span>
            <span className={styles.level} aria-hidden="true">
              <span
                className={styles.levelFill}
                style={{ width: `${meterPercent(inputPeak)}%` }}
              />
            </span>
            <span className={styles.latency}>{dbLabel(inputPeak)}</span>
            {meters?.input?.clipped ? (
              <span className={styles.wait}>{t('audio.test.clipped')}</span>
            ) : null}
          </div>
        ) : null}
        <p className={styles.hint} data-testid="audio-offset">
          {measuring
            ? t('audio.test.measuring')
            : measured ||
              (offset === null
                ? t('audio.test.offsetNone')
                : t('audio.test.offsetNow', { ms: offset.toFixed(1) }))}
        </p>
        <p className={styles.hint}>{t('audio.test.howTo')}</p>
      </section>

      {settings ? (
        <SyncroomSettings
          engine={engine}
          initial={settings.send ?? DEFAULT_SEND}
          input={input}
          sampleRate={running && !hello?.error ? hello?.sampleRate : undefined}
          levels={running ? meters?.input?.channels : undefined}
          disabled={measuring}
          say={say}
        />
      ) : null}
    </>
  );
}
