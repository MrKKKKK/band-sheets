/**
 * 「曲を加える」 (canvas board 7): the search is the way in. Empty: the 10
 * most recently updated songs and 「すべての曲を見る（N 曲）」 (every song
 * by title, scrolling inside the panel); a search shows every match. Enter
 * in the search adds the top result.
 */
import { useId, useMemo, useState } from 'react';
import { filterSongs, formatModified, sortSongs } from '../../lib/songIndex';
import type { SongEntry } from '../../lib/syncTypes';
import styles from './SetlistEditor.module.css';

export const RECENT_COUNT = 10;

export type AddSongPanelProps = {
  songs: readonly SongEntry[];
  /** How many times a song is in the setlist already. */
  timesIn: (songId: string) => number;
  onAdd: (song: SongEntry) => void;
  now?: Date;
};

export function AddSongPanel({
  songs,
  timesIn,
  onAdd,
  now,
}: AddSongPanelProps) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(false);
  const searching = query.trim() !== '';
  const shown = useMemo(() => {
    if (searching) return sortSongs(filterSongs(songs, query), 'title');
    if (all) return sortSongs(songs, 'title');
    return sortSongs(songs, 'modified').slice(0, RECENT_COUNT);
  }, [songs, query, searching, all]);

  const subOf = (s: SongEntry) => {
    const n = timesIn(s.songId);
    if (n > 0) return n > 1 ? `入っています（${n} 回）` : '入っています';
    if (s.summary) return s.summary;
    return s.modifiedTime
      ? formatModified(s.modifiedTime, now ?? new Date())
      : '';
  };

  return (
    <aside className={styles.panel} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className={styles.panelHeading}>
        曲を加える
      </h2>
      <input
        type="search"
        className={styles.search}
        aria-label="曲名で検索"
        aria-describedby={`${id}-hint`}
        placeholder={`曲名で検索（${songs.length} 曲）`}
        autoComplete="off"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (searching && shown[0]) onAdd(shown[0]);
        }}
      />
      <span id={`${id}-hint`} className={styles.sub}>
        Enter で一番上の曲を加えます
      </span>
      <span className={styles.listHeading}>
        {searching
          ? `${shown.length} 曲が見つかりました`
          : all
            ? `すべての曲（曲名順・${songs.length} 曲）`
            : '最近更新した曲'}
      </span>
      {shown.length === 0 ? (
        <p className={styles.sub}>
          {searching
            ? `「${query.trim()}」に合う曲がありません`
            : 'まだ曲がありません'}
        </p>
      ) : (
        <ul className={styles.addList} data-testid="add-song-list">
          {shown.map((s) => (
            <li key={s.songId} className={styles.addRow}>
              <span className={styles.stack}>
                <strong>{s.title}</strong>
                <span className={styles.sub}>{subOf(s)}</span>
              </span>
              <button
                type="button"
                className={styles.addButton}
                aria-label={`${s.title}を加える`}
                onClick={() => onAdd(s)}
              >
                加える
              </button>
            </li>
          ))}
        </ul>
      )}
      {!searching && songs.length > RECENT_COUNT ? (
        <button
          type="button"
          className={styles.allButton}
          onClick={() => setAll(!all)}
        >
          {all
            ? '最近更新した曲だけにする'
            : `すべての曲を見る（${songs.length} 曲）`}
        </button>
      ) : null}
      <p className={styles.sub}>
        加えた曲は最後に並びます。スケッチは加えられません（曲にしてから）。
      </p>
    </aside>
  );
}
