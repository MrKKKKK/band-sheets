/**
 * The desktop app's workspace frame (#216, D1; canvas 「ICE デスクトップUI案」
 * → 改訂A and 画面一覧と遷移, docs/ice-decisions.md §6): one song open at a
 * time.
 *
 * - Top: the transport band on the audio engine (D5-1b, #231: ▶ / ■, ⏮,
 *   ⟲ loop with its bars, クリック; ● waits for D6), the mode switch
 *   (セッション comes with D5-3) and the save place.
 * - Left: the activity bar switching the views (アレンジ / MIX / ブラウザ are
 *   disabled until their stage), then the project list as a side view.
 * - Bottom: the engine's status line (its state, rate and method).
 *
 * The view itself is `children`; it gets `--app-height` (the room left
 * between the bands), which the screens use instead of the window height.
 */

import { useState, type ReactNode } from 'react';
import { useT } from '../../hooks/useT';
import { useWorkspaceEngine } from '../../hooks/useWorkspaceEngine';
import {
  AUDIO_STATE_LABELS,
  barBeatTick,
  sampleRateLabel,
} from '../../lib/engine/audioSettings';
import type { EngineCommands } from '../../lib/engine/engine';
import type { SongTextSource } from '../../lib/engine/songText';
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
  /** The audio engine (desktop app); none = the transport stays off. */
  engine?: EngineCommands | null;
  /** The open song's text, which the engine plays (D5-2). */
  songText?: SongTextSource | null;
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
  engine = null,
  songText = null,
  children,
}: WorkspaceFrameProps) {
  const t = useT();
  const audio = useWorkspaceEngine(engine, transport, songText);
  const [loopBars, setLoopBars] = useState({ first: 1, last: 4 });
  const meters = audio.status?.meters ?? null;
  const loopOn = Boolean(meters?.loop);
  const clickOn = Boolean(meters?.click);
  const off = engine === null;
  const changeLoopBars = (next: { first: number; last: number }) => {
    setLoopBars(next);
    if (loopOn) audio.setLoop(next);
  };
  const running = audio.status?.state === 'running';
  const hello = audio.status?.hello ?? null;
  const statusLine =
    audio.message ||
    (audio.status && audio.status.state !== 'stopped'
      ? [
          t('workspace.engine', {
            state: t(AUDIO_STATE_LABELS[audio.status.state]),
          }),
          running && hello && !hello.error
            ? t('workspace.engine.detail', {
                rate: sampleRateLabel(hello.sampleRate),
              })
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : t('workspace.engine.scoreOnly'));
  return (
    <div className={styles.frame} data-testid="workspace">
      <header className={styles.top}>
        <span className={styles.brand}>{t('workspace.brand')}</span>
        <span className={styles.title} title={title}>
          {title}
        </span>
        <div
          className={styles.transport}
          role="group"
          aria-label={t('workspace.transport.group')}
        >
          <button
            type="button"
            disabled={off}
            aria-label={t('workspace.transport.toStart')}
            onClick={audio.toStart}
          >
            ⏮
          </button>
          <button
            type="button"
            disabled={off}
            aria-label={t(
              audio.playing
                ? 'workspace.transport.stop'
                : 'workspace.transport.play',
            )}
            className={audio.playing ? styles.on : undefined}
            onClick={audio.playing ? audio.stop : audio.play}
            data-testid="transport-play"
          >
            {audio.playing ? '■' : '▶'}
          </button>
          <button
            type="button"
            disabled
            aria-label={t('workspace.transport.record')}
            title={t('workspace.transport.recordLater')}
          >
            ●
          </button>
          <button
            type="button"
            disabled={off}
            aria-label={t('workspace.transport.loop')}
            aria-pressed={loopOn}
            className={loopOn ? styles.on : undefined}
            onClick={() => audio.setLoop(loopOn ? null : loopBars)}
            data-testid="transport-loop"
          >
            ⟲
          </button>
          {loopOn ? (
            <span className={styles.loopBars}>
              <input
                type="number"
                min={1}
                value={loopBars.first}
                aria-label={t('workspace.transport.loopFrom')}
                onChange={(e) =>
                  changeLoopBars({
                    first: Number(e.target.value),
                    last: Math.max(loopBars.last, Number(e.target.value)),
                  })
                }
              />
              <span aria-hidden="true">–</span>
              <input
                type="number"
                min={loopBars.first}
                value={loopBars.last}
                aria-label={t('workspace.transport.loopTo')}
                onChange={(e) =>
                  changeLoopBars({
                    first: loopBars.first,
                    last: Number(e.target.value),
                  })
                }
              />
            </span>
          ) : null}
          <button
            type="button"
            disabled={off}
            aria-pressed={clickOn}
            className={`${styles.textButton} ${clickOn ? styles.on : ''}`}
            onClick={() => audio.setClick(!clickOn)}
            data-testid="transport-click"
          >
            {t('workspace.transport.click')}
          </button>
          <span
            className={styles.readout}
            aria-label={t('workspace.transport.position')}
            data-testid="transport-position"
          >
            {barBeatTick(meters?.seconds ?? 0, audio.bpm, audio.beats)}
          </span>
          <span className={styles.readout} data-testid="transport-tempo">
            {transport.tempo !== undefined ? `♩${transport.tempo}` : '♩—'}
          </span>
          <span className={styles.readout} data-testid="transport-time">
            {transport.timeSig ?? '—/—'}
          </span>
          <span className={styles.readout} data-testid="transport-key">
            {t('workspace.transport.key', { key: transport.key ?? '—' })}
          </span>
        </div>
        <div
          className={styles.modes}
          role="group"
          aria-label={t('workspace.modes')}
        >
          <button type="button" aria-pressed="true" className={styles.mode}>
            {t('workspace.mode.production')}
          </button>
          <button
            type="button"
            disabled
            className={styles.mode}
            title={t('workspace.mode.sessionLater')}
          >
            {t('workspace.mode.session')}
          </button>
        </div>
        <span className={styles.place}>{place}</span>
      </header>
      <div className={styles.activity}>
        <nav className={styles.activityList} aria-label={t('workspace.views')}>
          {ACTIVITIES.map((a) => {
            const note = activityNote(a, t);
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
                {t(a.label)}
                {a.view === 'inbox' && inboxCount > 0 ? (
                  <span className={styles.badge}>
                    <span aria-hidden="true">{inboxCount}</span>
                    <span className={styles.srOnly}>
                      {t('workspace.inboxBadge', { count: inboxCount })}
                    </span>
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
            {t('workspace.appSettings')}
          </button>
        ) : null}
      </div>
      <aside className={styles.side} aria-label={t('workspace.songList')}>
        {side}
      </aside>
      <div className={styles.view}>{children}</div>
      <footer className={styles.status} data-testid="workspace-status">
        <span aria-live="polite">{statusLine}</span>
      </footer>
    </div>
  );
}
