/**
 * Session mode's parts-and-scenes panel (D5-3a, #231; canvas
 * 「ICE デスクトップUI案」 › SessionStudio, the right-hand aside): a button
 * per part (number keys 1–9, the click last), 自分のパート, the scenes and
 * the practice speed. The frame owns the state (`useWorkspaceEngine`); this
 * shows it and says each change in its one live region.
 */
import { useId } from 'react';
import { useT } from '../../hooks/useT';
import {
  SESSION_SCENES,
  SPEED_MAX,
  SPEED_MIN,
  SPEED_STEP,
  activeScene,
  partLabel,
  sceneAvailable,
  sceneMutes,
  togglePart,
  type PartMutes,
  type SessionScene,
} from '../../lib/engine/session';
import type { EnginePart } from '../../lib/engine/songParts';
import styles from './SessionPanel.module.css';

export type SessionPanelProps = {
  /** The song's parts as the engine plays them; null while not read. */
  parts: readonly EnginePart[] | null;
  /** Places of the score the engine could not read. */
  skipped: number;
  mutes: PartMutes;
  /** `scene` when the mutes are a chosen scene, not a part by hand. */
  onMutes(next: PartMutes, scene?: SessionScene): void;
  click: boolean;
  onClick(on: boolean): void;
  /** 自分のパート (an engine part id). */
  mine: string | null;
  onMine(part: string | null): void;
  speed: number;
  onSpeed(pct: number): void;
  /** No engine (outside the desktop app): everything is off. */
  disabled?: boolean;
  /** A take is being recorded: the click and the speed wait (D6-2). */
  transportLocked?: boolean;
  /** What the live region says (the frame sets it, number keys too). */
  live: string;
  onSay(message: string): void;
};

export function SessionPanel({
  parts,
  skipped,
  mutes,
  onMutes,
  click,
  onClick,
  mine,
  onMine,
  speed,
  onSpeed,
  disabled = false,
  transportLocked = false,
  live,
  onSay,
}: SessionPanelProps) {
  const t = useT();
  const id = useId();
  const list = parts ?? [];
  const mineOk = list.some((p) => p.id === mine) ? mine : null;
  const scene = activeScene(mutes, list, mineOk);
  const chooseScene = (s: SessionScene, label: string) => {
    onMutes(sceneMutes(s, list, mineOk), s);
    onSay(t('session.live.scene', { scene: label }));
  };
  return (
    <section className={styles.panel} aria-label={t('session.panel')}>
      <h2 className={styles.heading} id={`${id}-parts`}>
        {t('session.parts')}
      </h2>
      <div
        className={styles.parts}
        role="group"
        aria-labelledby={`${id}-parts`}
      >
        {list.map((p, i) => {
          const muted = Boolean(mutes[p.id]);
          return (
            <button
              key={p.id}
              type="button"
              className={styles.part}
              aria-pressed={muted}
              disabled={disabled}
              onClick={() => {
                const r = togglePart(p, mutes, t);
                onMutes(r.next);
                onSay(r.message);
              }}
              data-testid={`session-part-${i + 1}`}
            >
              <span className={styles.number} aria-hidden="true">
                {i < 9 ? i + 1 : ''}
              </span>
              <span className={styles.name}>{partLabel(p, t)}</span>
              <span className={styles.state}>
                {muted ? t('session.part.muted') : ''}
              </span>
            </button>
          );
        })}
        <button
          type="button"
          className={`${styles.part} ${styles.click}`}
          aria-pressed={click}
          disabled={disabled || transportLocked}
          onClick={() => onClick(!click)}
          data-testid="session-click"
        >
          <span className={styles.number} aria-hidden="true">
            {list.length < 9 ? list.length + 1 : ''}
          </span>
          <span className={styles.name}>{t('workspace.transport.click')}</span>
          <span className={styles.state} />
        </button>
      </div>
      {parts !== null && list.length === 0 ? (
        <p className={styles.note}>{t('session.noParts')}</p>
      ) : null}
      {skipped > 0 ? (
        <p className={styles.note}>
          {t('session.skipped', { count: skipped })}
        </p>
      ) : null}

      <label className={styles.field}>
        <span>{t('session.mine')}</span>
        <select
          value={mineOk ?? ''}
          disabled={disabled || list.length === 0}
          onChange={(e) => onMine(e.target.value || null)}
        >
          <option value="">{t('session.mine.none')}</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {partLabel(p, t)}
            </option>
          ))}
        </select>
      </label>

      <h2 className={styles.heading} id={`${id}-scenes`}>
        {t('session.scenes')}
      </h2>
      <div
        className={styles.scenes}
        role="group"
        aria-labelledby={`${id}-scenes`}
      >
        {SESSION_SCENES.map((s) => {
          const label = t(s.label);
          return (
            <button
              key={s.scene}
              type="button"
              className={styles.scene}
              aria-pressed={scene === s.scene}
              disabled={disabled || !sceneAvailable(s.scene, list, mineOk)}
              onClick={() => chooseScene(s.scene, label)}
              data-testid={`session-scene-${s.scene}`}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div className={styles.speed}>
        <span aria-hidden="true">{t('session.speed')}</span>
        <input
          type="range"
          aria-label={t('session.speed')}
          min={SPEED_MIN}
          max={SPEED_MAX}
          step={SPEED_STEP}
          value={speed}
          disabled={disabled || transportLocked}
          aria-valuetext={t('session.speed.value', { pct: speed })}
          onChange={(e) => onSpeed(Number(e.target.value))}
        />
        <span className={styles.value} aria-hidden="true">
          {t('session.speed.value', { pct: speed })}
        </span>
      </div>
      <p
        className={styles.srOnly}
        aria-live="polite"
        data-testid="session-live"
      >
        {live}
      </p>
    </section>
  );
}
