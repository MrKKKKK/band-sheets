/**
 * The cross-song inbox (#198, sketch agreed 2026-12-12: canvas
 * 「曲をまたいだ受信箱（Web 版）」), Web with device sync, PC only.
 *
 * - 届いた提案: songs this device writes the mainline of, with the proposals
 *   waiting; the chosen song shows 本線 vs 提案 (read-only for now: 取り込む /
 *   見送る are in the song's 「提案・受信箱」, reached by 「曲を開く」).
 * - 自分が送った提案: what I sent per song — 返事待ち, or the verdict with
 *   its one-line message; 新着 = not shown before. Showing the tab marks
 *   them shown (the same per-song keys as the editor).
 *
 * The data is the last scan (`useInboxScan`); a scan runs on opening and by
 * 「もう一度調べる」 (only songs whose files changed are read again).
 */

import { useEffect, useState } from 'react';
import { Button } from '../components/Button/Button';
import { BlockHead, Compare } from '../components/Proposals/ProposalsDialog';
import { Tabs } from '../components/Tabs/Tabs';
import type { InboxScanState } from '../hooks/useInboxScan';
import type { SongScan } from '../lib/sync/inboxScan';
import {
  blockPlace,
  formatAt,
  unseenResults,
  verdictKey,
  writerLabel,
} from '../lib/sync/proposals';
import type { SongEntry } from '../lib/syncTypes';
import styles from './InboxScreen.module.css';

type InboxTab = 'inbox' | 'mine';

export type InboxScreenProps = {
  /** The list's songs (titles; songs gone from it are left out). */
  songs: readonly SongEntry[];
  state: InboxScanState;
  onBack(): void;
  /** 「曲を開く」: the song's editor (its 「提案・受信箱」). */
  onOpenSong(songId: string): void;
};

const blockCount = (s: SongScan) =>
  s.inbox.reduce((n, e) => n + e.blocks.length, 0);

/** 「コード譜 › Verse・Chorus」: the places of some blocks, in order, once each. */
function places(blocks: Parameters<typeof blockPlace>[0][]): string {
  return [...new Set(blocks.map(blockPlace))].join('・');
}

