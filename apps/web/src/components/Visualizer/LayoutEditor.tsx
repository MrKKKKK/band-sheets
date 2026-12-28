/**
 * 「配置を直す」 of the MIDI visualizer (#315; canvas 「ICE デスクトップUI案」 ›
 * VizEdit): a frame around every pad over the picture (the same 900 × 640,
 * so an SVG scales as the canvas does). A pad is dragged, a corner of the
 * chosen one changes its size; by keyboard the arrows move it (Shift =
 * further) and + / − change its size. Hitting a pad chooses it (the caller).
 */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useT } from '../../hooks/useT';
import {
  KICK_SHAPE,
  KIT_HEIGHT,
  KIT_WIDTH,
  PAD_NAMES,
  PADS,
} from '../../lib/visualizer/kit';
import {
  firstPlaces,
  halfWidth,
  mirror,
  placePad,
  sizeOf,
  type SavedLayout,
} from '../../lib/visualizer/layout';
import type { KitChange, Pad } from '../../lib/visualizer/visualizer';
import styles from './LayoutEditor.module.css';

export type LayoutEditorProps = {
  layout: SavedLayout;
  onLayout(layout: SavedLayout): void;
  /** The pads the picture shows. */
  pads: readonly Pad[];
  /** What each note is, once read. */
  notes?: readonly KitChange[];
  selected: Pad | null;
  onSelect(pad: Pad): void;
  onCancel(): void;
  onDone(): void;
};

