/**
 * What the arrange view draws of MIDI tracks (D11, #340; canvas 「ICE
 * デスクトップUI案」 › MidiRows, MidiClipStates, MidiInspTrack).
 */
import { memo, useId, useRef } from 'react';
import { clipNotes, noteMarks, xOfTick } from '../../lib/arrange';
import type { BlobNote } from '../../lib/engine/engine';
import type { MidiPorts } from '../../hooks/useTrackMidi';
import { useT } from '../../hooks/useT';
import { Popover, PopoverAnchor } from '../Popover/Popover';
import arrange from './ArrangeView.module.css';
import styles from './MidiParts.module.css';

/** A wave for an audio track, keys for a MIDI one. */
export function TrackIcon({ midi }: { midi: boolean }) {
  return (
    <svg
      className={midi ? styles.keys : styles.wave}
      viewBox="0 0 14 10"
      width={14}
      height={10}
      aria-hidden="true"
    >
      <path
        d={
          midi
            ? 'M1 1H13V9H1ZM4 1V6M7 1V6M10 1V6'
            : 'M1 5H3L4.5 1.5L7 8.5L9.5 1.5L11 5H13'
        }
      />
    </svg>
  );
}

const NOTES_H = 26;

/** A MIDI clip's notes: thin lines, the highest key on top; drums as dots. */
export const ClipNotes = memo(function ClipNotes({
  notes,
  from,
  len,
  zoom,
  dots,
  testId,
}: {
  notes: readonly BlobNote[];
  from: number;
  len: number;
  zoom: number;
  dots: boolean;
  testId: string;
}) {
  const d = noteMarks({ notes: clipNotes(notes, from, len) })
    .map((m) => {
      const x = xOfTick(m.tick, zoom) + (dots ? 1.5 : 0);
      const w = dots ? 0 : Math.max(1, xOfTick(m.ticks, zoom) - 1);
      return `M${x.toFixed(1)} ${(3 + m.y * (NOTES_H - 6)).toFixed(1)}h${w.toFixed(1)}`;
    })
    .join('');
  return (
    <svg
      className={dots ? styles.dots : styles.lines}
      width={xOfTick(len, zoom)}
      height={NOTES_H}
      aria-hidden="true"
      data-testid={testId}
    >
      <path d={d} />
    </svg>
  );
});

/** 「＋ トラック ▾」: an audio track or a MIDI one. */
export function AddTrack({
  open,
  disabled,
  onOpen,
  onAudio,
  onMidi,
}: {
  open: boolean;
  disabled: boolean;
  onOpen(open: boolean): void;
  onAudio(): void;
  onMidi(): void;
}) {
  const t = useT();
  const anchor = useRef<HTMLButtonElement>(null);
  const choose = (add: () => void) => () => {
    onOpen(false);
    add();
  };
  return (
    <PopoverAnchor>
      <button
        ref={anchor}
        type="button"
        disabled={disabled}
        aria-expanded={open && !disabled}
        aria-haspopup="dialog"
        onClick={() => onOpen(!open)}
        data-testid="arrange-add-track"
      >
        {t('arrange.track.add')}
      </button>
      <Popover
        open={open && !disabled}
        onClose={() => onOpen(false)}
        anchorRef={anchor}
        aria-label={t('arrange.track.addMenu')}
        className={styles.menu}
      >
        <button type="button" onClick={choose(onAudio)}>
          <TrackIcon midi={false} />
          <span>{t('arrange.track.addAudio')}</span>
          <small>{t('arrange.track.addAudioNote')}</small>
        </button>
        <button type="button" onClick={choose(onMidi)}>
          <TrackIcon midi />
          <span>{t('arrange.track.addMidi')}</span>
          <small>{t('arrange.track.addMidiNote')}</small>
        </button>
        <p>{t('arrange.track.addMidiHint')}</p>
      </Popover>
    </PopoverAnchor>
  );
}

const NONE = '';

/**
 * The instrument a MIDI track listens to: the ports there are, 「なし」, the
 * ones that run the app (not choosable), and a chosen one that is away.
 */
export function MidiInputField({
  now,
  device,
  onChange,
}: {
  /** Null = not read yet. */
  now: MidiPorts | null;
  device: string | null;
  onChange(device: string | null): void;
}) {
  const t = useT();
  const id = `${useId()}-instrument`;
  // By name: two ports of one name cannot be told apart.
  const ports = [...new Set(now?.ports)].filter((port) => port !== NONE);
  const away = device !== null && !ports.includes(device);
  return (
    <div className={arrange.inputField}>
      <label htmlFor={id}>{t('arrange.inspector.instrument')}</label>
      <select
        id={id}
        value={device ?? NONE}
        disabled={now === null}
        onChange={(e) => onChange(e.currentTarget.value || null)}
        data-testid="arrange-track-instrument"
      >
        {ports.map((port) =>
          now?.controls.includes(port) ? (
            <option key={port} value={port} disabled>
              {t('arrange.inspector.instrumentControl', { device: port })}
            </option>
          ) : (
            <option key={port} value={port}>
              {port}
            </option>
          ),
        )}
        {away ? (
          <option value={device}>
            {t('arrange.inspector.instrumentAway', { device })}
          </option>
        ) : null}
        <option value={NONE}>{t('arrange.inspector.instrumentNone')}</option>
      </select>
    </div>
  );
}
