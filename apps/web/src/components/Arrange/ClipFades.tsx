/**
 * Fades and crossfades in the arrange view (D14, #335, docs/
 * clip-edit-design.md §7; canvas 「ICE デスクトップUI案」 › ClipFade,
 * ClipXfade, ClipInspector): what a clip and an overlap show, the ◆ that
 * sets a fade's length, and a fade's part of the inspector. What is drawn is
 * what `lib/clipEdit.ts` says plays.
 */
import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { useT } from '../../hooks/useT';
import {
  FADE_CURVES,
  fadePath,
  type ClipEdge,
  type ClipOverlap,
  type FadeSide,
} from '../../lib/clipEdit';
import { CURVE_KEYS, SIDE_KEYS } from '../../lib/clipWords';
import type { MessageKey } from '../../lib/i18n/i18n';
import type { ClipFade, FadeCurve } from '../../lib/timeline';
import styles from './ClipFades.module.css';

/** The height the curves are drawn in; stretched to the clip's. */
const H = 100;
const DRAG_PX = 3;
/** A clip narrower than this has no handles (the keys still reach them). */
const HANDLES_PX = 24;

/** A fade as drawn on its clip. */
export interface DrawnFade {
  px: number;
  curve: FadeCurve;
}

/** Inside a clip: its own fades, dark where they take the sound away. */
export function FadeShade({
  width,
  start,
  end,
  testId,
}: {
  width: number;
  start: DrawnFade | null;
  end: DrawnFade | null;
  testId: string;
}) {
  if (!start && !end) return null;
  const one = (side: FadeSide, { px, curve }: DrawnFade) => {
    const x = side === 'in' ? 0 : width - px;
    const d = fadePath(curve, side, x, px, H);
    return (
      <g key={side}>
        <path
          className={styles.dark}
          d={`${d}L${x + (side === 'in' ? 0 : px)} 0Z`}
        />
        <path className={styles.curve} d={d} />
      </g>
    );
  };
  return (
    <svg
      className={styles.shade}
      viewBox={`0 0 ${width} ${H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      data-testid={testId}
    >
      {start ? one('in', start) : null}
      {end ? one('out', end) : null}
    </svg>
  );
}

/**
 * The ◆ on a clip's upper edge, as far in as its fade is long; without a
 * fade a small corner, shown while the clip is chosen or pointed at. By the
 * keyboard it is reached from the clip (F / Shift+F).
 */
export function FadeHandle({
  clip,
  side,
  left,
  width,
  px,
  set,
  chosen,
  ms,
  maxMs,
  valueText,
  onDrag,
  onDrop,
  onKey,
  onMenu,
}: {
  clip: string;
  side: FadeSide;
  /** The clip's, in the lane. */
  left: number;
  width: number;
  /** How far in the handle is. */
  px: number;
  /** A length is written there. */
  set: boolean;
  chosen: boolean;
  ms: number;
  maxMs: number;
  valueText: string;
  /** While dragged; null = given up. */
  onDrag(px: number | null): void;
  onDrop(px: number): void;
  onKey(e: KeyboardEvent<HTMLElement>): void;
  onMenu(at: { x: number; y: number }): void;
}) {
  const t = useT();
  const from = useRef<{ x: number; px: number; moved: boolean } | null>(null);
  const giveUp = () => {
    if (!from.current) return;
    from.current = null;
    onDrag(null);
  };
  const pxAt = (e: PointerEvent, d: { x: number; px: number }) =>
    d.px + (side === 'in' ? e.clientX - d.x : d.x - e.clientX);
  return (
    <span
      role="slider"
      tabIndex={-1}
      className={`${styles.handle} ${styles[side]} ${set ? styles.set : ''}`}
      style={{ left: left + (side === 'in' ? px : width - px) }}
      aria-label={t('arrange.fade.handle', { clip, side: t(SIDE_KEYS[side]) })}
      aria-valuemin={0}
      aria-valuemax={maxMs}
      aria-valuenow={ms}
      aria-valuetext={valueText}
      aria-keyshortcuts="ArrowLeft ArrowRight C 0 Backspace Escape"
      title={t('arrange.fade.hint')}
      data-chosen={chosen || undefined}
      data-narrow={width < HANDLES_PX || undefined}
      data-fade={`${clip}:${side}`}
      data-testid={`fade-${side}-${clip}`}
      onKeyDown={(e) => {
        if (!from.current?.moved) {
          onKey(e);
          return;
        }
        // Dragged: only given up by a key.
        e.preventDefault();
        if (e.key === 'Escape') giveUp();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        from.current = { x: e.clientX, px, moved: false };
        e.currentTarget.setPointerCapture?.(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = from.current;
        if (!d || (!d.moved && Math.abs(e.clientX - d.x) < DRAG_PX)) return;
        d.moved = true;
        onDrag(pxAt(e, d));
      }}
      onPointerUp={(e) => {
        const d = from.current;
        from.current = null;
        if (d?.moved) onDrop(pxAt(e, d));
      }}
      onPointerCancel={giveUp}
      onLostPointerCapture={giveUp}
      onContextMenu={(e) => {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        onMenu(
          e.button === 2
            ? { x: e.clientX, y: e.clientY }
            : { x: r.left, y: r.bottom + 2 },
        );
      }}
    />
  );
}

/** One end of an overlap as its clip has it. */
export interface OverlapEnd {
  edge: ClipEdge;
  /** How long its fade is, drawn. */
  px: number;
}

/**
 * Over two clips that sound at once: the crossfade's × (dotted = worked out,
 * a line = written), a frame where neither fades, hatching where none can
 * be made. `hidden` = the clip that lies behind: a tag chooses it.
 */
export function OverlapMark({
  overlap,
  left,
  width,
  out,
  into,
  hidden,
  onChoose,
}: {
  overlap: ClipOverlap;
  left: number;
  width: number;
  out: OverlapEnd;
  into: OverlapEnd;
  hidden: string;
  onChoose(clip: string): void;
}) {
  const t = useT();
  const { first, second, state } = overlap;
  const off = (e: OverlapEnd) =>
    e.edge.kind === 'written' && e.edge.frames === 0;
  const none = state === 'cross' && off(out) && off(into);
  const auto = out.edge.kind === 'cross' && into.edge.kind === 'cross';
  const line = (side: FadeSide, { edge, px }: OverlapEnd) =>
    (edge.kind === 'cross' || edge.kind === 'written') && edge.frames > 0 ? (
      <path
        className={`${styles.curve} ${edge.kind === 'cross' ? styles.auto : ''}`}
        d={fadePath(edge.curve, side, side === 'in' ? 0 : width - px, px, H)}
      />
    ) : null;
  const words = none
    ? `‖ ${t('arrange.fade.off')}`
    : auto
      ? t('arrange.fade.auto')
      : '';
  return (
    <div
      className={`${styles.overlap} ${
        state !== 'cross' ? styles.cannot : none ? styles.none : ''
      }`}
      style={{ left, width }}
      data-state={state === 'cross' ? (none ? 'none' : 'cross') : state}
      data-testid={`overlap-${first}-${second}`}
    >
      {state === 'cross' && !none ? (
        <svg
          viewBox={`0 0 ${width} ${H}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {line('out', out)}
          {line('in', into)}
        </svg>
      ) : null}
      <div className={styles.overlapWords}>
        {state !== 'many' ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('arrange.overlap.choose', { clip: hidden })}
            title={t('arrange.overlap.choose', { clip: hidden })}
            onClick={() => onChoose(hidden)}
            data-testid={`behind-${hidden}`}
          >
            ◀{width >= 60 ? ` ${hidden}` : ''}
          </button>
        ) : null}
        {words && width >= 90 ? <span aria-hidden="true">{words}</span> : null}
      </div>
    </div>
  );
}

