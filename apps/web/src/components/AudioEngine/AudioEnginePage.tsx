import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button/Button';
import {
  SPIKE_PROJECTS,
  STATE_LABELS,
  bufferMs,
  dbLabel,
  meterPercent,
  positionLabel,
  type EngineCommands,
  type EngineMethod,
  type EngineStatus,
} from '../../lib/engine/engine';
import styles from './AudioEngine.module.css';

/** How often the page reads the engine's state and meters while shown. */
export const STATUS_EVERY_MS = 50;
const PINGS = 20;

export type AudioEnginePageProps = {
  engine: EngineCommands;
};

type ProjectBus = {
  click: boolean;
  tone: boolean;
  mute: boolean;
  /** 0 … 100 (%). */
  gain: number;
};

const INITIAL_BUSES: Record<string, ProjectBus> = {
  [SPIKE_PROJECTS[0].id]: { click: true, tone: false, mute: false, gain: 100 },
  [SPIKE_PROJECTS[1].id]: { click: false, tone: false, mute: false, gain: 100 },
};

function Meter({ label, peaks }: { label: string; peaks: [number, number] }) {
  const loudest = Math.max(peaks[0], peaks[1]);
  return (
    <div className={styles.meter}>
      <span className={styles.meterLabel}>{label}</span>
      <div
        className={styles.meterBars}
        role="meter"
        aria-label={`${label} のレベル`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(meterPercent(loudest))}
        aria-valuetext={dbLabel(loudest)}
      >
        {peaks.map((p, i) => (
          <span key={i} className={styles.meterTrack}>
            <span
              className={styles.meterFill}
              style={{ width: `${meterPercent(p)}%` }}
            />
          </span>
        ))}
      </div>
      <span className={styles.meterDb}>{dbLabel(loudest)}</span>
    </div>
  );
}

/**
 * 設定 › オーディオ during the D4 spike (#226): the separate engine
 * process — its state and output, transport (play / stop / tempo,
 * position), two projects summed into one master with their meters, and
 * the crash test (「エンジンを落とす」 → the app stays, the engine comes
 * back with its settings). D5 turns it into the real audio settings.
 */
