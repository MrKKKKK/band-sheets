/**
 * The versions of an audio clip two people changed at once (D14, #335,
 * docs/clip-edit-design.md §4; canvas 「ICE デスクトップUI案」 ›
 * ClipConflict): the clips drawn over the same bars, and below each its
 * settings, what differs bold and yellow.
 */
import { useId, useMemo, useState } from 'react';
import { useBlobPeaks } from '../../hooks/useBlobPeaks';
import { useT } from '../../hooks/useT';
import { waveformPath } from '../../lib/arrange';
import type { VersionPlayer } from '../../lib/engine/audition';
import type { EngineCommands } from '../../lib/engine/engine';
import { clipVersions, type ClipVersion } from '../../lib/sync/clipVersions';
import { versionLetter } from '../../lib/sync/midiVersions';
import type { ClipFade, TimelineClip } from '../../lib/timeline';
import { FadeShade, type DrawnFade } from '../Arrange/ClipFades';
import { Button } from '../Button/Button';
import { ListenButton } from './ListenButton';
import { useListening } from './useListening';
import styles from './ClipVersions.module.css';
import cards from './MidiVersions.module.css';

/** The clip is drawn this many units wide and stretched to its place. */
const WIDTH = 400;
const WAVE_H = 30;

export function ClipVersions({
  clips,
  songText,
  engine,
  player,
  onSay,
  chosen,
  busy,
  onChoose,
}: {
  /** Every version of the clip (`audioVersions`). */
  clips: readonly TimelineClip[];
  songText: string;
  engine: Partial<Pick<EngineCommands, 'peaks'>> | null;
  player: VersionPlayer | null;
  onSay(text: string): void;
  /** The version chosen (−1 = the place had changed); null = none yet. */
  chosen: number | null;
  busy: boolean;
  onChoose(index: number): void;
}) {
  const t = useT();
  const group = useId();
  const [picked, setPicked] = useState(0);
  // A failure is asked again like a file that has not come: the engine may
  // not run until a version is listened to.
  const reader = useMemo(
    () =>
      engine?.peaks
        ? {
            peaks: (blob: string) =>
              engine.peaks!(blob).catch(() => ({ waiting: true as const })),
          }
        : null,
    [engine],
  );
  const files = useBlobPeaks(
    reader,
    true,
    clips.map((c) => c.blob),
  );
  const { ticks, bars, versions } = useMemo(
    () =>
      clipVersions(
        clips,
        songText,
        (blob) => {
          const entry = files.get(blob);
          return entry?.state === 'ready' ? entry.rate : undefined;
        },
        t,
      ),
    [clips, files, songText, t],
  );
  const name = (i: number) =>
    t('versions.midi.name', { letter: versionLetter(i) });
  const done = chosen !== null;
  const { heard, trouble } = useListening(player, done, onSay);
  const part = (tick: number) => `${((tick / ticks) * 100).toFixed(3)}%`;
  const fade = (c: TimelineClip, f: ClipFade | undefined): DrawnFade | null =>
    f && f.frames > 0 && c.len
      ? { px: Math.min(1, f.frames / c.len) * WIDTH, curve: f.curve }
      : null;
  const picture = ({ clip, tick, ticks: length }: ClipVersion) => {
    const entry = files.get(clip.blob);
    return (
      <span className={styles.picture} aria-hidden="true">
        {bars.map((b) => (
          <span
            key={b.bar}
            className={styles.bar}
            style={{ left: part(b.tick) }}
          >
            {b.bar}
          </span>
        ))}
        <span
          className={`${styles.clip} ${clip.reverse ? styles.reverse : ''} ${
            clip.mute ? styles.muted : ''
          }`}
          style={{ left: part(tick), width: part(length) }}
        >
          {entry?.state === 'ready' ? (
            <svg
              className={styles.wave}
              viewBox={`0 0 ${WIDTH} ${WAVE_H}`}
              preserveAspectRatio="none"
            >
              <path
                d={waveformPath(
                  entry.data,
                  entry.every,
                  clip.in ?? 0,
                  clip.len ?? 0,
                  WIDTH,
                  WAVE_H,
                )}
              />
            </svg>
          ) : null}
          <FadeShade
            width={WIDTH}
            start={fade(clip, clip.fadeIn)}
            end={fade(clip, clip.fadeOut)}
            testId="version-fades"
          />
          {clip.reverse ? (
            <span className={styles.tag}>{t('arrange.clip.reverse')}</span>
          ) : null}
        </span>
      </span>
    );
  };
  return (
    <>
      <div
        className={cards.cards}
        role="radiogroup"
        aria-label={t('versions.clip.pick')}
      >
        {versions.map((version, i) => {
          const { clip, rows, notes } = version;
          const state = files.get(clip.blob)?.state;
          const on = done ? chosen === i : picked === i;
          const id = `${group}-${i}`;
          return (
            <div
              key={i}
              className={`${cards.card} ${on ? cards.on : ''}`}
              data-testid={`clip-version-${i}`}
            >
              <label className={cards.pick}>
                <span className={cards.head}>
                  <input
                    type="radio"
                    name={group}
                    checked={on}
                    disabled={done || busy}
                    aria-describedby={id}
                    onChange={() => setPicked(i)}
                  />
                  <strong>{name(i)}</strong>
                  {i === 0 && !done && (
                    <span className={cards.muted}>
                      {t('versions.midi.shown')}
                    </span>
                  )}
                </span>
                {picture(version)}
              </label>
              {state === 'waiting' ? (
                <span className={cards.muted}>{t('versions.clip.noWave')}</span>
              ) : null}
              <div className={styles.about} id={id}>
                <dl className={styles.rows}>
                  {rows.map(({ label, value, changed }) => (
                    <div
                      key={label}
                      className={changed ? styles.changed : undefined}
                      data-changed={changed || undefined}
                    >
                      <dt>{label}</dt>
                      <dd>
                        {value}
                        {changed && (
                          <span className={styles.srOnly}>
                            {t('versions.clip.differs')}
                          </span>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
                {notes.map((note) => (
                  <p key={note} className={styles.note}>
                    {note}
                  </p>
                ))}
              </div>
              {on && done && chosen >= 0 && (
                <span className={cards.chosen}>
                  {t('versions.midi.chosen')}
                </span>
              )}
              {player && !done && (
                <ListenButton
                  player={player}
                  heard={heard}
                  line={clip.line}
                  name={name(i)}
                />
              )}
            </div>
          );
        })}
      </div>
      {trouble && <p className={cards.error}>{trouble}</p>}
      <p className={cards.note}>{t('versions.clip.legend')}</p>
      {!done && (
        <div className={cards.actions}>
          <Button
            variant="primary"
            // Not `disabled` while busy: focus stays to try again.
            aria-disabled={busy || undefined}
            onClick={() => onChoose(picked)}
          >
            {t('versions.midi.keepOne', { name: name(picked) })}
          </Button>
        </div>
      )}
    </>
  );
}
