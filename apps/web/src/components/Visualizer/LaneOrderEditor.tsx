/**
 * 「レーンを並べ替える」 of the MIDI visualizer (#315): a frame around every
 * lane over the picture. A lane is dragged to another place, or moved with ←
 * and →; hitting a pad chooses its lane (the caller).
 */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { useT } from '../../hooks/useT';
import { PAD_NAMES } from '../../lib/visualizer/kit';
import {
  laneOrder,
  moveLane,
  type SavedLayout,
} from '../../lib/visualizer/layout';
import type { Pad } from '../../lib/visualizer/visualizer';
import styles from './LayoutEditor.module.css';

export type LaneOrderEditorProps = {
  layout: SavedLayout;
  onLayout(layout: SavedLayout): void;
  /** The china has a lane too. */
  china: boolean;
  selected: Pad | null;
  onSelect(pad: Pad): void;
  onCancel(): void;
  onDone(): void;
};

export function LaneOrderEditor({
  layout,
  onLayout,
  china,
  selected,
  onSelect,
  onCancel,
  onDone,
}: LaneOrderEditorProps) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; pad: Pad } | null>(null);
  const lanes = laneOrder(layout, china);
  // As they were when the editing began: a frame that moves in the page
  // would lose its focus and the pointer.
  const [first] = useState(lanes);
  const frames = [...first, ...lanes.filter((pad) => !first.includes(pad))];

  const move = (pad: Pad, to: number) => {
    const next = moveLane(lanes, pad, to);
    if (next !== lanes) onLayout({ ...layout, lanes: next });
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current;
    const box = root.current?.getBoundingClientRect();
    if (!d || d.pointer !== e.pointerId || !box?.width) return;
    move(
      d.pad,
      Math.floor(((e.clientX - box.left) / box.width) * lanes.length),
    );
  };
  const end = (e: PointerEvent) => {
    if (drag.current?.pointer === e.pointerId) drag.current = null;
  };

  // The chosen lane's keys, wherever the focus is: one chosen by hitting its
  // pad has none.
  const press = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    press.current = (e) => {
      if (!selected || e.ctrlKey || e.altKey || e.metaKey) return;
      const at = lanes.indexOf(selected);
      const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (at < 0 || by === undefined) return;
      e.preventDefault();
      move(selected, at + by);
    };
  });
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
      data-testid="lane-order-editor"
    >
      <div
        className={styles.head}
        role="toolbar"
        aria-label={t('visualizer.order.title')}
      >
        <strong>{t('visualizer.order.title')}</strong>
        <span className={styles.hint}>{t('visualizer.order.hint')}</span>
        <button
          type="button"
          disabled={!layout.lanes}
          onClick={() => onLayout({ ...layout, lanes: undefined })}
        >
          {t('visualizer.order.reset')}
        </button>
        <button type="button" onClick={onCancel}>
          {t('visualizer.layout.cancel')}
        </button>
        <button type="button" className={styles.done} onClick={onDone}>
          {t('visualizer.layout.done')}
        </button>
      </div>
      <div role="group" aria-label={t('visualizer.lanes')}>
        {frames.map((pad) => (
          <button
            key={pad}
            type="button"
            className={`${styles.lane} ${pad === selected ? styles.chosen : ''}`}
            style={{
              left: `${(lanes.indexOf(pad) / lanes.length) * 100}%`,
              width: `${100 / lanes.length}%`,
            }}
            aria-label={t('visualizer.order.lane', {
              name: t(PAD_NAMES[pad]),
              place: lanes.indexOf(pad) + 1,
            })}
            aria-pressed={pad === selected}
            // A small window shows no names.
            title={t(PAD_NAMES[pad])}
            onFocus={() => onSelect(pad)}
            onPointerDown={(e) => {
              if (e.button !== 0 || drag.current) return;
              onSelect(pad);
              drag.current = { pointer: e.pointerId, pad };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={onMove}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
          />
        ))}
      </div>
    </div>
  );
}
