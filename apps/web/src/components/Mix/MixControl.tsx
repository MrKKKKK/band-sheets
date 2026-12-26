/**
 * One control of a MIX strip (D7-1): the fader, the pan or a send's knob.
 * A slider (`role="slider"`) dragged by the pointer (relative to where it
 * was pressed; Shift = fine) or moved by the keys (↑ → / ↓ ←, Page Up /
 * Down, Home / End); a double click puts it back to its default.
 *
 * While it moves, `onPreview` gets each value (the engine hears it); when
 * it is let go (pointer up, the key up) `onCommit` gets the last one once
 * (the one edit of the song's text). Until the text has the new value the
 * control keeps showing it.
 */
import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export type MixControlProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  /** The travel (0 … 1) of a value, and back. */
  toPos(value: number): number;
  fromPos(pos: number): number;
  valueText(value: number): string;
  /** Arrow keys / Page keys. */
  step: number;
  bigStep: number;
  /** A double click. */
  defaultValue: number;
  /** `knob` = dragged up and down like a fader, drawn round. */
  orientation: 'vertical' | 'horizontal' | 'knob';
  disabled?: boolean;
  onPreview(value: number): void;
  /** True when the song's text took it (so the new value is shown until it comes). */
  onCommit(value: number): boolean;
  className?: string;
  /** Draws the control at a travel (0 … 1). */
  children(pos: number): ReactNode;
  testId?: string;
};

/** How far (px) a knob is dragged for its whole travel. */
const KNOB_PX = 120;

const KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

export function MixControl(props: MixControlProps) {
  const { value, min, max, toPos, fromPos, disabled = false } = props;
  const [live, setLive] = useState<number | null>(null);
  // The value let go of, shown until the text's value changes.
  const [pending, setPending] = useState<{ from: number; to: number } | null>(
    null,
  );
  if (pending && value !== pending.from) setPending(null);
  const shown = live ?? (pending ? pending.to : value);
  const drag = useRef<{
    x: number;
    y: number;
    pos: number;
    length: number;
    moved: boolean;
  } | null>(null);
  const liveRef = useRef<number | null>(null);

  const clamp = (v: number) => Math.min(max, Math.max(min, v));
  const move = (v: number) => {
    const next = clamp(v);
    liveRef.current = next;
    setLive(next);
    props.onPreview(next);
  };
  const commit = () => {
    const v = liveRef.current;
    liveRef.current = null;
    setLive(null);
    if (v === null) return;
    setPending(
      props.onCommit(v) && v !== value ? { from: value, to: v } : null,
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || !KEYS.has(e.key) || e.altKey || e.ctrlKey || e.metaKey)
      return;
    e.preventDefault();
    const fine = e.shiftKey ? 0.2 : 1;
    const delta: Record<string, number> = {
      ArrowUp: props.step * fine,
      ArrowRight: props.step * fine,
      ArrowDown: -props.step * fine,
      ArrowLeft: -props.step * fine,
      PageUp: props.bigStep,
      PageDown: -props.bigStep,
    };
    const from = liveRef.current ?? shown;
    if (e.key === 'Home') move(min);
    else if (e.key === 'End') move(max);
    else move(Math.round((from + delta[e.key]) * 1000) / 1000);
  };

  const pos = Math.max(0, Math.min(1, toPos(shown)));
  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={props.label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(clamp(shown) * 100) / 100}
      aria-valuetext={props.valueText(shown)}
      aria-orientation={
        props.orientation === 'horizontal' ? 'horizontal' : 'vertical'
      }
      aria-disabled={disabled || undefined}
      className={props.className}
      data-testid={props.testId}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (KEYS.has(e.key)) commit();
      }}
      onBlur={commit}
      onDoubleClick={() => {
        if (disabled) return;
        move(props.defaultValue);
        commit();
      }}
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const box = e.currentTarget.getBoundingClientRect();
        drag.current = {
          x: e.clientX,
          y: e.clientY,
          pos: toPos(shown),
          length:
            props.orientation === 'knob'
              ? KNOB_PX
              : Math.max(
                  1,
                  props.orientation === 'vertical' ? box.height : box.width,
                ),
          moved: false,
        };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const along =
          props.orientation === 'horizontal'
            ? e.clientX - d.x
            : d.y - e.clientY;
        if (!d.moved && Math.abs(along) < 2) return;
        d.moved = true;
        const fine = e.shiftKey ? 0.1 : 1;
        move(
          fromPos(Math.max(0, Math.min(1, d.pos + (along / d.length) * fine))),
        );
      }}
      onPointerUp={() => {
        drag.current = null;
        commit();
      }}
      onPointerCancel={() => {
        drag.current = null;
        commit();
      }}
    >
      {props.children(pos)}
    </div>
  );
}
