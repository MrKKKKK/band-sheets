/**
 * The cross-song inbox (#198, #200; sketch agreed 2026-12-12: canvas
 * 「曲をまたいだ受信箱（Web 版）」), Web with device sync, PC only.
 *
 * - 届いた提案: songs this device writes the mainline of, with the proposals
 *   waiting; the chosen song shows 本線 vs 提案 per writer (`ProposalGroup`)
 *   with 取り込む / 見送る, done without opening the editor (`onDecide`).
 * - 自分が送った提案: what I sent per song — 返事待ち, or the verdict with
 *   its one-line message; 新着 = not shown before. Showing the tab marks
 *   them shown (the same per-song keys as the editor).
 * - 新しい曲のもと: my own rough sketches, the chosen one's content and
 *   「曲にする」 / 「見送る」.
 *
 * The data is the last scan (`useInboxScan`); a scan runs on opening and by
 * 「もう一度調べる」 (only songs whose files changed are read again).
 */

import { useEffect, useState } from 'react';
import { Button } from '../components/Button/Button';
import { ChartPreview } from '../components/ChartPreview/ChartPreview';
import { ConfirmDialog } from '../components/ConfirmDialog/ConfirmDialog';
import { ProposalGroup } from '../components/Proposals/ProposalGroup';
import { Tabs } from '../components/Tabs/Tabs';
import type { InboxScanState } from '../hooks/useInboxScan';
import { parseSong } from '../lib/parseSong';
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

type InboxTab = 'inbox' | 'mine' | 'sketches';

/** How a decision from the inbox went. */
export type InboxDecideResult = 'done' | 'stale';

export type InboxDecision = {
  songId: string;
  writer: string;
  ids: string[];
  adopt: boolean;
  message: string;
  /** Block id → the proposed text shown (a block sent again is not decided). */
  seen: Record<string, string | null>;
};

export type InboxScreenProps = {
  /** The list's songs (titles; songs gone from it are left out). */
  songs: readonly SongEntry[];
  state: InboxScanState;
  onBack(): void;
  /** 「曲を開く」: the song's editor (its 「提案・受信箱」). */
  onOpenSong(songId: string): void;
  /** 取り込む / 見送る (throws when it could not be done). */
  onDecide(d: InboxDecision): Promise<InboxDecideResult>;
  /** 「曲にする」: false when it could not be done. */
  onPromote(songId: string): Promise<boolean>;
  /** 「見送る」 a sketch (to the Drive trash), after the confirm. */
  onDecline(songId: string): Promise<boolean>;
};