export function AudioEnginePage({ engine }: AudioEnginePageProps) {
  const id = useId();
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [live, setLive] = useState('');
  const [bpm, setBpm] = useState(120);
  const [beats, setBeats] = useState(4);
  const [buses, setBuses] = useState(INITIAL_BUSES);
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  // Sent 「落とす」 and the engine still looks running: it may take a
  // second to be seen (the desktop notices silence after 1 s).
  const [crashSent, setCrashSent] = useState(false);
  const lastState = useRef<EngineStatus['state'] | null>(null);

  const say = (text: string) =>
    setLive((prev) => (prev === text ? `${text} ` : text));

  const call = async (
    method: EngineMethod,
    params?: Record<string, unknown>,
  ): Promise<boolean> => {
    try {
      await engine.call(method, params);
      return true;
    } catch (e) {
      say(`エンジンに伝えられませんでした（${String(e)}）`);
      return false;
    }
  };

  // Start the engine and give it the two projects and the tempo once.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const s = await engine.start();
        if (cancelled) return;
        lastState.current = s.state;
        setStatus(s);
        if (s.state !== 'running') return;
        await engine.call('transport.tempo', { bpm: 120, beatsPerBar: 4 });
        for (const p of SPIKE_PROJECTS) {
          const b = INITIAL_BUSES[p.id];
          await engine.call('project.set', {
            id: p.id,
            click: b.click,
            tone: b.tone,
            mute: b.mute,
            gain: b.gain / 100,
          });
        }
      } catch (e) {
        if (!cancelled) say(`エンジンを起動できませんでした（${String(e)}）`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [engine]);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setInterval(() => {
      void engine
        .status()
        .then((s) => {
          if (cancelled) return;
          const was = lastState.current;
          lastState.current = s.state;
          if (s.state !== 'running') setCrashSent(false);
          if (was && was !== s.state) {
            if (s.state === 'restarting')
              say('エンジンが落ちました。再起動しています');
            if (s.state === 'down')
              say('エンジンが何度も落ちたため、止めました');
            if (s.state === 'running' && was !== 'starting') {
              say('エンジンが戻りました');
            }
          }
          setStatus(s);
        })
        .catch(() => {});
    }, STATUS_EVERY_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine]);

  const running = status?.state === 'running';
  const output = running && !status?.hello?.error;
  const meters = status?.meters ?? null;
  const hello = status?.hello ?? null;

  const changeBus = (project: string, change: Partial<ProjectBus>) => {
    const next = { ...buses[project], ...change };
    setBuses({ ...buses, [project]: next });
    const params: Record<string, unknown> = { id: project };
    for (const [k, v] of Object.entries(change)) {
      params[k] = k === 'gain' ? (v as number) / 100 : v;
    }
    void call('project.set', params);
  };

  const changeTempo = (nextBpm: number, nextBeats: number) => {
    setBpm(nextBpm);
    setBeats(nextBeats);
    if (nextBpm >= 20 && nextBpm <= 400) {
      void call('transport.tempo', { bpm: nextBpm, beatsPerBar: nextBeats });
    }
  };

  const measurePing = async () => {
    const times: number[] = [];
    for (let i = 0; i < PINGS; i++) {
      const t = performance.now();
      if (!(await call('engine.ping'))) return;
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    setPingMs(median);
    say(`往復 ${median.toFixed(1)} ms（${PINGS} 回の中央値）`);
  };

  // The state change says it (「エンジンが落ちました…」): one message.
  const crash = async () => {
    setCrashSent(true);
    if (!(await call('debug.crash'))) setCrashSent(false);
  };

  const restart = async () => {
    setBusy(true);
    try {
      const s = await engine.restart();
      lastState.current = s.state;
      setStatus(s);
      say('エンジンを再起動しました');
    } catch (e) {
      say(`再起動できませんでした（${String(e)}）`);
    } finally {
      setBusy(false);
    }
  };

  const stateClass = running
    ? styles.on
    : status?.state === 'down'
      ? styles.off
      : styles.wait;

  return (
    <>
      <p className={styles.live} aria-live="polite" data-testid="engine-live">
        {live}
      </p>
      <p className={styles.hint}>
        D4 の試験用ページです。音は別のプロセス（ice-engine）で鳴らし、
        アプリとはコマンドとメーターの値だけをやりとりします。
      </p>

      <section className={styles.card} aria-labelledby={`${id}-engine`}>
        <h4 id={`${id}-engine`} className={styles.heading}>
          エンジン
        </h4>
        <div className={styles.grid}>
          <span className={styles.muted}>状態</span>
          <div className={styles.inline} data-testid="engine-state">
            <span className={stateClass}>
              {status ? STATE_LABELS[status.state] : '調べています…'}
            </span>
          </div>
          <span className={styles.muted}>出力</span>
          <span data-testid="engine-output">
            {hello
              ? hello.error
                ? hello.error
                : `${hello.device}（${hello.host}・共有モード）`
              : '—'}
          </span>
          <span className={styles.muted}>サンプルレート</span>
          <span>{hello?.sampleRate ? `${hello.sampleRate} Hz` : '—'}</span>
          <span className={styles.muted}>バッファ</span>
          <span data-testid="engine-buffer">
            {meters && hello?.sampleRate
              ? `${meters.bufferFrames} フレーム（${bufferMs(meters.bufferFrames, hello.sampleRate)}）`
              : '—'}
            {meters && meters.underruns > 0
              ? ` ・ 音切れ ${meters.underruns} 回`
              : ''}
          </span>
          <span className={styles.muted}>往復時間</span>
          <div className={styles.inline}>
            <span data-testid="engine-ping">
              {pingMs === null ? '—' : `${pingMs.toFixed(1)} ms`}
            </span>
            <Button
              variant="secondary"
              disabled={!running}
              onClick={() => void measurePing()}
            >
              測る
            </Button>
          </div>
          <span className={styles.muted}>落ちた回数</span>
          <span data-testid="engine-crashes">
            {status ? `${status.crashes} 回` : '—'}
            {status?.lastExit ? ` ・ 最後：${status.lastExit}` : ''}
            {status?.restartMs != null
              ? ` ・ 再起動 ${status.restartMs} ms`
              : ''}
          </span>
        </div>
        {meters?.outputLost ? (
          <p className={styles.error} role="alert">
            出力の機器が外れました。エンジンを再起動してください。
          </p>
        ) : null}
        <div className={styles.inline}>
          <Button
            variant="danger"
            disabled={!running || crashSent}
            onClick={() => void crash()}
          >
            エンジンを落とす（試験）
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => void restart()}
          >
            再起動
          </Button>
        </div>
        <p className={styles.hint}>
          落ちたエンジンは自動で起動し直し、テンポとプロジェクトの設定を受け取り直します（再生は止まったまま）。1
          分に 3 回を超えて落ちたときは、「再起動」を押すまで待ちます。
        </p>
      </section>

      <section className={styles.section} aria-labelledby={`${id}-transport`}>
        <h4 id={`${id}-transport`} className={styles.heading}>
          再生
        </h4>
        <div className={styles.inline}>
          <Button
            variant="primary"
            disabled={!output || meters?.playing}
            onClick={() => void call('transport.play')}
          >
            ▶ 再生
          </Button>
          <Button
            variant="secondary"
            disabled={!output || !meters?.playing}
            onClick={() => void call('transport.stop')}
          >
            ■ 停止
          </Button>
          <Button
            variant="secondary"
            disabled={!output}
            onClick={() => void call('transport.seek', { seconds: 0 })}
          >
            ⏮ 先頭へ
          </Button>
          <label className={styles.field}>
            テンポ
            <input
              type="number"
              min={20}
              max={400}
              value={bpm}
              disabled={!output}
              onChange={(e) => changeTempo(Number(e.target.value), beats)}
            />
          </label>
          <label className={styles.field}>
            拍子
            <select
              value={beats}
              disabled={!output}
              onChange={(e) => changeTempo(bpm, Number(e.target.value))}
            >
              {[2, 3, 4, 6].map((b) => (
                <option key={b} value={b}>
                  {b}/4
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className={styles.position} data-testid="engine-position">
          {positionLabel(meters?.seconds ?? 0, bpm, beats)}
        </p>
        <Meter label="マスター" peaks={meters?.master ?? [0, 0]} />
      </section>

      <section className={styles.section} aria-labelledby={`${id}-projects`}>
        <h4 id={`${id}-projects`} className={styles.heading}>
          プロジェクト（1 つのマスターにまとめて鳴らす）
        </h4>
        {SPIKE_PROJECTS.map((p) => {
          const b = buses[p.id];
          return (
            <div
              key={p.id}
              className={styles.project}
              data-testid={`engine-project-${p.id}`}
            >
              <div className={styles.inline}>
                <strong>{p.label}</strong>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={b.click}
                    disabled={!output}
                    onChange={(e) =>
                      changeBus(p.id, { click: e.target.checked })
                    }
                  />
                  クリック
                </label>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={b.tone}
                    disabled={!output}
                    onChange={(e) =>
                      changeBus(p.id, { tone: e.target.checked })
                    }
                  />
                  テスト音（{p.tone}）
                </label>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={b.mute}
                    disabled={!output}
                    onChange={(e) =>
                      changeBus(p.id, { mute: e.target.checked })
                    }
                  />
                  ミュート
                </label>
                <label className={styles.field}>
                  音量
                  <input
                    type="range"
                    min={0}
                    max={150}
                    value={b.gain}
                    disabled={!output}
                    aria-valuetext={`${b.gain}%`}
                    onChange={(e) =>
                      changeBus(p.id, { gain: Number(e.target.value) })
                    }
                  />
                  <span className={styles.muted}>{b.gain}%</span>
                </label>
              </div>
              <Meter label={p.label} peaks={meters?.projects[p.id] ?? [0, 0]} />
            </div>
          );
        })}
      </section>
    </>
  );
}
