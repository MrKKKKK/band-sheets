/**
 * What the drum grid draws in the piano roll's place (D11, #340; canvas 「ICE
 * デスクトップUI案」 › MidiDrumGrid): the rows' names, the lines, and the
 * hits: a dot (its size and strength of color = how hard), a rim's diamond, a
 * cup's ring, the hi-hat with a bar of how open it is, a dotted ring for a
 * note that is no pad's.
 */
import { memo } from 'react';
import { useRowName } from '../../hooks/useRowName';
import { useT } from '../../hooks/useT';
import type { ArrangeBar } from '../../lib/arrange';
import { HIT_PX, hitShape, ROW_H, type DrumRow } from '../../lib/drumGrid';
import type { EditedNote } from '../../lib/engine/midiEdit';
import styles from './PianoRoll.module.css';

export function RowNames({
  rows,
  current,
  locked,
  onRow,
  onAssign,
}: {
  rows: readonly DrumRow[];
  current: string;
  locked: boolean;
  onRow(row: DrumRow): void;
  onAssign(row: DrumRow): void;
}) {
  const t = useT();
  const name = useRowName();
  return (
    <div className={styles.rowNames}>
      {rows.map((row) => (
        <div
          key={row.id}
          className={styles.rowName}
          data-current={row.id === current || undefined}
          data-unknown={(!row.pad && !row.ignored) || undefined}
          style={{ height: ROW_H }}
          // Mouse only: the keys go from row to row in the grid.
          onClick={() => onRow(row)}
          data-testid={`drum-row-${row.id}`}
        >
          <span aria-hidden="true">
            {row.pad === 'hiHat' && row.zone === 'bow'
              ? t('drumGrid.row.hiHat', { pad: name(row) })
              : name(row)}
          </span>
          {row.pad ? null : (
            <button
              type="button"
              disabled={locked}
              aria-label={t('drumGrid.assignLabel', { note: String(row.key) })}
              onClick={(e) => {
                e.stopPropagation();
                onAssign(row);
              }}
            >
              {t('drumGrid.assign')}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export const DrumLines = memo(function DrumLines({
  rows,
  bars,
  clip,
  scale,
  width,
}: {
  rows: number;
  bars: readonly ArrangeBar[];
  clip: number;
  scale: number;
  width: number;
}) {
  const height = rows * ROW_H;
  const at = (tick: number) => {
    const x = (tick - clip) * scale;
    return x >= 0 && x < width ? `M${x.toFixed(1)} 0V${height}` : '';
  };
  const across = Array.from(
    { length: rows },
    (_, i) => `M0 ${(i + 1) * ROW_H - 0.5}H${width}`,
  );
  const beats = bars.flatMap((b) =>
    Array.from({ length: Math.round(b.ticks / b.beatTicks) - 1 }, (_, i) =>
      at(b.tick + (i + 1) * b.beatTicks),
    ),
  );
  return (
    <svg
      className={styles.lines}
      width={width}
      height={height}
      aria-hidden="true"
    >
      <path d={across.join('') + beats.join('')} className={styles.beat} />
      <path
        d={bars.map((b) => at(b.tick)).join('')}
        className={styles.barLine}
      />
    </svg>
  );
});

export const Hits = memo(function Hits({
  notes,
  rows,
  openings,
  selected,
  scale,
  from,
}: {
  notes: readonly EditedNote[];
  rows: readonly DrumRow[];
  /** How open the hi-hat is, by id. */
  openings: ReadonlyMap<number, number>;
  selected: ReadonlySet<number>;
  scale: number;
  from: number;
}) {
  const places = new Map(
    rows.flatMap((row, i) =>
      row.keys.map((key) => [key, { y: i * ROW_H, row }] as const),
    ),
  );
  return (
    <svg className={styles.hits} aria-hidden="true">
      {notes.map(([id, at, , key, velocity]) => {
        const place = places.get(key);
        if (!place) return null;
        const shape = hitShape(place.row);
        const x = (at - from) * scale + HIT_PX / 2;
        const y = place.y + ROW_H / 2;
        const hard = velocity / 127;
        const r = 3 + hard * 2.5;
        const open =
          place.row.pad === 'hiHat' && place.row.zone !== 'foot'
            ? openings.get(id)
            : undefined;
        return (
          <g
            key={id}
            data-shape={shape}
            data-chosen={selected.has(id) || id < 0 || undefined}
            data-testid={`hit-${id}`}
          >
            <g opacity={shape === 'unknown' ? 1 : 0.45 + hard * 0.55}>
              {shape === 'rim' ? (
                <path
                  d={`M${x} ${y - r - 1}l${r + 1} ${r + 1}l${-r - 1} ${r + 1}l${-r - 1} ${-r - 1}z`}
                />
              ) : (
                <circle cx={x} cy={y} r={shape === 'cup' ? r + 0.5 : r} />
              )}
              {shape === 'cup' ? (
                <circle className={styles.cupDot} cx={x} cy={y} r={r / 2.5} />
              ) : null}
            </g>
            {open === undefined ? null : (
              <>
                <rect
                  className={styles.openingRoom}
                  x={x - 5}
                  y={y + 7}
                  width={10}
                  height={3}
                  rx={1}
                />
                <rect
                  className={styles.opening}
                  x={x - 5}
                  y={y + 7}
                  width={10 * open}
                  height={3}
                  rx={1}
                  data-testid={`opening-${id}`}
                />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
});