export function InboxScreen({
  songs,
  state,
  onBack,
  onOpenSong,
}: InboxScreenProps) {
  const { scan, progress, run, seen, markSeen } = state;
  const titles = new Map(songs.map((s) => [s.songId, s.title]));
  const listed = (scan?.songs ?? []).filter((s) => titles.has(s.songId));
  const incoming = listed.filter((s) => s.isMainline && s.inbox.length > 0);
  const mine = listed.filter(
    (s) => s.waiting.length > 0 || s.results.length > 0,
  );

  // 新着 as it was when the screen (or a new scan) came: showing the tab
  // marks them seen, and they stay marked 新着 until the screen is left.
  const newOf = (from: SongScan[]) =>
    from.flatMap((s) =>
      unseenResults(s.results, seen(s.songId)).map(
        (v) => `${s.songId}/${verdictKey(v)}`,
      ),
    );
  const [news, setNews] = useState(() => ({
    scan,
    keys: new Set(newOf(mine)),
  }));
  if (news.scan !== scan)
    setNews((prev) => ({
      scan,
      keys: new Set([...prev.keys, ...newOf(mine)]),
    }));
  const newCount = news.keys.size;

  const [tab, setTab] = useState<InboxTab>(() =>
    incoming.length === 0 && newCount > 0 ? 'mine' : 'inbox',
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const shown =
    incoming.find((s) => s.songId === chosen) ?? incoming[0] ?? null;

  useEffect(() => {
    void run();
  }, [run]);
  useEffect(() => {
    if (tab === 'mine') markSeen();
  }, [tab, markSeen]);

  const title = (songId: string) => titles.get(songId) || '無題の曲';
  const proposals = incoming.reduce((n, s) => n + blockCount(s), 0);

  const scanLine = progress ? (
    <p className={styles.scanLine} role="status">
      {progress.total > 0
        ? `曲を調べています（${progress.done} / ${progress.total}）`
        : '曲を調べています…'}
    </p>
  ) : (
    <p className={styles.scanLine} role="status">
      {scan
        ? `${scan.songs.length} 曲を調べました · ${formatAt(scan.scannedAt)}`
        : 'まだ調べていません'}
    </p>
  );

  const inboxPanel =
    incoming.length === 0 ? (
      <div className={styles.panel}>
        <p className={styles.empty}>
          {scan
            ? '届いている提案はありません。'
            : '曲を調べると、ここに出ます。'}
        </p>
        <p className={styles.note}>
          本線を書ける曲（この端末が本線の端末になっている曲）の提案だけが届きます。
        </p>
      </div>
    ) : (
      <div className={styles.split}>
        <div className={styles.side}>
          <ul className={styles.songs} aria-label="提案が届いている曲">
            {incoming.map((s) => (
              <li key={s.songId}>
                <button
                  type="button"
                  className={styles.song}
                  aria-current={s === shown ? 'true' : undefined}
                  onClick={() => setChosen(s.songId)}
                >
                  <strong className={styles.songTitle}>
                    {title(s.songId)}
                  </strong>
                  {s.inbox.map((e) => (
                    <span key={e.writer} className={styles.songLine}>
                      {writerLabel(e.writer)}からの提案（{e.blocks.length}{' '}
                      か所） {places(e.blocks)}
                    </span>
                  ))}
                </button>
              </li>
            ))}
          </ul>
          <p className={styles.note}>
            本線を書ける曲（この端末が本線の端末になっている曲）の提案だけが届きます。
          </p>
        </div>
        {shown && (
          <section
            className={styles.detail}
            aria-label={`${title(shown.songId)}への提案`}
          >
            <div className={styles.detailHead}>
              <h2 className={styles.detailTitle}>{title(shown.songId)}</h2>
              <Button onClick={() => onOpenSong(shown.songId)}>
                曲を開く ›
              </Button>
            </div>
            <p className={styles.note}>
              取り込む・見送るは、曲を開いて「提案・受信箱」からできます。
            </p>
            {shown.inbox.map((e) => (
              <section
                key={e.writer}
                className={styles.group}
                aria-label={`${writerLabel(e.writer)}からの提案`}
              >
                <h3 className={styles.groupTitle}>
                  {writerLabel(e.writer)}からの提案 · {e.blocks.length} か所
                </h3>
                {e.blocks.map((b) => (
                  <div key={b.id} className={styles.block}>
                    <BlockHead block={b} />
                    <Compare block={b} proposedTitle="提案" />
                  </div>
                ))}
              </section>
            ))}
          </section>
        )}
      </div>
    );

  const minePanel = (
    <div className={styles.panel}>
      <p className={styles.note}>
        送った提案の状態と、届いた結果です。直すときや送り直すときは、曲を開いて「提案・受信箱」から。
      </p>
      {mine.length === 0 ? (
        <p className={styles.empty}>
          {scan ? '送った提案はありません。' : '曲を調べると、ここに出ます。'}
        </p>
      ) : (
        <ul className={styles.mine}>
          {mine.map((s) => (
            <li key={s.songId} className={styles.mineSong}>
              <div className={styles.detailHead}>
                <h2 className={styles.mineTitle}>{title(s.songId)}</h2>
                <Button onClick={() => onOpenSong(s.songId)}>曲を開く ›</Button>
              </div>
              <ul className={styles.results}>
                {s.results.map((v) => (
                  <li key={verdictKey(v)} className={styles.result}>
                    {news.keys.has(`${s.songId}/${verdictKey(v)}`) && (
                      <span className={styles.newChip}>新着</span>
                    )}
                    <strong>{blockPlace(v)}</strong>
                    <span
                      className={
                        v.decision === 'adopted'
                          ? styles.adopted
                          : styles.declined
                      }
                    >
                      {v.decision === 'adopted'
                        ? '取り込まれました'
                        : '見送られました'}
                    </span>
                    <span className={styles.muted}>{formatAt(v.at)}</span>
                    {v.message && <q className={styles.quote}>{v.message}</q>}
                    {v.decision === 'declined' && (
                      <span className={styles.quoteNote}>
                        手元の値はそのまま残っています。
                      </span>
                    )}
                  </li>
                ))}
                {s.waiting.length > 0 && (
                  <li className={styles.result}>
                    <strong>{places(s.waiting)}</strong>
                    <span className={styles.waiting}>返事待ち</span>
                  </li>
                )}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div className={styles.page}>
      <header className={styles.bar}>
        <Button onClick={onBack}>‹ 曲の一覧</Button>
        <h1 className={styles.heading}>受信箱</h1>
      </header>
      <main className={styles.main}>
        <Tabs<InboxTab>
          label="受信箱の種類"
          selected={tab}
          onSelect={setTab}
          barEnd={
            <div className={styles.scan}>
              {scanLine}
              <Button disabled={progress !== null} onClick={() => void run()}>
                もう一度調べる
              </Button>
            </div>
          }
          tabs={[
            {
              id: 'inbox',
              label: `届いた提案 ${proposals}`,
              content: inboxPanel,
            },
            {
              id: 'mine',
              label:
                newCount > 0
                  ? `自分が送った提案（新着 ${newCount}）`
                  : '自分が送った提案',
              content: minePanel,
            },
          ]}
        />
        {state.failed && (
          <p className={styles.error}>
            Drive を読めませんでした。接続を確かめて、もう一度調べてください。
          </p>
        )}
        {scan && scan.failed.length > 0 && !progress && (
          <p className={styles.error}>
            {scan.failed.length}{' '}
            曲は読めませんでした（前に調べた内容を出しています）。
          </p>
        )}
      </main>
    </div>
  );
}
