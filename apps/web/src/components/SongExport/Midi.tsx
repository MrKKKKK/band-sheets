/**
 * 「書き出し › MIDI」 (D11, #340, docs/midi-design.md §4; canvas MidiDrop):
 * the chosen MIDI track, or all of them, in one `.mid` for another program.
 * It is written at once, so there is no progress: the choices, then what was
 * written. The dialog around it is the song's (`ExportDialog`).
 */
import { useState, type ReactNode, type RefObject } from 'react';
import { useT } from '../../hooks/useT';
import {
  midiExportRequest,
  midiExportTracks,
  NO_MIX,
  type MidiWritten,
} from '../../lib/songExport/exportMidi';
import { namedClips, type ExportSong } from '../../lib/songExport/exportSong';
import { clipNames } from '../../lib/songExport/exportWords';
import type { ExportCommands } from '../../lib/songExport/songExport';
import { FootButton, Notice } from './ExportParts';
import { radios } from './radios';
import { useStageFocus, type useAct } from './useAct';
import styles from './SongExport.module.css';

export interface MidiExportProps {
  commands: Pick<ExportCommands, 'midi' | 'revealMidi'>;
  songId: string;
  title: string;
  from: ExportSong;
  /** The song as it is now. */
  readNow(): ExportSong | null;
  /** Tracks chosen in the views, the likeliest first. */
  selected: readonly string[];
  waitingClips: readonly string[];
  failedClips: readonly string[];
  recording: boolean;
  /** The dialog's: nothing else of it is pressed meanwhile. */
  acting: ReturnType<typeof useAct>;
  heading: RefObject<HTMLElement | null>;
  onClose(): void;
  /** The song's rows. */
  children: ReactNode;
}

const leftClips = (
  from: ExportSong,
  { waiting, failed }: Pick<MidiWritten, 'waiting' | 'failed'>,
) => namedClips(from, NO_MIX, [...waiting, ...failed.map((f) => f.id)]);