/** A curve's picture on its button. */
function CurveIcon({ curve, side }: { curve: FadeCurve; side: FadeSide }) {
  return (
    <svg viewBox="-2 -2 32 18" width="32" height="18" aria-hidden="true">
      <path className={styles.icon} d={fadePath(curve, side, 0, 28, 14)} />
    </svg>
  );
}

type Choice = 'auto' | 'off' | 'length';
const CHOICES: readonly [Choice, MessageKey][] = [
  ['auto', 'arrange.fade.auto'],
  ['off', 'arrange.fade.off'],
  ['length', 'arrange.fade.length'],
];

/** One end's fade in the inspector: 自動 / フェードなし / 長さを決める. */
export function FadeField({
  side,
  fade,
  rate,
  longest,
  state,
  children,
  onChange,
  onLength,
}: {
  side: FadeSide;
  /** What the line says; none = 自動. */
  fade: ClipFade | undefined;
  /** Frames a second of the clip's file. */
  rate: number;
  /** Frames. */
  longest: number;
  /** What 自動 does here now. */
  state: string;
  /** What can be done with the overlap there. */
  children?: ReactNode;
  onChange(fade: ClipFade | undefined): void;
  /** 「長さを決める」 chosen: from the length it has now. */
  onLength(): void;
}) {
  const t = useT();
  const name = useId();
  const now: Choice = !fade ? 'auto' : fade.frames === 0 ? 'off' : 'length';
  const ms = fade ? Math.round((fade.frames / rate) * 1000) : 0;
  const framesOf = (value: number) =>
    Math.min(longest, Math.max(1, Math.round((value * rate) / 1000)));
  return (
    <fieldset className={styles.field} data-testid={`fade-field-${side}`}>
      <legend>{t(SIDE_KEYS[side])}</legend>
      <div className={styles.choices}>
        {CHOICES.map(([choice, label]) => (
          <label key={choice}>
            <input
              type="radio"
              name={`${name}-how`}
              checked={now === choice}
              onChange={() => {
                if (choice === 'auto') onChange(undefined);
                else if (choice === 'off')
                  onChange({ frames: 0, curve: 'line' });
                else onLength();
              }}
            />
            <span>{t(label)}</span>
          </label>
        ))}
      </div>
      {now === 'length' && fade ? (
        <div className={styles.length}>
          <MsField
            ms={ms}
            label={t('arrange.fade.ms', { side: t(SIDE_KEYS[side]) })}
            onCommit={(value) => onChange({ ...fade, frames: framesOf(value) })}
          />
          <span>ms</span>
          {FADE_CURVES.map((curve) => (
            <label key={curve} className={styles.curveChoice}>
              <input
                type="radio"
                name={`${name}-curve`}
                checked={fade.curve === curve}
                aria-label={t(CURVE_KEYS[curve])}
                onChange={() => onChange({ ...fade, curve })}
              />
              <span title={t(CURVE_KEYS[curve])}>
                <CurveIcon curve={curve} side={side} />
              </span>
            </label>
          ))}
        </div>
      ) : null}
      {now === 'auto' ? <p className={styles.state}>{state}</p> : null}
      {children}
    </fieldset>
  );
}

/** ↑ ↓ = 10 ms (Shift = 100) at once; typed = on Enter or when it is left. */
function MsField({
  ms,
  label,
  onCommit,
}: {
  ms: number;
  label: string;
  onCommit(ms: number): void;
}) {
  const [text, setText] = useState(String(ms));
  const [shown, setShown] = useState(ms);
  if (shown !== ms) {
    setShown(ms);
    setText(String(ms));
  }
  const commit = () => {
    const value = Math.round(Number(text));
    const ok = text.trim() !== '' && Number.isFinite(value) && value > 0;
    if (ok && value !== ms) onCommit(value);
    setText(String(ms));
  };
  return (
    <input
      inputMode="numeric"
      aria-label={label}
      value={text}
      onChange={(e) => setText(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') commit();
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const step = (e.shiftKey ? 100 : 10) * (e.key === 'ArrowUp' ? 1 : -1);
          const typed = Number(text);
          const from = text.trim() && Number.isFinite(typed) ? typed : ms;
          onCommit(Math.max(1, Math.round(from + step)));
          // What it is now, also where it could not go further.
          setText(String(ms));
        } else if (e.key === 'Escape') setText(String(ms));
      }}
    />
  );
}
