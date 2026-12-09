/**
 * A setlist opened on the tablet (#178; canvas 「セットリストの画面案（Web
 * 版）」 board 4): its songs in order with this setlist's settings, 「この曲
 * から」 per song and 「▶ 演奏を始める」. View only: making and editing is
 * on the PC. A song not in the list says it is skipped when playing.
 */
import { useMemo } from 'react';
import { bandsetMeta, parseBandset } from '../../lib/bandset';
import {
  UNTITLED_SET,
  entryKey,
  entryTempo,
  nextLabel,
  setKindLabel,
} from '../../lib/setlist';
import type { SongEntry } from '../../lib/syncTypes';
import { displayKey, formatTranspose, transposeKey } from '../../lib/transpose';
import { Button } from '../Button/Button';
import styles from './SetView.module.css';

export type SetViewProps = {
  text: string;
  songs: readonly SongEntry[];
  onBack: () => void;
  /** Plays the `at`-th song (1-based). */
  onPlay: (at: number) => void;
};

/** 「次はすぐ続ける」「次は 8 秒あける」 (a space before a number). */
function afterNext(label: string): string {
  return /^\d/.test(label) ? `次は ${label}` : `次は${label}`;
}

export function SetView({ text, songs, onBack, onPlay }: SetViewProps) {
  const set = useMemo(() => parseBandset(text), [text]);
  const byId = useMemo(
    () => new Map(songs.map((s) => [s.songId, s] as const)),
    [songs],
  );
  const title = bandsetMeta(set, 'title') || UNTITLED_SET;
  const first = set.songs.findIndex((s) => byId.has(s.song));

  return (
    <div className={styles.root} data-testid="set-view">
      <header className={styles.top}>
        <Button variant="ghost" onClick={onBack}>
          ‹ 一覧
        </Button>
        <h1 className={styles.heading}>{title}</h1>
        <span className={styles.sub}>
          {setKindLabel(bandsetMeta(set, 'kind'))} ・ {set.songs.length} 曲
        </span>
      </header>
      <main className={styles.main}>
        {set.songs.length === 0 ? (
          <p className={styles.empty}>
            まだ曲がありません。PC で曲を加えると、ここに出ます。
          </p>
        ) : (
          <ol className={styles.list}>
            {set.songs.map((s, i) => {
              const entry = byId.get(s.song);
              const name = entry?.title ?? (s.title || '（曲名なし）');
              const last = i === set.songs.length - 1;
              if (!entry) {
                return (
                  <li
                    key={i}
                    className={styles.row}
                    data-testid={`set-song-${i}`}
                  >
                    <span className={styles.num}>{i + 1}</span>
                    <span className={styles.body}>
                      <strong className={styles.missingTitle}>{name}</strong>
                      <span className={styles.warn}>
                        この曲が見つかりません。演奏では飛ばします。
                      </span>
                    </span>
                  </li>
                );
              }
              const key = entryKey(entry);
              const t = s.transpose ?? 0;
              const to = key && t !== 0 ? transposeKey(key, t) : null;
              const songTempo = entryTempo(entry);
              const facts = [
                key
                  ? `キー ${displayKey(key)}${to ? ` → ${displayKey(to)}` : ''}`
                  : '',
                s.tempo !== undefined
                  ? `テンポ ${s.tempo}${songTempo !== undefined ? `（曲は ${songTempo}）` : ''}`
                  : songTempo !== undefined
                    ? `テンポ ${songTempo}`
                    : '',
                last ? '最後の曲' : afterNext(nextLabel(s.next)),
                s.memo ? `メモ: ${s.memo}` : '',
              ].filter(Boolean);
              return (
                <li
                  key={i}
                  className={styles.row}
                  data-testid={`set-song-${i}`}
                >
                  <span className={styles.num}>{i + 1}</span>
                  <span className={styles.body}>
                    <strong className={styles.title}>{name}</strong>
                    <span className={styles.sub}>{facts.join(' ・ ')}</span>
                  </span>
                  {t !== 0 ? (
                    <span className={styles.chip}>
                      移調 {formatTranspose(t)}
                    </span>
                  ) : null}
                  <Button
                    onClick={() => onPlay(i + 1)}
                    aria-label={`${i + 1} 曲目「${name}」から演奏する`}
                  >
                    この曲から
                  </Button>
                </li>
              );
            })}
          </ol>
        )}
      </main>
      <footer className={styles.foot}>
        <span className={styles.sub}>
          移調とテンポはこのセットリストの中だけの設定です。曲は書き換えません。
        </span>
        <Button
          variant="primary"
          disabled={first < 0}
          onClick={() => onPlay(first + 1)}
        >
          ▶ 演奏を始める
        </Button>
      </footer>
    </div>
  );
}
