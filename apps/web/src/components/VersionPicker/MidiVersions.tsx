/**
 * The versions of a MIDI clip two people changed at once (D11, #340,
 * docs/midi-design.md §7; canvas 「ICE デスクトップUI案」 › MidiConflict): the
 * notes side by side over the same bars, what the other version lacks framed
 * in yellow; one of them is kept, or both.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useBlobNotes } from '../../hooks/useBlobPeaks';
import { useT } from '../../hooks/useT';
import type { AuditionState, VersionPlayer } from '../../lib/engine/audition';
import type { EngineCommands } from '../../lib/engine/engine';
import { parseSong } from '../../lib/parseSong';
import {
  clipTrack,
  versionLetter,
  versionPictures,
  type VersionPicture,
  type VersionPictures,
} from '../../lib/sync/midiVersions';
import type { TimelineClip } from '../../lib/timeline';
import { Button } from '../Button/Button';
import styles from './MidiVersions.module.css';

const HEIGHT = 96;
/** Room for the bar numbers. */
const TOP = 16;
const NOTE_H = 5;

function Picture({
  picture,
  pictures,
  drums,
}: {
  picture: VersionPicture;
  pictures: VersionPictures;
  drums: boolean;
}) {
  const x = (tick: number) => `${((tick / pictures.ticks) * 100).toFixed(3)}%`;
  return (
    <svg
      className={styles.picture}
      width="100%"
      height={HEIGHT}
      aria-hidden="true"
    >
      {pictures.bars.map(({ bar, tick }) => (
        <g key={bar}>
          <line x1={x(tick)} x2={x(tick)} y1={0} y2={HEIGHT} />
          <text x={x(tick)} dx={3} y={11}>
            {bar}
          </text>
        </g>
      ))}
      {/* What differs last, so that it is never covered. */}
      {[false, true].map((changed) =>
        picture.notes
          ?.filter((n) => n.changed === changed)
          .map((n, i) => (
            <rect
              key={`${changed}-${i}`}
              className={changed ? styles.changed : undefined}
              data-changed={changed || undefined}
              x={x(n.tick)}
              y={TOP + 2 + n.y * (HEIGHT - TOP - NOTE_H - 5)}
              width={drums ? NOTE_H : x(n.ticks)}
              height={NOTE_H}
              rx={1.5}
            />
          )),
      )}
    </svg>
  );
}

const SILENT: AuditionState = { ready: false, playing: null, error: null };
const NOBODY = () => () => {};

