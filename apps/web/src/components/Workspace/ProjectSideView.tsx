/**
 * The project list folded into the workspace's side view (#216, D1;
 * docs/ice-decisions.md §6: the same list as the full screen, two sizes).
 * Setlists, songs and sketches by title, the open one marked; a click
 * switches the song (the workspace saves the open one first), 「一覧を広げる」
 * goes back to the full list.
 */

import { useId, useState } from 'react';
import { useT } from '../../hooks/useT';
import { isSetId } from '../../lib/setlist';
import { filterSongs, sortSongs } from '../../lib/songIndex';
import type { SongEntry, SortOrder } from '../../lib/syncTypes';
import styles from './ProjectSideView.module.css';

export type ProjectSideViewProps = {
  songs: readonly SongEntry[];
  /** The song open in the workspace. */
  currentId: string;
  order: SortOrder;
  onOpen(songId: string): void;
  onExpand(): void;
};

export function ProjectSideView({
  songs,
  currentId,
  order,
  onOpen,
  onExpand,
}: ProjectSideViewProps) {
  const t = useT();
  const [query, setQuery] = useState('');
  const searchId = useId();
  const shown = sortSongs(filterSongs(songs, query), order);
  const groups: { label: string; songs: SongEntry[] }[] = [
    {
      label: t('sideView.group.sets'),
      songs: shown.filter((s) => isSetId(s.songId)),
    },
    {
      label: t('sideView.group.songs'),
      songs: shown.filter((s) => !isSetId(s.songId) && !s.sketch),
    },
    {
      label: t('sideView.group.sketches'),
      songs: shown.filter((s) => s.sketch),
    },
  ];
  return (
    <div className={styles.side}>
      <div className={styles.head}>
        <h2 className={styles.heading}>{t('sideView.heading')}</h2>
        <button
          type="button"
          className={styles.expand}
          onClick={onExpand}
          data-testid="side-expand"
        >
          {t('sideView.expand')}
        </button>
      </div>
      <label className={styles.srOnly} htmlFor={searchId}>
        {t('sideView.search')}
      </label>
      <input
        id={searchId}
        type="search"
        className={styles.search}
        placeholder={t('sideView.search')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {groups.map((g) =>
        g.songs.length > 0 ? (
          <section key={g.label} className={styles.group}>
            <h3 className={styles.groupTitle}>{g.label}</h3>
            <ul className={styles.list}>
              {g.songs.map((s) => (
                <li key={s.songId}>
                  <button
                    type="button"
                    className={styles.item}
                    aria-current={s.songId === currentId ? 'page' : undefined}
                    onClick={() => {
                      if (s.songId !== currentId) onOpen(s.songId);
                    }}
                  >
                    {s.title}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
      {shown.length === 0 ? (
        <p className={styles.empty}>
          {query ? t('sideView.notFound') : t('sideView.empty')}
        </p>
      ) : null}
    </div>
  );
}