const FAILED = 'できませんでした。通信を確かめて、もう一度お試しください。';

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
  onDecide,
  onPromote,
  onDecline,
}: InboxScreenProps) {
  const { scan, progress, run, seen, markSeen } = state;
  const titles = new Map(songs.map((s) => [s.songId, s.title]));
  const listed = (scan?.songs ?? []).filter((s) => titles.has(s.songId));
  const incoming = listed.filter((s) => s.isMainline && s.inbox.length > 0);
  const mine = listed.filter(
    (s) => s.waiting.length > 0 || s.results.length > 0,
  );
  const sketches = listed.filter((s) => s.sketch !== null);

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
  const [chosenSketch, setChosenSketch] = useState<string | null>(null);
  const shownSketch =
    sketches.find((s) => s.songId === chosenSketch) ?? sketches[0] ?? null;
  const [declining, setDeclining] = useState<string | null>(null);

  /** One action at a time; its outcome in the screen's one live region. */
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>({
    text: '',
    error: false,
  });
  const say = (text: string, error = false) =>
    setNotice((prev) => ({
      // A repeated message is said again (toggled trailing U+00A0).
      text: prev.text === text ? `${text}\u00a0` : text,
      error,
    }));
  const act = async (fn: () => Promise<{ text: string; error?: boolean }>) => {
    if (busy) return;
    setBusy(true);
    setNotice({ text: '', error: false });
    try {
      const r = await fn();
      say(r.text, r.error);
    } catch (e) {
      console.warn('[inbox]', e);
      say(FAILED, true);
    } finally {
      setBusy(false);
    }
    // What changed is read again (only the songs whose files changed).
    void run();
  };

  useEffect(() => {
    void run();
  }, [run]);
  useEffect(() => {
    if (tab === 'mine') markSeen();
  }, [tab, markSeen]);

  const title = (songId: string) => titles.get(songId) || '無題の曲';
  const proposals = incoming.reduce((n, s) => n + blockCount(s), 0);

  const scanLine = progress ? (
    <p className={styles.scanLine}>
      {progress.total > 0
        ? `曲を調べています（${progress.done} / ${progress.total}）`
        : '曲を調べています…'}
    </p>
  ) : (
    <p className={styles.scanLine}>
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
            {shown.inbox.map((e) => (
              <ProposalGroup
                key={`${shown.songId}/${e.writer}`}
                entry={e}
                busy={busy || progress !== null}
                onDecide={(ids, adopt, message) => {
                  const songId = shown.songId;
                  const name = title(songId);
                  void act(async () => {
                    const r = await onDecide({
                      songId,
                      writer: e.writer,
                      ids,
                      adopt,
                      message,
                      seen: Object.fromEntries(
                        e.blocks.map((b) => [b.id, b.proposed]),
                      ),
                    });
                    if (r === 'stale')
                      return {
                        text: `「${name}」の提案は、調べたあとに変わりました。調べ直すので、もう一度確かめてください。`,
                        error: true,
                      };
                    return {
                      text: adopt
                        ? `「${name}」の ${ids.length} か所を本線に取り込みました。`
                        : `「${name}」の ${ids.length} か所を見送りました。`,
                    };
                  });
                }}
              />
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

  const sketchPanel =
    sketches.length === 0 ? (
      <div className={styles.panel}>
        <p className={styles.empty}>
          {scan
            ? 'スケッチはありません。曲の一覧の「スケッチ」から書けます。'
            : '曲を調べると、ここに出ます。'}
        </p>
      </div>
    ) : (
      <div className={styles.split}>
        <ul className={styles.songs} aria-label="スケッチ">
          {sketches.map((s) => (
            <li key={s.songId}>
              <button
                type="button"
                className={styles.song}
                aria-current={s === shownSketch ? 'true' : undefined}
                onClick={() => setChosenSketch(s.songId)}
              >
                <strong className={styles.songTitle}>{title(s.songId)}</strong>
                <span className={styles.songLine}>元のバージョンなし</span>
              </button>
            </li>
          ))}
        </ul>
        {shownSketch && (
          <section
            className={styles.detail}
            aria-label={`スケッチ「${title(shownSketch.songId)}」`}
          >
            <div className={styles.detailHead}>
              <h2 className={styles.detailTitle}>
                {title(shownSketch.songId)}
              </h2>
              <Button onClick={() => onOpenSong(shownSketch.songId)}>
                開く ›
              </Button>
            </div>
            <div className={styles.block}>
              <ChartPreview song={parseSong(shownSketch.sketch ?? '')} />
            </div>
            <div className={styles.actions}>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => {
                  const name = title(shownSketch.songId);
                  const id = shownSketch.songId;
                  void act(async () =>
                    (await onPromote(id))
                      ? {
                          text: `「${name}」を曲にしました。曲の一覧に並んでいます。`,
                        }
                      : { text: FAILED, error: true },
                  );
                }}
              >
                曲にする
              </Button>
              <Button
                disabled={busy}
                onClick={() => setDeclining(shownSketch.songId)}
              >
                見送る
              </Button>
            </div>
          </section>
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
        <p className={notice.error ? styles.error : styles.done} role="status">
          {notice.text}
        </p>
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
            {
              id: 'sketches',
              label: `新しい曲のもと ${sketches.length}`,
              content: sketchPanel,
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
      <ConfirmDialog
        open={declining !== null}
        title="このスケッチを見送りますか？"
        message={`「${declining ? title(declining) : ''}」をゴミ箱に移します。Drive のゴミ箱から 30 日以内なら戻せます。`}
        confirmLabel="見送る（ゴミ箱へ）"
        danger
        busy={busy}
        onCancel={() => setDeclining(null)}
        onConfirm={() => {
          const id = declining;
          setDeclining(null);
          if (!id) return;
          const name = title(id);
          void act(async () =>
            (await onDecline(id))
              ? { text: `「${name}」を見送りました。` }
              : { text: FAILED, error: true },
          );
        }}
      />
    </div>
  );
}