export function MidiVersions({
  clips,
  songText,
  engine,
  player,
  onSay,
  chosen,
  kept,
  busy,
  onChoose,
}: {
  /** Every version of the clip (`midiVersions`). */
  clips: readonly TimelineClip[];
  songText: string;
  engine: Pick<EngineCommands, 'midiNotes'> | null;
  /** Plays one alone; null = no 「▶ これを聞く」. */
  player: VersionPlayer | null;
  /** Says a text in the dialog's live region. */
  onSay(text: string): void;
  /** The version chosen (−1 = the place had changed); null = none yet. */
  chosen: number | null;
  /** Which of them were kept beside it. */
  kept: readonly boolean[];
  busy: boolean;
  onChoose(index: number, keepOthers: boolean): void;
}) {
  const t = useT();
  const group = useId();
  const [picked, setPicked] = useState(0);
  const files = useBlobNotes(
    engine,
    clips.map((c) => c.blob),
  );
  const pictures = useMemo(
    () =>
      versionPictures(
        clips,
        (blob) => {
          const entry = files.get(blob);
          return entry?.state === 'ready' ? entry.notes : null;
        },
        parseSong(songText).meta.time,
      ),
    [clips, files, songText],
  );
  const name = (i: number) =>
    t('versions.midi.name', { letter: versionLetter(i) });
  const done = chosen !== null;
  const heard = useSyncExternalStore(
    player?.subscribe ?? NOBODY,
    player?.get ?? (() => SILENT),
  );
  // Another place, a choice made, the dialog closed: the song is put back.
  useEffect(() => {
    if (!player || done) return;
    return () => player.stop();
  }, [player, done]);
  const { error } = heard;
  const trouble =
    error === null
      ? ''
      : error === 'cannot'
        ? t('versions.midi.listenCannot')
        : t('versions.midi.listenFailed', { error: error.message });
  const sayRef = useRef(onSay);
  useEffect(() => {
    sayRef.current = onSay;
  });
  useEffect(() => {
    if (trouble) sayRef.current(trouble);
  }, [trouble]);
  return (
    <>
      <div
        className={styles.cards}
        role="radiogroup"
        aria-label={t('versions.midi.pick')}
      >
        {clips.map((clip, i) => {
          const picture = pictures.versions[i];
          const track = clipTrack(songText, clip.track);
          const state = files.get(clip.blob)?.state;
          const count =
            picture.notes &&
            [
              t('versions.midi.notes', { count: String(picture.notes.length) }),
              ...(picture.changed === null
                ? []
                : [
                    t('versions.midi.changed', {
                      count: String(picture.changed),
                    }),
                  ]),
            ].join(' · ');
          const plays = heard.playing === clip.line;
          const on = done ? chosen === i : picked === i;
          return (
            <div
              key={i}
              className={`${styles.card} ${on ? styles.on : ''}`}
              data-testid={`midi-version-${i}`}
            >
              <label className={styles.pick}>
                <span className={styles.head}>
                  <input
                    type="radio"
                    name={group}
                    checked={on}
                    disabled={done || busy}
                    onChange={() => setPicked(i)}
                  />
                  <strong>{name(i)}</strong>
                  {i === 0 && !done && (
                    <span className={styles.muted}>
                      {t('versions.midi.shown')}
                    </span>
                  )}
                </span>
                <span className={styles.muted}>
                  {clip.bar
                    ? t('versions.midi.place', {
                        track: track?.name ?? clip.track,
                        bar: String(clip.bar.bar),
                        beat: String(clip.bar.beat),
                      })
                    : (track?.name ?? clip.track)}
                  {clip.mute ? ` · ${t('versions.midi.muted')}` : ''}
                </span>
                {count ? (
                  <>
                    <Picture
                      picture={picture}
                      pictures={pictures}
                      drums={track?.sound === 'drums'}
                    />
                    <span className={styles.muted}>{count}</span>
                  </>
                ) : (
                  <span className={styles.empty}>
                    {!engine
                      ? t('versions.midi.desktopOnly')
                      : state === 'waiting'
                        ? t('versions.midi.waiting')
                        : state === 'failed'
                          ? t('versions.midi.failed')
                          : t('versions.midi.reading')}
                  </span>
                )}
                {done && chosen >= 0 && (on || kept[i]) && (
                  <span className={on ? styles.chosen : styles.muted}>
                    {on ? t('versions.midi.chosen') : t('versions.midi.kept')}
                  </span>
                )}
              </label>
              {player && !done && (
                <Button
                  className={styles.listen}
                  disabled={!heard.ready || state !== 'ready'}
                  aria-label={`${name(i)}: ${t(plays ? 'versions.midi.listenStop' : 'versions.midi.listen')}`}
                  onClick={() =>
                    plays ? player.stop() : player.play(clip.line)
                  }
                >
                  {t(
                    plays ? 'versions.midi.listenStop' : 'versions.midi.listen',
                  )}
                </Button>
              )}
            </div>
          );
        })}
      </div>
      {trouble && <p className={styles.error}>{trouble}</p>}
      {engine && <p className={styles.note}>{t('versions.midi.legend')}</p>}
      {!done && (
        <>
          <div className={styles.actions}>
            <Button
              // Not `disabled` while busy: focus stays to try again.
              aria-disabled={busy || undefined}
              onClick={() => onChoose(picked, true)}
            >
              {t('versions.midi.keepBoth')}
            </Button>
            <Button
              variant="primary"
              aria-disabled={busy || undefined}
              onClick={() => onChoose(picked, false)}
            >
              {t('versions.midi.keepOne', { name: name(picked) })}
            </Button>
          </div>
          <p className={`${styles.note} ${styles.right}`}>
            {t('versions.midi.keepBothNote', { name: name(picked) })}
          </p>
        </>
      )}
    </>
  );
}
