/**
 * 「クオンタイズ ▾」 of the piano roll (D11, #340, docs/midi-design.md §3;
 * canvas 「ICE デスクトップUI案」 › MidiPianoRoll): the grid, how far the
 * notes go to it, and the swing. Q does the same without opening it.
 */
import { useId, useRef } from 'react';
import { useT } from '../../hooks/useT';
import type { MessageKey } from '../../lib/i18n/i18n';
import { GRIDS, type QuantizeSettings } from '../../lib/pianoRoll';
import { Popover, PopoverAnchor } from '../Popover/Popover';
import styles from './PianoRoll.module.css';

export function Quantize({
  open,
  onOpen,
  settings,
  onSettings,
  chosen,
  disabled,
  onApply,
  onCancel,
}: {
  open: boolean;
  onOpen(open: boolean): void;
  settings: QuantizeSettings;
  onSettings(settings: QuantizeSettings): void;
  /** How many notes are chosen; 0 = all of the clip's. */
  chosen: number;
  disabled: boolean;
  onApply(): void;
  onCancel(): void;
}) {
  const t = useT();
  const title = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const slider = (
    key: 'strength' | 'swing',
    label: MessageKey,
    [min, max]: [number, number],
  ) => (
    <label className={styles.quantizeRow}>
      <span className={styles.label}>{t(label)}</span>
      <span className={styles.slider}>
        <input
          type="range"
          min={min}
          max={max}
          value={settings[key]}
          aria-valuetext={`${settings[key]} %`}
          onChange={(e) =>
            onSettings({ ...settings, [key]: Number(e.currentTarget.value) })
          }
          data-testid={`quantize-${key}`}
        />
        <span aria-hidden="true">{settings[key]} %</span>
      </span>
    </label>
  );
  return (
    <PopoverAnchor>
      <button
        ref={anchor}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => onOpen(!open)}
      >
        {t('pianoRoll.quantize.open')}
      </button>
      <Popover
        open={open}
        onClose={() => onOpen(false)}
        anchorRef={anchor}
        aria-labelledby={title}
        className={styles.quantize}
      >
        <strong id={title}>
          {chosen > 0
            ? t('pianoRoll.quantize.chosen', { count: String(chosen) })
            : t('pianoRoll.quantize.all')}
        </strong>
        <div className={styles.quantizeRow}>
          <span className={styles.label} aria-hidden="true">
            {t('pianoRoll.grid')}
          </span>
          <span
            className={styles.grids}
            role="group"
            aria-label={t('pianoRoll.grid')}
          >
            {GRIDS.map(({ ticks, label }) => (
              <button
                key={ticks}
                type="button"
                aria-pressed={settings.grid === ticks}
                onClick={() => onSettings({ ...settings, grid: ticks })}
              >
                {t(label)}
              </button>
            ))}
          </span>
        </div>
        {slider('strength', 'pianoRoll.quantize.strength', [0, 100])}
        {slider('swing', 'pianoRoll.quantize.swing', [50, 75])}
        <div className={styles.quantizeFoot}>
          <button type="button" onClick={onCancel}>
            {t('pianoRoll.quantize.cancel')}
          </button>
          <button
            type="button"
            className={styles.primary}
            aria-keyshortcuts="Q"
            onClick={onApply}
          >
            {t('pianoRoll.quantize.apply')}
          </button>
        </div>
      </Popover>
    </PopoverAnchor>
  );
}
