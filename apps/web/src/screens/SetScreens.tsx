/**
 * Setlist screens (#178) for every device: `#/set/<id>` = `SetView` (its
 * songs, 「この曲から」), `#/set/<id>/<n>` = the n-th song in the viewer,
 * back to the setlist. The setlist's text is read like a song the viewer
 * opens (`useSongView`: the cached text at once, Drive checked once; no
 * draft is written).
 */
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../components/Button/Button';
import { SetView } from '../components/SetView/SetView';
import type { ViewerClock } from '../components/Viewer/viewerClock';
import type { DriveSession } from '../hooks/useDriveSession';
import { useSongView } from '../hooks/useSongDocument';
import { parseBandset } from '../lib/bandset';
import { setPlayContext, type SetCarry } from '../lib/setPlay';
import type { SongEntry } from '../lib/syncTypes';
import styles from './ViewerScreen.module.css';
import { StaleNotice } from './StaleNotice';
import { ViewerScreen } from './ViewerScreen';

type Common = {
  session: DriveSession;
  setId: string;
  /** The songs on this device's list (a setlist names songs by id). */
  songs: readonly SongEntry[];
};

function Waiting({
  view,
  back,
  onBack,
}: {
  view: ReturnType<typeof useSongView>;
  back: string;
  onBack: () => void;
}) {
  return (
    <main className={styles.placeholder} data-testid="set-placeholder">
      <Button variant="ghost" onClick={onBack}>
        {back}
      </Button>
      {view.phase === 'loading' ? (
        <p role="status" className={styles.message}>
          セットリストを読み込んでいます…
        </p>
      ) : view.unconfirmed ? (
        <StaleNotice
          nothingCached
          onReconnect={() => void view.reconnect()}
          busy={view.reconnecting}
        />
      ) : (
        <p role="alert" className={styles.message}>
          Drive
          につながらないため開けません。通信を確認して、もう一度開いてください。
        </p>
      )}
    </main>
  );
}

export function SetViewScreen({
  session,
  setId,
  songs,
  onBack,
  onPlay,
}: Common & { onBack: () => void; onPlay: (at: number) => void }) {
  const view = useSongView(session, setId);
  if (view.phase !== 'ready') {
    return <Waiting view={view} back="‹ 一覧" onBack={onBack} />;
  }
  return (
    <div className={styles.screen}>
      {view.unconfirmed && (
        <StaleNotice
          onReconnect={() => void view.reconnect()}
          busy={view.reconnecting}
        />
      )}
      <div className={styles.viewer}>
        <SetView
          text={view.text}
          songs={songs}
          onBack={onBack}
          onPlay={onPlay}
        />
      </div>
    </div>
  );
}

/**
 * The `at`-th song in the viewer, with the setlist bar (#186). Kept mounted
 * from song to song (keyed by the setlist), so a move carries play mode and
 * auto-scroll over to the next song's viewer; the fullscreen of play mode
 * is the document's and ends when the setlist is left.
 */
export function SetPlayScreen({
  session,
  setId,
  songs,
  at,
  onBackToSet,
  onGo,
  clock,
}: Common & {
  at: number;
  onBackToSet: () => void;
  /** Shows the `at`-th song (replacing this one in the history). */
  onGo: (at: number) => void;
  clock?: ViewerClock;
}) {
  const view = useSongView(session, setId);
  const set = useMemo(() => parseBandset(view.text), [view.text]);
  const entry = set.songs[at - 1];
  const context = useMemo(
    () => setPlayContext(set, songs, at),
    [set, songs, at],
  );
  const [carried, setCarried] = useState<{ at: number; carry: SetCarry }>();
  useEffect(
    () => () => {
      if (document.fullscreenElement === document.documentElement) {
        document.exitFullscreen().catch(() => {});
      }
    },
    [],
  );
  if (view.phase !== 'ready') {
    return <Waiting view={view} back="‹ セットリスト" onBack={onBackToSet} />;
  }
  if (!entry || !songs.some((s) => s.songId === entry.song)) {
    return (
      <main className={styles.placeholder} data-testid="set-song-missing">
        <Button variant="ghost" onClick={onBackToSet}>
          ‹ セットリスト
        </Button>
        <p role="alert" className={styles.message}>
          {entry
            ? `${at} 曲目「${entry.title || '曲名なし'}」が見つかりません。`
            : `このセットリストに ${at} 曲目はありません。`}
        </p>
      </main>
    );
  }
  return (
    <ViewerScreen
      key={`${at}:${entry.song}`}
      session={session}
      songId={entry.song}
      onBack={onBackToSet}
      backLabel="‹ セットリスト"
      clock={clock}
      set={
        context
          ? {
              ...context,
              onGo: (n, carry) => {
                setCarried({ at: n, carry });
                onGo(n);
              },
            }
          : undefined
      }
      carry={carried?.at === at ? carried.carry : undefined}
    />
  );
}