/** How far the frame stands off the pad. */
const ROOM = 8;
const STEP = 5;
const CORNERS = [
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;

type Drag =
  | { type: 'move'; pointer: number; pad: Pad; dx: number; dy: number }
  | { type: 'size'; pointer: number; pad: Pad };

export function LayoutEditor({
  layout,
  onLayout,
  pads,
  notes = [],
  selected,
  onSelect,
  onCancel,
  onDone,
}: LayoutEditorProps) {
  const t = useT();
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const { places } = layout;
  // The kick lies under all, a small pad over a big one.
  // As it was when the editing began: moving a frame would lose its focus.
  const [stacked] = useState(() =>
    [...PADS].sort((a, b) =>
      a === 'kick' ? -1 : b === 'kick' ? 1 : places[b].r - places[a].r,
    ),
  );
  const order = stacked.filter((pad) => pads.includes(pad));

  const at = (e: PointerEvent) => {
    const m = svg.current?.getScreenCTM();
    if (!m) return null;
    return new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
  };
  const begin = (e: PointerEvent, next: (x: number, y: number) => Drag) => {
    const p = at(e);
    if (!p || e.button !== 0 || drag.current) return;
    drag.current = next(p.x, p.y);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    const p = d && at(e);
    if (!d || !p || d.pointer !== e.pointerId) return;
    if (d.type === 'move') {
      onLayout(placePad(layout, d.pad, { x: p.x - d.dx, y: p.y - d.dy }));
      return;
    }
    const { x, y } = places[d.pad];
    const wide = d.pad === 'kick' ? KICK_SHAPE : 1;
    const r = Math.max(
      (Math.abs(p.x - x) - ROOM) / wide,
      Math.abs(p.y - y) - ROOM,
    );
    onLayout(placePad(layout, d.pad, { r }));
  };
  const end = (e: PointerEvent) => {
    if (drag.current?.pointer === e.pointerId) drag.current = null;
  };
  const dragging = {
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
  };

  const chosen = selected && pads.includes(selected) ? selected : null;
  const place = chosen && places[chosen];
  const itsNotes = notes.filter((n) => chosen && n.pad === chosen);

  // The chosen pad's keys, wherever the focus is: a pad chosen by hitting
  // it has none.
  const press = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    press.current = (e) => {
      if (!chosen || !place || e.ctrlKey || e.altKey || e.metaKey) return;
      const { x, y, r } = place;
      const step = e.shiftKey ? STEP * 4 : STEP;
      // + without Shift is ; on a Japanese keyboard and = on a US one.
      const plain = e.shiftKey ? '' : e.key;
      const change =
        e.key === '+' || plain === ';' || plain === '='
          ? { r: r * 1.05 }
          : {
              ArrowLeft: { x: x - step },
              ArrowRight: { x: x + step },
              ArrowUp: { y: y - step },
              ArrowDown: { y: y + step },
              '-': { r: r / 1.05 },
            }[e.key];
      if (!change) return;
      e.preventDefault();
      onLayout(placePad(layout, chosen, change));
    };
  });
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The button that opened this is hidden now.
    root.current?.focus();
    const onKey = (e: KeyboardEvent) => press.current(e);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div
      ref={root}
      className={styles.editor}
      tabIndex={-1}
      data-testid="layout-editor"
    >
      <div
        className={styles.head}
        role="toolbar"
        aria-label={t('visualizer.layout.title')}
      >
        <strong>{t('visualizer.layout.title')}</strong>
        <span className={styles.hint}>{t('visualizer.layout.hint')}</span>
        <button type="button" onClick={() => onLayout(mirror(layout))}>
          {t('visualizer.layout.mirror')}
        </button>
        <button type="button" onClick={() => onLayout(firstPlaces(layout))}>
          {t('visualizer.layout.reset')}
        </button>
        <button type="button" onClick={onCancel}>
          {t('visualizer.layout.cancel')}
        </button>
        <button type="button" className={styles.done} onClick={onDone}>
          {t('visualizer.layout.done')}
        </button>
      </div>
      <svg
        ref={svg}
        className={styles.frames}
        viewBox={`0 0 ${KIT_WIDTH} ${KIT_HEIGHT}`}
        role="group"
        aria-label={t('visualizer.layout.pads')}
      >
        {order.map((pad) => {
          const { x, y, r } = places[pad];
          const w = halfWidth(pad, r) + ROOM;
          const h = r + ROOM;
          return (
            <rect
              key={pad}
              className={`${styles.frame} ${pad === chosen ? styles.chosen : ''}`}
              x={x - w}
              y={y - h}
              width={w * 2}
              height={h * 2}
              rx={4}
              role="button"
              tabIndex={0}
              aria-label={t(PAD_NAMES[pad])}
              aria-pressed={pad === chosen}
              onFocus={() => onSelect(pad)}
              onPointerDown={(e) => {
                onSelect(pad);
                begin(e, (px, py) => ({
                  type: 'move',
                  pointer: e.pointerId,
                  pad,
                  dx: px - x,
                  dy: py - y,
                }));
              }}
              {...dragging}
            />
          );
        })}
        {chosen && place
          ? CORNERS.map(([sx, sy]) => (
              <rect
                key={`${sx} ${sy}`}
                className={styles.corner}
                data-testid={sx > 0 && sy > 0 ? 'layout-corner' : undefined}
                x={place.x + sx * (halfWidth(chosen, place.r) + ROOM) - 7}
                y={place.y + sy * (place.r + ROOM) - 7}
                width={14}
                height={14}
                style={{ cursor: sx === sy ? 'nwse-resize' : 'nesw-resize' }}
                onPointerDown={(e) =>
                  begin(e, () => ({
                    type: 'size',
                    pointer: e.pointerId,
                    pad: chosen,
                  }))
                }
                {...dragging}
              />
            ))
          : null}
      </svg>
      <dl className={styles.panel}>
        <dt>{t('visualizer.layout.selected')}</dt>
        <dd>{chosen ? t(PAD_NAMES[chosen]) : t('visualizer.layout.none')}</dd>
        {chosen ? (
          <>
            <dt>{t('visualizer.layout.size')}</dt>
            <dd data-testid="layout-size">{sizeOf(layout, chosen)}%</dd>
          </>
        ) : null}
        {itsNotes.length > 0 ? (
          <>
            <dt>{t('visualizer.layout.notes')}</dt>
            <dd>
              {t('visualizer.layout.noteList', {
                notes: itsNotes.map((n) => n.note).join(' · '),
              })}
            </dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}
