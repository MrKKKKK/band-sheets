import { useId, useState, type ReactNode, type Ref } from 'react';
import type { HumTarget } from '../../lib/import/humImport';
import type { ImportNotice } from '../../lib/import/importErrors';
import type { TimeSig } from '../../lib/melody';
import { Button } from '../Button/Button';
import styles from './HumSetup.module.css';

/** What S2 asks for, besides the source. */
export interface HumSetupValue {
  label: string;
  /** Quarter notes per minute, like the song's `{tempo}`. */
  tempo: number;
  /** '' = no key. */
  key: string;
  bar: number;
  beat: number;
}

/**
 * Where the singing comes from: everything in S2 that depends on it. HumSetup only lays these out, so the
 * screen decides what the first card holds (a picked file, or the mic: screens/humFileSource.tsx,
 * screens/humMicSource.tsx).
 */
export interface HumSource {
  /** The first card's body. */
  field: ReactNode;
  /** 「解析する」 may start: chosen and fully read (not still probing). */
  ready: boolean;
  /** The summary card's source row: its label (e.g. 「ファイル」) and value. */
  summaryLabel: string;
  summary: string;
  /** One more summary row under it (the mic take's input latency). */
  summaryExtra?: { label: string; value: string };
  /** The primary button (e.g. 「解析する」). */
  startLabel: string;
  /** The text under 「解析する」 when idle. */
  hint: string;
  /** The error's action to choose again (e.g. 「別のファイルを選ぶ」). */
  retake: { label: string; onClick: () => void };
  /** The `<li>`s of the 「録り方」 card; none = no card. */
  how?: ReactNode;
  /** The note under 「歌い始めの場所」. */
  startNote: string;
  /** The tempo / time signature the analysis will use when not S2's fields (a mic take: the clicks'). */
  meter?: { tempo: number; ts: TimeSig };
  /** Recording in progress (count-in, recording, finishing): 「やめて戻る」 is hidden. */
  locked?: boolean;
}

export type HumSetupProps = {
  songTitle: string;
  /** Shown only when the song has more than one melody part. */
  partName?: string;
  targets: HumTarget[];
  /** The section's time signature (fixed: the draft is written in it). */
  ts: TimeSig;
  value: HumSetupValue;
  onChange: (value: HumSetupValue) => void;
  source: HumSource;
  /** Error / 「中止しました」 above the form (texts from importErrors.ts). */
  notice: ImportNotice | null;
  noticeRef?: Ref<HTMLDivElement>;
  /** The progress card while analysing (the form is then disabled). */
  progress?: ReactNode;
  onStart: () => void;
  onBack: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
  /**
   * 鼻歌で残す (#205): the draft makes a new sketch: no section field, and the
   * tempo and key go into the sketch's song info.
   */
  sketch?: boolean;
};

const TEMPO_RANGE = { min: 40, max: 240 } as const;

/** Keys offered in S2 (the song's own key is added when it is not among them). */
const KEYS = [
  'C',
  'G',
  'D',
  'A',
  'E',
  'B',
  'F#',
  'Db',
  'Ab',
  'Eb',
  'Bb',
  'F',
  'Am',
  'Em',
  'Bm',
  'F#m',
  'C#m',
  'G#m',
  'Dm',
  'Gm',
  'Cm',
  'Fm',
  'Bbm',
  'Ebm',
];
const BARS = 16;

const displayKey = (k: string) => k.replace('#', '♯').replace(/b(?=m?$)/, '♭');

function targetLabel(t: HumTarget): string {
  if (!t.writable) return `${t.label}（この画面では入れられません）`;
  return t.notes > 0
    ? `${t.label}（${t.bars} 小節）`
    : `${t.label}（まだ音符なし）`;
}

/**
 * S2 「鼻歌から下書きを作る」 (docs/audio-integration-plan.md §4, sketch D2): the recording, where it goes, the
 * song info it is analysed with, where the singing starts, and how to record (always shown). A summary card on
 * the right with 「解析する」. Presentational: the screen owns the state and the one live region.
 */
