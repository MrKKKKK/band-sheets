import { useEffect, useRef, useState } from 'react';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import {
  MIDI_ACTIONS,
  triggerLabel,
  type MidiAction,
  type MidiCommands,
  type MidiDevices,
  type MidiMappings,
} from '../../lib/midi/midi';
import styles from './MidiSettings.module.css';

export type MidiSettingsDialogProps = {
  open: boolean;
  onClose: () => void;
  midi: MidiCommands;
};

/**
 * 設定 › MIDI・操作の割り当て (#217, D2; canvas 「足りなかった画面
 * （デスクトップ）」 SetMidi): the MIDI inputs found and the viewer's
 * actions with their controls. 「学習」 waits for a control to move; the
 * mappings are this device's (the desktop saves them), never the song's.
 * The page content is meant to move into D1's settings dialog (#216).
 */
export function MidiSettingsDialog({
  open,
  onClose,
  midi,
}: MidiSettingsDialogProps) {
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
    if (!open) return;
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
  }, [open, midi]);

  // Leaving while a learn waits: stop it, or the next press is taken.
  useEffect(
    () => () => {
      if (learningRef.current) void midi.cancelLearn();
    },
    [midi],
  );

  const labelOf = (action: MidiAction) =>
    MIDI_ACTIONS.find((a) => a.id === action)?.label ?? action;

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

  const close = () => {
    if (learningRef.current) void midi.cancelLearn();
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title="MIDI・操作の割り当て"
      size="lg"
      footer={<Button onClick={close}>閉じる</Button>}
    >
      <p className={styles.live} aria-live="polite" data-testid="midi-live">
        {live}
      </p>
      <section className={styles.card} aria-labelledby="midi-devices">
        <h3 id="midi-devices" className={styles.heading}>
          つながっている機器
        </h3>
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

      <section className={styles.section} aria-labelledby="midi-mappings">
        <h3 id="midi-mappings" className={styles.heading}>
          割り当て
        </h3>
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
              {MIDI_ACTIONS.map(({ id, label }) => {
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
                        <span className={styles.trigger}>
                          {triggerLabel(mapping.trigger)}
                        </span>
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
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
        <p className={styles.hint}>
          ビューアーと演奏モードで使えます。割り当てはこの端末に保存し、曲には入れません。キーボードとして動くペダル（←
          → や Space を送るもの）は、割り当てなしでそのまま使えます。
        </p>
      </section>
    </Dialog>
  );
}
