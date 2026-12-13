/**
 * The desktop app's workspace frame (#216, D1; canvas 「ICE デスクトップUI案」
 * → 改訂A and 画面一覧と遷移, docs/ice-decisions.md §6): one song open at a
 * time.
 *
 * - Top: the transport band (display only until the engine, D4/D5), the
 *   mode switch (セッション comes with D5) and the save place.
 * - Left: the activity bar switching the views (アレンジ / MIX / ブラウザ are
 *   disabled until their stage), then the project list as a side view.
 * - Bottom: the engine's status line.
 *
 * The view itself is `children`; it gets `--app-height` (the room left
 * between the bands), which the screens use instead of the window height.
 */

import type { ReactNode } from 'react';
import {
  ACTIVITIES,
  activityNote,
  type TransportInfo,
  type WorkspaceView,
} from '../../lib/workspace';
import styles from './WorkspaceFrame.module.css';

export type WorkspaceFrameProps = {
  /** The open song's title. */
  title: string;
  transport: TransportInfo;
  /** Where the song is saved (「同期フォルダ」 / 「このパソコンだけ」). */
  place: string;
  view: WorkspaceView;
  onView(view: WorkspaceView): void;
  /** Proposals waiting in this song's inbox (badge on 受信箱). */
  inboxCount: number;
  /** The project list as a side view. */
  side: ReactNode;
  /**
   * 「アプリの設定」 at the foot of the activity bar (#216 D1-2; not 「設定」:
   * the viewer's toolbar has its own).
   */
  onOpenSettings?: () => void;
  children: ReactNode;
};

export function WorkspaceFrame({
  title,
  transport,
  place,
  view,
  onView,
  inboxCount,
  side,
  onOpenSettings,
  children,
}: WorkspaceFrameProps) {
  return (
    <div className={styles.frame} data-testid="workspace">
      <header className={styles.top}>
        <span className={styles.brand}>ICE</span>
        <span className={styles.title} title={title}>
          {title}
        </span>
        <div
          className={styles.transport}
          role="group"
          aria-label="トランスポート（音はまだ出ません）"
        >
          <button type="button" disabled aria-label="先頭へ">
            ⏮
          </button>
          <button type="button" disabled aria-label="再生">
            ▶
          </button>
          <button type="button" disabled aria-label="録音">
            ●
          </button>
          <button type="button" disabled aria-label="ループ">
            ⟲
          </button>
          <span className={styles.readout} aria-label="位置">
            001.1.000
          </span>
          <span className={styles.readout} data-testid="transport-tempo">
            {transport.tempo !== undefined ? `♩${transport.tempo}` : '♩—'}
          </span>
          <span className={styles.readout} data-testid="transport-time">
            {transport.timeSig ?? '—/—'}
          </span>
          <span className={styles.readout} data-testid="transport-key">
            Key {transport.key ?? '—'}
          </span>
        </div>
        <div className={styles.modes} role="group" aria-label="モード">
          <button type="button" aria-pressed="true" className={styles.mode}>
            制作
          </button>
          <button
            type="button"
            disabled
            className={styles.mode}
            title="セッションモードは D5 で作ります"
          >
            セッション
          </button>
        </div>
        <span className={styles.place}>{place}</span>
      </header>
      <div className={styles.activity}>
        <nav className={styles.activityList} aria-label="ビュー">
          {ACTIVITIES.map((a) => {
            const note = activityNote(a);
            const current = a.view === view;
            return (
              <button
                key={a.view}
                type="button"
                className={styles.activityButton}
                aria-pressed={current}
                disabled={note !== undefined}
                title={note}
                onClick={() => onView(a.view)}
                data-testid={`activity-${a.view}`}
              >
                {a.label}
                {a.view === 'inbox' && inboxCount > 0 ? (
                  <span className={styles.badge}>
                    <span className={styles.srOnly}>（</span>
                    {inboxCount}
                    <span className={styles.srOnly}> 件）</span>
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
        {onOpenSettings ? (
          <button
            type="button"
            className={`${styles.activityButton} ${styles.settings}`}
            onClick={onOpenSettings}
          >
            アプリの設定
          </button>
        ) : null}
      </div>
      <aside className={styles.side} aria-label="曲一覧">
        {side}
      </aside>
      <div className={styles.view}>{children}</div>
      <footer className={styles.status}>
        エンジン：なし（譜面のみ。音は D4 から）
      </footer>
    </div>
  );
}
