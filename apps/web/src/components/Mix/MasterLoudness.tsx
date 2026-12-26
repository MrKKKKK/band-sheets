/**
 * The master's loudness under the strips (D7-4; canvas 「ICE デスクトップUI案」
 * › Mix 「マスター」): the song's short-term loudness (LUFS, the last 3 s) as
 * a number and a bar, and its true peak (dBTP), the highest since the
 * transport last started (an over in red; forgotten without meters). Both
 * come from the engine's meters (`loudness`, protocol 13); 「—」 for silence
 * or no engine.
 */
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import type { EngineMeters } from '../../lib/engine/engine';
import styles from './MixView.module.css';

/** The bar's range: −40 LUFS empty … 0 full, orange past −10 (the canvas). */
const FLOOR_LUFS = -40;
const LOUD_LUFS = -10;

/** 「−14.2」 (a real minus), 「—」 for none. */
function tenths(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  return v.toFixed(1).replace('-', '−');
}

export function MasterLoudness({ meters }: { meters: EngineMeters | null }) {
  const t = useT();
  const [seen, setSeen] = useState<EngineMeters | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  if (meters !== seen) {
    setSeen(meters);
    const peak = meters?.loudness?.truePeak ?? null;
    const restarted = !!meters?.playing && !seen?.playing;
    setHeld(
      !meters || restarted || held === null
        ? peak
        : peak === null
          ? held
          : Math.max(held, peak),
    );
  }
  const shortTerm = meters?.loudness?.shortTerm ?? null;
  const width =
    shortTerm === null
      ? 0
      : Math.max(0, Math.min(100, (1 - shortTerm / FLOOR_LUFS) * 100));
  return (
    <section
      className={styles.master}
      aria-label={t('mix.master')}
      data-testid="mix-master-loudness"
    >
      <strong>{t('mix.master')}</strong>
      <span className={styles.loudness}>
        {t('mix.loudness')}{' '}
        <span className={styles.loudnessValue} data-testid="mix-lufs">
          {t('mix.lufs', { value: tenths(shortTerm) })}
        </span>
        <span className={styles.loudnessGap} />
        {t('mix.truePeak')}{' '}
        <span
          className={`${styles.loudnessValue} ${
            held !== null && held > 0 ? styles.over : ''
          }`}
          data-testid="mix-true-peak"
        >
          {t('mix.dbtp', { value: tenths(held) })}
        </span>
      </span>
      <div className={styles.loudnessBar} aria-hidden="true">
        <div
          className={
            shortTerm !== null && shortTerm > LOUD_LUFS ? styles.loud : ''
          }
          style={{ width: `${width}%` }}
        />
      </div>
    </section>
  );
}