export function MidiExport({
  commands,
  songId,
  title,
  from,
  readNow,
  selected,
  waitingClips,
  failedClips,
  recording,
  acting,
  heading,
  onClose,
  children,
}: MidiExportProps) {
  const t = useT();
  const { busy, problem, setProblem, act, refused } = acting;
  const { radio, group } = radios('midi-', busy);
  const [alone, setAlone] = useState(false);
  const [written, setWritten] = useState<{
    file: MidiWritten;
    /** The song it was written from, for the clips' places. */
    from: ExportSong;
  } | null>(null);
  useStageFocus(written ? 'done' : 'choose', heading);

  const tracks = midiExportTracks(from);
  const able = tracks.filter((track) => track.clips.length > 0);
  const chosen = selected
    .map((id) => tracks.find((track) => track.id === id))
    .find((track) => track !== undefined);
  const one = alone && chosen ? chosen : null;
  const going = one ? (one.clips.length > 0 ? [one] : []) : able;

  const choose = (one: boolean) => {
    setProblem('');
    setAlone(one);
  };
  const go = () =>
    act(async () => {
      const now = readNow();
      if (!now) return;
      const request = midiExportRequest(now, songId, title, one?.id ?? null);
      const answer = await commands.midi(request);
      if (!answer) return;
      if (!('refused' in answer)) setWritten({ file: answer, from: now });
      else if (answer.refused === 'empty') {
        const clips = clipNames(leftClips(now, answer), t);
        setProblem(
          clips
            ? t('export.midi.emptyLeft', { clips })
            : t('export.midi.empty'),
        );
      } else refused(answer.refused);
    });

  const left = written ? leftClips(written.from, written.file) : [];
  let content: ReactNode;
  let footer: ReactNode;
  if (written) {
    const { file } = written;
    content = (
      <>
        <div className={`${styles.box} ${styles.good}`}>
          <strong>{t('export.midi.done')}</strong>
        </div>
        <dl className={styles.rows}>
          <dt>{t('export.row.file')}</dt>
          <dd className={styles.path} data-testid="export-path">
            {file.path}
          </dd>
          <dt>{t('export.row.content')}</dt>
          <dd>
            {t('export.midi.content', {
              tracks: String(file.tracks),
              notes: file.notes.toLocaleString('en-US'),
            })}
          </dd>
        </dl>
        {left.length > 0 ? (
          <section
            className={styles.warn}
            aria-label={t('export.left.title')}
            data-testid="export-left"
          >
            <ul>
              <Notice
                mark="…"
                what={t('export.midi.left', { count: String(left.length) })}
                note={clipNames(left, t)}
              />
            </ul>
          </section>
        ) : null}
      </>
    );
    footer = (
      <>
        <FootButton
          label={t('export.again')}
          onClick={() => {
            setProblem('');
            setWritten(null);
          }}
          start
          disabled={busy}
        />
        <FootButton
          label={t('export.reveal')}
          onClick={() => void act(() => commands.revealMidi())}
          disabled={busy}
        />
        <FootButton label={t('export.close')} onClick={onClose} primary />
      </>
    );
  } else {
    const ids = new Set(going.flatMap((g) => g.clips.map((c) => c.id)));
    const named = (clips: readonly string[]) =>
      namedClips(
        from,
        NO_MIX,
        clips.filter((id) => ids.has(id)),
      );
    const late = named(waitingClips);
    const broken = named(failedClips);
    content = (
      <>
        {children}
        {late.length + broken.length > 0 ? (
          <section
            className={styles.warn}
            aria-label={t('export.warn.title')}
            data-testid="export-notices"
          >
            <ul>
              {late.length > 0 ? (
                <Notice
                  mark="…"
                  what={t('export.warn.late')}
                  note={t('export.warn.late.note', {
                    clips: clipNames(late, t),
                  })}
                />
              ) : null}
              {broken.length > 0 ? (
                <Notice
                  mark="…"
                  what={t('export.warn.broken')}
                  note={t('export.warn.broken.note', {
                    clips: clipNames(broken, t),
                  })}
                />
              ) : null}
            </ul>
          </section>
        ) : null}
        {tracks.length === 0 ? (
          <p className={styles.muted}>{t('export.midi.noTracks')}</p>
        ) : (
          <div className={styles.choices}>
            {group(
              t('export.midi.tracks'),
              <>
                {chosen
                  ? radio(
                      'tracks',
                      t('export.midi.selected', { track: chosen.name }),
                      alone,
                      () => choose(true),
                    )
                  : null}
                {radio(
                  'tracks',
                  t('export.midi.all', { count: String(able.length) }),
                  one === null,
                  () => choose(false),
                )}
              </>,
            )}
            {chosen ? null : (
              <p className={styles.kept}>{t('export.midi.howToSelect')}</p>
            )}
            {going.length === 0 ? (
              <p className={styles.muted}>{t('export.midi.noClips')}</p>
            ) : null}
          </div>
        )}
        <p className={styles.kept}>{t('export.midi.kept')}</p>
      </>
    );
    footer = (
      <>
        <span className={styles.footNote}>
          {recording ? t('export.recording') : ''}
        </span>
        <FootButton label={t('export.close')} onClick={onClose} />
        <FootButton
          label={t('export.beginAsk')}
          onClick={() => void go()}
          primary
          disabled={busy || recording || going.length === 0}
        />
      </>
    );
  }
  return (
    <>
      <p role="status" className={styles.srOnly} data-testid="export-live">
        {written ? t('export.said.done') : ''}
        {left.length > 0
          ? ` ${t('export.midi.left', { count: String(left.length) })}`
          : ''}
      </p>
      {content}
      {problem ? (
        <p role="alert" className={styles.problem}>
          {problem}
        </p>
      ) : null}
      <div className={styles.foot}>{footer}</div>
    </>
  );
}