export function HumSetup({
  songTitle,
  partName,
  targets,
  ts,
  value,
  onChange,
  source,
  notice,
  noticeRef,
  progress,
  onStart,
  onBack,
  headingRef,
  sketch = false,
}: HumSetupProps) {
  const id = useId();
  const busy = progress !== undefined && progress !== null;
  const set = (patch: Partial<HumSetupValue>) =>
    onChange({ ...value, ...patch });
  const keys =
    value.key && !KEYS.includes(value.key) ? [value.key, ...KEYS] : KEYS;
  const target = targets.find((t) => t.label === value.label);
  const canStart = !busy && source.ready && !!target?.writable;
  /** The tempo field while typing; checked and clamped on blur / Enter (null = not editing). */
  const [tempoText, setTempoText] = useState<string | null>(null);
  const commitTempo = () => {
    if (tempoText === null) return;
    const n = Number(tempoText);
    setTempoText(null);
    if (tempoText.trim() !== '' && Number.isFinite(n) && n > 0)
      set({ tempo: tempo(n) });
  };
  const tempo = (n: number) =>
    Math.min(TEMPO_RANGE.max, Math.max(TEMPO_RANGE.min, Math.round(n)));
  const where = sketch
    ? '新しいスケッチ'
    : `${songTitle}${partName ? ` / ${partName}` : ''} / ${value.label}`;
  const start = `${value.bar} 小節目の ${value.beat} 拍目`;
  const summaryMeter = source.meter ?? { tempo: value.tempo, ts };

  return (
    <div className={styles.layout}>
      <main className={styles.main}>
        <div className={styles.titleRow}>
          <h1 ref={headingRef} tabIndex={-1} className={styles.h1}>
            {sketch ? '鼻歌でスケッチを残す' : '鼻歌から下書きを作る'}
          </h1>
          <span className={styles.badge}>下書き</span>
        </div>
        <p className={styles.draftNote}>
          歌った声から、メロディの<strong>高さと長さのおおよその下書き</strong>
          を作ります。正確な書き起こしではありません。次の画面で、録音と聞き比べながら直せます。
          <span className={styles.muted}>
            {' '}
            音は、この端末の外には出ません。
          </span>
        </p>

        {progress}

        {notice ? (
          <div
            ref={noticeRef}
            tabIndex={-1}
            className={notice.severity === 'error' ? styles.error : styles.info}
            data-testid="import-notice"
            data-severity={notice.severity}
          >
            <p className={styles.noticeText}>{notice.message}</p>
            {notice.severity === 'error' ? (
              <div className={styles.actions}>
                <Button onClick={source.retake.onClick}>
                  {source.retake.label}
                </Button>
                {notice.retry ? (
                  <Button
                    variant="primary"
                    onClick={onStart}
                    disabled={!canStart}
                  >
                    もう一度試す
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <fieldset className={styles.fields} disabled={busy}>
          <legend className={styles.srOnly}>解析の内容</legend>
          <section className={styles.card} aria-labelledby={`${id}-file`}>
            <h2 id={`${id}-file`} className={styles.h2}>
              1. 歌の音を受け取る
            </h2>
            {source.field}
          </section>

          <section className={styles.card} aria-labelledby={`${id}-to`}>
            <h2 id={`${id}-to`} className={styles.h2}>
              2. 入れる場所
            </h2>
            {sketch ? (
              <div className={styles.row}>
                <span className={styles.label}>入れ先</span>
                <strong>新しいスケッチ</strong>
                <span className={styles.note}>
                  次の画面の「このスケッチにする」で、スケッチができます。やめて戻ると、何も作りません。
                </span>
              </div>
            ) : (
              <>
                <div className={styles.row}>
                  <span className={styles.label}>曲</span>
                  <strong>{songTitle}</strong>
                  {partName ? (
                    <span className={styles.muted}>パート {partName}</span>
                  ) : null}
                </div>
                <div className={styles.row}>
                  <label htmlFor={`${id}-sec`} className={styles.label}>
                    セクション
                  </label>
                  <select
                    id={`${id}-sec`}
                    className={styles.select}
                    value={value.label}
                    onChange={(e) => set({ label: e.target.value })}
                  >
                    {targets.map((t) => (
                      <option
                        key={t.label}
                        value={t.label}
                        disabled={!t.writable}
                      >
                        {targetLabel(t)}
                      </option>
                    ))}
                  </select>
                  <span className={styles.note}>
                    いま音符が入っているセクションなら、入れる前に確認します。
                  </span>
                </div>
              </>
            )}
          </section>

          <section className={styles.card} aria-labelledby={`${id}-info`}>
            <h2 id={`${id}-info`} className={styles.h2}>
              {sketch ? '3. 歌の設定' : '3. 曲の情報（曲から入れてあります）'}
            </h2>
            <div className={styles.row}>
              <span className={styles.label} id={`${id}-tempo`}>
                テンポ
              </span>
              <span
                className={styles.inline}
                role="group"
                aria-labelledby={`${id}-tempo`}
              >
                <Button
                  aria-label="テンポを 1 下げる"
                  disabled={value.tempo <= TEMPO_RANGE.min}
                  onClick={() => set({ tempo: tempo(value.tempo - 1) })}
                >
                  −
                </Button>
                <input
                  className={styles.number}
                  type="number"
                  aria-label="テンポ（1 分間の 4 分音符の数）"
                  min={TEMPO_RANGE.min}
                  max={TEMPO_RANGE.max}
                  value={tempoText ?? String(value.tempo)}
                  onChange={(e) => setTempoText(e.target.value)}
                  onBlur={commitTempo}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitTempo();
                  }}
                  data-testid="hum-tempo"
                />
                <Button
                  aria-label="テンポを 1 上げる"
                  disabled={value.tempo >= TEMPO_RANGE.max}
                  onClick={() => set({ tempo: tempo(value.tempo + 1) })}
                >
                  ＋
                </Button>
              </span>
              <span className={styles.note}>
                録るときのクリックも、このテンポで鳴らします。
                {sketch ? 'スケッチの曲の情報のテンポにもなります。' : ''}
              </span>
            </div>
            <div className={styles.row}>
              <span className={styles.label}>拍子</span>
              <span className={styles.value} data-testid="hum-meter">
                {ts.num}/{ts.den}
              </span>
              <span className={styles.note}>
                {sketch
                  ? 'スケッチは 4/4 で始めます（曲の情報であとから変えられます）。'
                  : 'セクションの拍子です（曲の情報で変えられます）。'}
              </span>
            </div>
            <div className={styles.row}>
              <label htmlFor={`${id}-key`} className={styles.label}>
                キー
              </label>
              <select
                id={`${id}-key`}
                className={styles.selectSmall}
                value={value.key}
                onChange={(e) => set({ key: e.target.value })}
              >
                <option value="">指定しない</option>
                {keys.map((k) => (
                  <option key={k} value={k}>
                    {displayKey(k)}
                  </option>
                ))}
              </select>
              <span className={styles.note}>
                キーは、♯・♭
                の書き方と、キーにない音を近い音に寄せるのに使います（寄せるかどうかは次の画面で切り替えられます）。「指定しない」なら寄せません。
                {sketch
                  ? '決めたキーは、スケッチの曲の情報のキーにもなります。'
                  : ''}
              </span>
            </div>
          </section>

          <section className={styles.card} aria-labelledby={`${id}-start`}>
            <h2 id={`${id}-start`} className={styles.h2}>
              4. 歌い始めの場所
            </h2>
            <div className={styles.row}>
              <select
                className={styles.selectSmall}
                aria-label="歌い始めの小節"
                value={value.bar}
                onChange={(e) => set({ bar: Number(e.target.value) })}
              >
                {Array.from({ length: BARS }, (_, i) => (
                  <option key={i} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
              </select>
              <span>小節目の</span>
              <select
                className={styles.selectSmall}
                aria-label="歌い始めの拍"
                value={value.beat}
                onChange={(e) => set({ beat: Number(e.target.value) })}
              >
                {Array.from({ length: ts.num }, (_, i) => (
                  <option key={i} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
              </select>
              <span>拍目から歌い始める</span>
            </div>
            <p className={styles.note}>{source.startNote}</p>
          </section>
        </fieldset>

        {source.how ? (
          <section className={styles.card} aria-labelledby={`${id}-how`}>
            <h2 id={`${id}-how`} className={styles.h2}>
              録り方
            </h2>
            <ol className={styles.steps}>{source.how}</ol>
          </section>
        ) : null}
      </main>

      <aside className={styles.side} aria-labelledby={`${id}-sum`}>
        <div className={styles.sideCard}>
          <h2 id={`${id}-sum`} className={styles.h2small}>
            解析の内容
          </h2>
          <dl className={styles.summary}>
            <div>
              <dt>入れ先</dt>
              <dd>{where}</dd>
            </div>
            <div>
              <dt>
                {source.meter ? 'テンポ / 拍子（録音）' : 'テンポ / 拍子'}
              </dt>
              <dd>
                ♩= {summaryMeter.tempo} ・ {summaryMeter.ts.num}/
                {summaryMeter.ts.den}
              </dd>
            </div>
            <div>
              <dt>キー</dt>
              <dd>{value.key ? displayKey(value.key) : '指定しない'}</dd>
            </div>
            <div>
              <dt>歌い始め</dt>
              <dd>{start}</dd>
            </div>
            <div>
              <dt>{source.summaryLabel}</dt>
              <dd>{source.summary}</dd>
            </div>
            {source.summaryExtra ? (
              <div>
                <dt>{source.summaryExtra.label}</dt>
                <dd>{source.summaryExtra.value}</dd>
              </div>
            ) : null}
          </dl>
          <Button
            variant="primary"
            className={styles.wide}
            disabled={!canStart}
            onClick={onStart}
          >
            {busy ? '解析しています…' : source.startLabel}
          </Button>
          <p className={styles.note}>
            {busy ? '解析中は、設定を変えられません。' : source.hint}
          </p>
          {source.locked ? null : (
            <Button className={styles.wide} onClick={onBack}>
              やめて戻る
            </Button>
          )}
        </div>
      </aside>
    </div>
  );
}
