import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '../Button/Button';
import { Tabs } from '../Tabs/Tabs';
import { useT } from '../../hooks/useT';
import {
  MIDI_ACTIONS,
  TALK_ACTION,
  type MidiActionGroup,
  triggerLabel,
  type MidiAction,
  type MidiCommands,
  type MidiDevices,
  type MidiMappings,
} from '../../lib/midi/midi';
import styles from './MidiSettings.module.css';

export type MidiSettingsPageProps = {
  midi: MidiCommands;
};

/**
 * 設定 › MIDI・操作の割り当て (#217, D2; canvas 「足りなかった画面
 * （デスクトップ）」 SetMidi): the MIDI inputs found and the actions with
 * their controls, in the canvas' tabs セッションモード (D5-3b) / すべての画面
 * (the viewer's). 「学習」 waits for a control to move; the
 * mappings are this device's (the desktop saves them), never the song's.
 * A page of the desktop settings (#216); leaving it while a learn waits
 * cancels the learn.
 */
export function MidiSettingsPage({ midi }: MidiSettingsPageProps) {
  const id = useId();
  const t = useT();
  const [group, setGroup] = useState<MidiActionGroup>('session');
  const [devices, setDevices] = useState<MidiDevices | null>(null);
  const [scanning, setScanning] = useState(false);
  const [mappings, setMappings] = useState<MidiMappings | null>(null);
  const [learning, setLearning] = useState<MidiAction | null>(null);
  const [live, setLive] = useState('');
  const [error, setError] = useState<string | null>(null);
  const learningRef = useRef<MidiAction | null>(null);

  const scan = async () => {
    setScanning(true);
    try {
      setDevices(await midi.devices());
    } catch (e) {
      setDevices({ inputs: [], error: String(e) });
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void Promise.all([midi.devices(), midi.mappings()])
      .then(([d, m]) => {
        if (cancelled) return;
        setDevices(d);
        setMappings(m);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [midi]);

  // Leaving while a learn waits: stop it, or the next press is taken.
  useEffect(
    () => () => {
      if (learningRef.current) void midi.cancelLearn();
    },
    [midi],
  );

  const labelOf = (action: MidiAction) => {
    const key = MIDI_ACTIONS.find((a) => a.id === action)?.label;
    return key ? t(key) : action;
  };

  const learn = async (action: MidiAction) => {
    setError(null);
    learningRef.current = action;
    setLearning(action);
    setLive(
      `「${labelOf(action)}」に割り当てるコントローラーを動かしてください`,
    );
    try {
      const mapping = await midi.learn(action);
      // A newer learn (another row) replaced this one: it reports itself.
      if (learningRef.current !== action) return;
      if (mapping) {
        setMappings(await midi.mappings());
        setLive(
          `「${labelOf(action)}」を ${triggerLabel(mapping.trigger)} に割り当てました`,
        );
      } else {
        setLive('学習をやめました');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      if (learningRef.current === action) {
        learningRef.current = null;
        setLearning(null);
      }
    }
  };

  const stopLearning = () => {
    void midi.cancelLearn();
  };

  const clear = async (action: MidiAction) => {
    setError(null);
    try {
      setMappings(await midi.clear(action));
      setLive(`「${labelOf(action)}」の割り当てを外しました`);
    } catch (e) {
      setError(String(e));
    }
  };

  const table = (g: MidiActionGroup) => (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">操作</th>
            <th scope="col">機器</th>
            <th scope="col">送られてくるもの</th>
            <th scope="col">
              <span className={styles.visuallyHidden}>学習</span>
            </th>
            <th scope="col">
              <span className={styles.visuallyHidden}>外す</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {MIDI_ACTIONS.filter((a) => a.group === g).map(({ id }) => {
            const label = labelOf(id);
            const mapping = mappings?.mappings.find((m) => m.action === id);
            const isLearning = learning === id;
            return (
              <tr key={id} data-testid={`midi-row-${id}`}>
                <th scope="row" className={styles.action}>
                  {label}
                </th>
                <td>{isLearning ? '—' : (mapping?.device ?? '—')}</td>
                <td>
                  {isLearning ? (
                    <span className={styles.learning}>
                      ● 学習中：コントローラーを動かしてください…
                    </span>
                  ) : mapping ? (
                    <>
                      <span className={styles.trigger}>
                        {triggerLabel(mapping.trigger)}
                      </span>
                      {id === TALK_ACTION ? (
                        <span className={styles.how}>
                          {t(
                            mapping.trigger.kind === 'program'
                              ? 'midi.talk.toggle'
                              : 'midi.talk.held',
                          )}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span className={styles.muted}>未割り当て</span>
                  )}
                </td>
                <td>
                  {isLearning ? (
                    <Button variant="secondary" onClick={stopLearning}>
                      やめる
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => void learn(id)}
                      disabled={mappings === null}
                      aria-label={`「${label}」を学習`}
                    >
                      学習
                    </Button>
                  )}
                </td>
                <td>
                  {mapping && !isLearning ? (
                    <button
                      type="button"
                      className={styles.remove}
                      onClick={() => void clear(id)}
                      aria-label={`「${label}」の割り当てを外す`}
                    >
                      ×
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      <p className={styles.live} aria-live="polite" data-testid="midi-live">
        {live}
      </p>
      <section className={styles.card} aria-labelledby={`${id}-devices`}>
        <h4 id={`${id}-devices`} className={styles.heading}>
          つながっている機器
        </h4>
        <div className={styles.grid}>
          <span className={styles.muted}>MIDI 入力</span>
          <div className={styles.inline} data-testid="midi-inputs">
            {devices === null ? (
              <span className={styles.muted}>調べています…</span>
            ) : devices.inputs.length === 0 ? (
              <span className={styles.muted}>見つかりません</span>
            ) : (
              devices.inputs.map((name, i) => (
                <span key={`${name}-${i}`} className={styles.chip}>
                  {name}
                </span>
              ))
            )}
          </div>
          <span className={styles.muted}>新しい機器</span>
          <div className={styles.inline}>
            <Button
              variant="secondary"
              onClick={() => void scan()}
              disabled={scanning || learning !== null}
            >
              {scanning ? '探しています…' : '機器を探す'}
            </Button>
            <span className={styles.hint}>
              つないだあとに押すと、USB の MIDI 機器を読み直します
            </span>
          </div>
        </div>
        {devices?.error ? (
          <p className={styles.error} role="alert">
            MIDI 機器を開けませんでした: {devices.error}
          </p>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby={`${id}-mappings`}>
        <h4 id={`${id}-mappings`} className={styles.heading}>
          割り当て
        </h4>
        <Tabs
          label={t('midi.tabs')}
          tabs={(['session', 'all'] as const).map((g) => ({
            id: g,
            label: t(g === 'session' ? 'midi.tab.session' : 'midi.tab.all'),
            content: table(g),
          }))}
          selected={group}
          onSelect={setGroup}
        />
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
        <p className={styles.hint}>
          {group === 'session'
            ? t('midi.hint.session')
            : 'ビューアーと演奏モードで使えます。割り当てはこの端末に保存し、曲には入れません。キーボードとして動くペダル（← → や Space を送るもの）は、割り当てなしでそのまま使えます。'}
        </p>
      </section>
    </>
  );
}
