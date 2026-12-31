/**
 * The piano roll (D11, #340, docs/midi-design.md §3; canvas 「ICE デスクトップ
 * UI案」 › MidiPianoRoll): the lower half of the arrange view, one MIDI clip.
 *
 * - 選ぶ: a click chooses (Shift / Ctrl adds), a drag moves the chosen notes or
 *   stretches them by an end, a drag from an empty place frames notes.
 * - 描く: a press puts a note in, dragged to its length. 消す: over the notes.
 * - The lane below: the strengths, drawn anew by dragging over the bars.
 *
 * A drag is only shown until it is let go; then it is one edit, one step of
 * undo. The notes are the desktop's (`lib/engine/midiEditor.ts`).
 */
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { OpenMidi } from '../../hooks/useMidiEditor';
import { useT } from '../../hooks/useT';
import { arrangeBars, followScroll } from '../../lib/arrange';
import type { EditedNote, MidiEdit } from '../../lib/engine/midiEdit';
import type { EngineSong } from '../../lib/engine/songParts';
import { placeOfTick } from '../../lib/engine/timeline';
import {
  copyDistance,
  DEFAULT_GRID,
  drawnStrengths,
  fitScale,
  GRIDS,
  gridStart,
  isBlackKey,
  KEY_H,
  KEYS,
  keyName,
  keyOfY,
  neighbour,
  NEW_VELOCITY,
  NOTE_MIN_PX,
  noteAt,
  notesInBox,
  ROLL_H,
  rollKey,
  scaleStep,
  shiftOf,
  shownNotes,
  STRENGTH_H,
  strengthHeight,
  stretchOf,
  yOfKey,
  type Box,
  type Range,
} from '../../lib/pianoRoll';
import type { MessageKey } from '../../lib/i18n/i18n';
import { Quantize } from './Quantize';
import styles from './PianoRoll.module.css';

/** The keys' column. */
export const KEYS_PX = 56;
const RULER_H = 22;
/** A pointer moves this far before a press becomes a drag. */
const DRAG_PX = 3;
/** Before the width is known. */
const SOME_WIDTH = 800;

type Tool = 'select' | 'draw' | 'erase';
const TOOLS: readonly { id: Tool; label: MessageKey }[] = [
  { id: 'select', label: 'pianoRoll.tool.select' },
  { id: 'draw', label: 'pianoRoll.tool.draw' },
  { id: 'erase', label: 'pianoRoll.tool.erase' },
];

type Drag = { x0: number; y0: number; moved: boolean } & (
  | { kind: 'move'; ids: number[]; ticks: number; keys: number }
  | {
      kind: 'stretch';
      ids: number[];
      edge: 'start' | 'end';
      ticks: number;
    }
  | {
      kind: 'frame';
      box: Box;
      before: ReadonlySet<number>;
      was: ReadonlySet<number>;
    }
  | { kind: 'draw'; at: number; len: number; key: number }
  | { kind: 'erase'; ids: ReadonlySet<number>; x: number; y: number }
  | {
      kind: 'strength';
      values: ReadonlyMap<number, number>;
      x: number;
      y: number;
    }
);

export type PianoRollProps = {
  open: OpenMidi;
  song: EngineSong;
  /** The clip in the song: its name, its track's, where it begins. */
  clip: { id: string; track: string; tick: number; in: number; len: number };
  /** The playhead, in the song's ticks. */
  tick: number;
  playing: boolean;
  /** The view follows the playhead until it is scrolled by hand. */
  follow: boolean;
  onUnfollow(): void;
  /** No seeking. */
  locked: boolean;
  /** A take is being recorded: nothing can be changed. */
  recording: boolean;
  expanded: boolean;
  onExpand(on: boolean): void;
  /** The view's live region. */
  say(message: string): void;
  onSeek(tick: number): void;
  /** It was closed. */
  onClosed(): void;
};

export function PianoRoll({
  open: { editor, state, quantize, setQuantize },
  song,
  clip,
  tick,
  playing,
  follow,
  onUnfollow,
  locked,
  recording,
  expanded,
  onExpand,
  say,
  onSeek,
  onClosed,
}: PianoRollProps) {
  const t = useT();
  const help = useId();
  const [tool, setTool] = useState<Tool>('select');
  const [grid, setGrid] = useState(DEFAULT_GRID);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [quantizing, setQuantizing] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const show = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  const view = state?.view ?? null;
  const from = clip.in;
  const end = clip.in + clip.len;
  const range: Range = useMemo(() => ({ from, end }), [from, end]);
  const all = view?.notes;
  const notes = useMemo(() => shownNotes(all ?? [], range), [all, range]);
  const chosen = useMemo(
    () => notes.filter(([id]) => selected.has(id)),
    [notes, selected],
  );
  const ids = chosen.map(([id]) => id);

  // --- The picture's size ---------------------------------------------------

  const scroller = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(SOME_WIDTH);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const read = () => {
      if (el.clientWidth > KEYS_PX) setRoom(el.clientWidth - KEYS_PX);
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  /** Pixels a tick; null = the clip fills the width. */
  const [zoom, setZoom] = useState<number | null>(null);
  const scale = zoom ?? fitScale(room, clip.len);
  const width = Math.max(1, Math.ceil(clip.len * scale));
  // Ctrl + wheel zooms where the pointer is.
  const scaleRef = useRef(scale);
  const drawnScale = useRef(scale);
  const keepAt = useRef<{ tick: number; x: number } | null>(null);
  const ours = useRef<number | null>(null);
  useLayoutEffect(() => {
    scaleRef.current = scale;
    drawnScale.current = scale;
    const el = scroller.current;
    if (el && keepAt.current) {
      el.scrollLeft = keepAt.current.tick * scale - keepAt.current.x;
      // Not scrolled by hand: the view goes on following.
      ours.current = el.scrollLeft;
    }
    keepAt.current = null;
  }, [scale]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      const x = e.clientX - el.getBoundingClientRect().left - KEYS_PX;
      const now = scaleRef.current;
      const next = scaleStep(now, e.deltaY < 0 ? 1 : -1);
      if (next === now) return;
      // Several turns may come before one is drawn.
      keepAt.current ??= { tick: (el.scrollLeft + x) / now, x };
      scaleRef.current = next;
      // Back where it was: nothing will be drawn.
      if (next === drawnScale.current) keepAt.current = null;
      setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  // Opened: its notes in the middle, and the keyboard on them.
  const ready = view !== null;
  const edit = view?.edit;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || edit === undefined) return;
    const keys = shownNotes(editor.get()?.view?.notes ?? [], range).map(
      (n) => n[3],
    );
    const middle =
      keys.length > 0 ? (Math.min(...keys) + Math.max(...keys)) / 2 : 60;
    el.scrollTop =
      yOfKey(middle) - (el.clientHeight - RULER_H - STRENGTH_H - KEY_H) / 2;
    surface.current?.focus({ preventScroll: true });
    // Only when it opens: not each time the clip is trimmed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, editor]);

  const clipStart = clip.tick - clip.in;
  const x = (tick - clip.tick) * scale;
  const inside = tick >= clip.tick && tick < clip.tick + clip.len;
  const lastLeft = useRef(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing || !follow || !inside) return;
    const next = followScroll(
      el.scrollLeft,
      Math.max(0, el.clientWidth - KEYS_PX),
      x,
    );
    if (next === null || next === el.scrollLeft) return;
    el.scrollLeft = next;
    ours.current = el.scrollLeft;
  }, [playing, follow, inside, x]);
  const onScroll = () => {
    const el = scroller.current;
    if (!el || el.scrollLeft === lastLeft.current) return;
    lastLeft.current = el.scrollLeft;
    const mine =
      ours.current !== null && Math.abs(el.scrollLeft - ours.current) < 2;
    ours.current = null;
    if (!mine && playing && follow) onUnfollow();
  };

  // --- Edits ------------------------------------------------------------------

  const words = (change: MidiEdit, count: number): string => {
    const n = { count: String(count) };
    switch (change.op) {
      case 'add':
        return t('pianoRoll.said.added', n);
      case 'remove':
        return t('pianoRoll.said.removed', n);
      case 'move':
        return t('pianoRoll.said.moved', n);
      case 'stretch':
        return t('pianoRoll.said.stretched', n);
      case 'velocity':
        return t('pianoRoll.said.strength', n);
      case 'duplicate':
        return t('pianoRoll.said.copied', n);
      case 'quantize':
        return t('pianoRoll.said.quantized', n);
      case 'undo':
        return t('pianoRoll.said.undone');
      case 'redo':
        return t('pianoRoll.said.redone');
    }
  };
  const [failure, setFailure] = useState('');
  const copying = useRef(false);
  const change = async (what: MidiEdit) => {
    if (recording) {
      say(t('arrange.edit.recording'));
      return;
    }
    // The first copies are not chosen yet: these would land on them.
    if (what.op === 'duplicate' && copying.current) return;
    if (what.op === 'duplicate') copying.current = true;
    const before = editor.get()?.view?.rev;
    try {
      const next = await editor.change(what);
      setFailure('');
      if (next.made.length > 0) setSelected(new Set(next.made));
      if (next.rev === before) {
        say(t('pianoRoll.said.nothing'));
        return;
      }
      const count =
        what.op === 'add'
          ? what.notes.length
          : what.op === 'velocity'
            ? what.values.length
            : what.op === 'quantize' && what.ids.length === 0
              ? notes.length
              : 'ids' in what
                ? what.ids.length
                : 0;
      const one =
        what.op === 'move' && what.ids.length === 1
          ? next.notes.find(([id]) => id === what.ids[0])
          : undefined;
      const copy = next.notes.find(([id]) => id === next.made[0]);
      const seen = one ?? (what.op === 'duplicate' ? copy : undefined);
      if (seen) reveal(seen);
      say(one ? noteWords(one) : words(what, count));
    } catch (e) {
      const message = t('pianoRoll.changeFailed', { error: String(e) });
      setFailure(message);
      say(message);
    } finally {
      if (what.op === 'duplicate') copying.current = false;
    }
  };
  const noteWords = ([, at, , key, velocity]: EditedNote) => {
    const place = placeOfTick(song, clipStart + at);
    return t('pianoRoll.note', {
      key: keyName(key),
      bar: String(place.bar),
      beat: String(place.beat),
      strength: String(velocity),
    });
  };
  const close = async () => {
    if (await editor.close()) onClosed();
  };
  const reveal = ([, at, len, key]: EditedNote) => {
    const el = scroller.current;
    if (!el) return;
    const [left, right] = [(at - from) * scale, (at + len - from) * scale];
    const seen = el.clientWidth - KEYS_PX;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + seen)
      el.scrollLeft = Math.min(left, right - seen);
    const y = yOfKey(key);
    const high = el.clientHeight - RULER_H - STRENGTH_H;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + KEY_H > el.scrollTop + high) el.scrollTop = y + KEY_H - high;
  };

  // A take, or a file that has not come: the window does not open again by itself.
  if (quantizing && (!ready || recording)) setQuantizing(false);
  const backToNotes = () => {
    setQuantizing(false);
    surface.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    const onNotes = e.target === surface.current;
    // The grid's list keeps its keys, Esc too.
    if ((e.target as Element).tagName === 'SELECT') return;
    const what = rollKey(e, ids, grid);
    if (!what) return;
    if (what.do === 'close') {
      e.preventDefault();
      e.stopPropagation();
      if (dragRef.current) onCancel();
      else if (quantizing) backToNotes();
      else void close();
      return;
    }
    const inWindow = (e.target as Element).closest('[role="dialog"]') !== null;
    if (what.do === 'quantize' && ready && (onNotes || inWindow)) {
      e.preventDefault();
      if (!dragRef.current && !e.repeat) applyQuantize();
      return;
    }
    const history =
      what.do === 'edit' &&
      (what.edit.op === 'undo' || what.edit.op === 'redo');
    // The buttons and the grid keep their own keys.
    if (!ready || (!onNotes && !history)) return;
    if (dragRef.current) {
      e.preventDefault();
      return;
    }
    if (what.do === 'next' || what.do === 'previous') {
      const next = neighbour(notes, selected, what.do === 'next' ? 1 : -1);
      // Past the last one Tab goes on to what follows the notes.
      if (!next) return;
      e.preventDefault();
      setSelected(new Set([next[0]]));
      reveal(next);
      say(noteWords(next));
      return;
    }
    e.preventDefault();
    if (what.do !== 'edit') {
      setSelected(new Set(notes.map(([id]) => id)));
      say(t('pianoRoll.selected', { count: String(notes.length) }));
      return;
    }
    void change(
      what.edit.op === 'duplicate'
        ? { ...what.edit, ticks: copyDistance(chosen, grid) }
        : what.edit,
    );
  };

  // --- The pointer --------------------------------------------------------------

  const pointIn = (e: PointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  /** The song's bars as far as the clip goes. */
  const bars = useMemo(
    () =>
      arrangeBars(song, clip.tick + clip.len).filter(
        (b) => b.tick + b.ticks > clip.tick && b.tick < clip.tick + clip.len,
      ),
    [song, clip.tick, clip.len],
  );
  /** The chosen notes, or all of the clip's. */
  const applyQuantize = () => {
    backToNotes();
    if (notes.length === 0) return;
    void change({
      op: 'quantize',
      ids,
      ...quantize,
      bars: bars.map((b) => b.tick - clipStart),
    });
  };
  /** The file's tick of the grid line at or before `x`. */
  const lineAt = (px: number) =>
    Math.max(
      from,
      gridStart(bars, clip.tick + Math.max(0, px) / scale, grid) - clipStart,
    );
  const steps = (dx: number) => Math.round(dx / scale / grid) * grid;

  const framed = (d: { before: ReadonlySet<number>; box: Box }) =>
    new Set([...d.before, ...notesInBox(notes, d.box, scale, from)]);

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !ready) return;
    if (recording) {
      say(t('arrange.edit.recording'));
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const p = pointIn(e);
    const start = { x0: p.x, y0: p.y, moved: false };
    const hit = noteAt(notes, p.x, p.y, scale, from);
    if (tool === 'erase') {
      show({
        ...start,
        kind: 'erase',
        ids: new Set(hit ? [hit.note[0]] : []),
        ...p,
      });
      return;
    }
    if (hit) {
      const id = hit.note[0];
      const add = e.shiftKey || e.ctrlKey || e.metaKey;
      if (add && selected.has(id)) {
        const left = new Set(selected);
        left.delete(id);
        setSelected(left);
        return;
      }
      const next = selected.has(id)
        ? selected
        : new Set(add ? [...selected, id] : [id]);
      setSelected(next);
      if (next !== selected) say(noteWords(hit.note));
      const those = notes.flatMap(([n]) => (next.has(n) ? [n] : []));
      show(
        hit.part === 'body'
          ? { ...start, kind: 'move', ids: those, ticks: 0, keys: 0 }
          : {
              ...start,
              kind: 'stretch',
              ids: those,
              edge: hit.part,
              ticks: 0,
            },
      );
      return;
    }
    if (tool === 'draw') {
      if (p.x >= width) return;
      const at = lineAt(p.x);
      // The picture is a part of a pixel wider than the clip.
      if (at >= end) return;
      const len = Math.min(end, at + grid) - at;
      show({ ...start, kind: 'draw', at, len, key: keyOfY(p.y) });
      return;
    }
    const before =
      e.shiftKey || e.ctrlKey || e.metaKey ? selected : new Set<number>();
    show({
      ...start,
      kind: 'frame',
      box: { x0: p.x, y0: p.y, x1: p.x, y1: p.y },
      before,
      was: selected,
    });
    setSelected(before);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.kind === 'strength') return;
    const p = pointIn(e);
    const [dx, dy] = [p.x - d.x0, p.y - d.y0];
    if (!d.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    const moved = true;
    if (d.kind === 'move') {
      const those = notes.filter(([id]) => d.ids.includes(id));
      // Alt: off the grid.
      const ticks = e.altKey ? Math.round(dx / scale) : steps(dx);
      const keys = -Math.round(dy / KEY_H);
      show({ ...d, moved, ...shiftOf(those, ticks, keys, range) });
    } else if (d.kind === 'stretch') {
      const ticks = e.altKey ? Math.round(dx / scale) : steps(dx);
      show({ ...d, moved, ticks });
    } else if (d.kind === 'draw') {
      const to = Math.max(d.at, lineAt(p.x)) + grid;
      show({ ...d, moved, len: Math.min(end, to) - d.at });
    } else if (d.kind === 'erase') {
      const over = notesInBox(
        notes,
        { x0: d.x, y0: d.y, x1: p.x, y1: p.y },
        scale,
        from,
      );
      // Only a slow stroke says which notes it went over; a fast one takes
      // the ones along its way, sampled.
      const hits = over.filter((id) => crossed(id, d, p));
      show({ ...d, moved, ids: new Set([...d.ids, ...hits]), ...p });
    } else {
      const box = { ...d.box, x1: p.x, y1: p.y };
      show({ ...d, moved, box });
      setSelected(framed({ before: d.before, box }));
    }
  };
  /** The stroke from `a` to `b` went over note `id`. */
  const crossed = (
    id: number,
    a: { x: number; y: number },
    b: { x: number; y: number },
  ) => {
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 3));
    return Array.from({ length: n + 1 }, (_, i) => i / n).some(
      (f) =>
        noteAt(
          notes.filter((note) => note[0] === id),
          a.x + (b.x - a.x) * f,
          a.y + (b.y - a.y) * f,
          scale,
          from,
        ) !== null,
    );
  };
  // What was let go shows until the notes come back changed.
  const letGo = (what: MidiEdit) => {
    const held = dragRef.current;
    dragRef.current = null;
    void change(what).finally(() => setDrag((d) => (d === held ? null : d)));
  };
  const onUp = () => {
    const d = dragRef.current;
    if (!d) return;
    if (recording) show(null);
    else if (d.kind === 'draw') {
      const { at, len, key } = d;
      letGo({ op: 'add', notes: [{ at, len, key, velocity: NEW_VELOCITY }] });
    } else if (d.kind === 'erase' && d.ids.size > 0)
      letGo({ op: 'remove', ids: [...d.ids] });
    else if (d.kind === 'move' && (d.ticks !== 0 || d.keys !== 0))
      letGo({ op: 'move', ids: d.ids, ticks: d.ticks, keys: d.keys });
    else if (d.kind === 'stretch' && d.ticks !== 0)
      letGo({
        op: 'stretch',
        ids: d.ids,
        start: d.edge === 'start' ? d.ticks : 0,
        end: d.edge === 'end' ? d.ticks : 0,
      });
    else if (d.kind === 'strength' && d.values.size > 0)
      letGo({ op: 'velocity', values: [...d.values] });
    else {
      show(null);
      if (d.kind === 'frame' && d.moved)
        // Not `selected`: the last move may not have been drawn yet.
        say(t('pianoRoll.selected', { count: String(framed(d).size) }));
    }
  };
  const onCancel = () => {
    const d = dragRef.current;
    if (d?.kind === 'frame') setSelected(d.was);
    show(null);
  };

  /** The bars a stroke draws: the chosen notes' when it began on one of them. */
  const drawable = (px: number) => {
    const near = drawnStrengths(
      chosen,
      { x: px, y: 0 },
      { x: px, y: 0 },
      scale,
      from,
    );
    return near.length > 0 ? chosen : notes;
  };
  const strengthNotes = useRef<readonly EditedNote[]>([]);
  const onStrength = (e: PointerEvent<HTMLDivElement>, down: boolean) => {
    const p = pointIn(e);
    if (down) {
      if (e.button !== 0 || !ready) return;
      if (recording) {
        say(t('arrange.edit.recording'));
        return;
      }
      e.currentTarget.setPointerCapture?.(e.pointerId);
      // For Esc.
      surface.current?.focus({ preventScroll: true });
      strengthNotes.current = drawable(p.x);
    }
    const d = dragRef.current;
    if (!down && d?.kind !== 'strength') return;
    const was = d?.kind === 'strength' ? d : null;
    const values = new Map(was?.values);
    for (const [id, v] of drawnStrengths(
      strengthNotes.current,
      was ?? p,
      p,
      scale,
      from,
    ))
      values.set(id, v);
    show({
      kind: 'strength',
      x0: was?.x0 ?? p.x,
      y0: was?.y0 ?? p.y,
      moved: !down,
      values,
      ...p,
    });
  };

  // --- What is drawn --------------------------------------------------------------

  const drawn = useMemo((): readonly EditedNote[] => {
    if (!drag) return notes;
    if (drag.kind === 'move') {
      const those = new Set(drag.ids);
      return notes.map((n) =>
        those.has(n[0])
          ? [n[0], n[1] + drag.ticks, n[2], n[3] + drag.keys, n[4]]
          : n,
      );
    }
    if (drag.kind === 'stretch') {
      const those = new Set(drag.ids);
      const [a, b] = drag.edge === 'start' ? [drag.ticks, 0] : [0, drag.ticks];
      return notes.map((n) =>
        those.has(n[0]) ? stretchOf(n, a, b, range) : n,
      );
    }
    if (drag.kind === 'erase') return notes.filter(([id]) => !drag.ids.has(id));
    if (drag.kind === 'strength')
      return notes.map(([id, at, len, key, v]) => [
        id,
        at,
        len,
        key,
        drag.values.get(id) ?? v,
      ]);
    if (drag.kind === 'draw')
      return [...notes, [-1, drag.at, drag.len, drag.key, NEW_VELOCITY]];
    return notes;
  }, [notes, drag, range]);

  const first = placeOfTick(song, clip.tick).bar;
  const last = placeOfTick(song, clip.tick + Math.max(0, clip.len - 1)).bar;
  const barPx = (bars[0]?.ticks ?? 3840) * scale;
  const every = [1, 2, 4, 8, 16, 32].find((n) => n * barPx >= 28) ?? 64;
  const dragLabel = () => {
    if (drag?.kind !== 'move' || !drag.moved) return null;
    const { ticks, keys } = drag;
    const step = Math.abs(ticks) / grid;
    const parts = [
      t('pianoRoll.selected', { count: String(drag.ids.length) }),
      keys !== 0 &&
        t(keys > 0 ? 'pianoRoll.drag.up' : 'pianoRoll.drag.down', {
          count: String(Math.abs(keys)),
        }),
      ticks !== 0 &&
        t(ticks > 0 ? 'pianoRoll.drag.later' : 'pianoRoll.drag.earlier', {
          count: String(Math.round(step * 10) / 10),
        }),
    ];
    const lead = drawn.find(([id]) => id === drag.ids[0]);
    if (!lead) return null;
    return (
      <span
        className={styles.dragLabel}
        style={{
          left: Math.max(0, (lead[1] - from) * scale),
          top: Math.max(0, yOfKey(lead[3]) - 24),
        }}
        aria-hidden="true"
        data-testid="piano-roll-drag"
      >
        {parts.filter(Boolean).join(' · ')}
      </span>
    );
  };

  const note = state?.waiting
    ? t('pianoRoll.waiting')
    : state?.error
      ? t('pianoRoll.failed', { error: state.error })
      : ready
        ? ''
        : t('pianoRoll.opening');
  const trouble = state?.saveError
    ? t('pianoRoll.saveFailed', { error: state.saveError })
    : failure;
  // Said once each.
  const news = state?.replaced
    ? t('pianoRoll.replaced')
    : view?.recovered
      ? t('pianoRoll.recovered')
      : '';
  const sayRef = useRef(say);
  useEffect(() => {
    sayRef.current = say;
  });
  const toSay = note || (state?.saveError ? trouble : '') || news;
  useEffect(() => {
    if (toSay) sayRef.current(toSay);
  }, [toSay]);

  return (
    <section
      className={styles.roll}
      data-expanded={expanded || undefined}
      aria-label={t('pianoRoll.title')}
      data-testid="piano-roll"
      onKeyDown={onKeyDown}
      onBlur={(e) => {
        // Gone to something else: what was changed goes into the song.
        if (!e.currentTarget.contains(e.relatedTarget)) void editor.save();
      }}
    >
      <div className={styles.bar}>
        <strong className={styles.name}>
          {t('pianoRoll.clip', {
            clip: clip.id,
            track: clip.track,
            from: String(first),
            to: String(last),
          })}
        </strong>
        <span
          className={styles.group}
          role="group"
          aria-label={t('pianoRoll.tools')}
        >
          <span className={styles.label} aria-hidden="true">
            {t('pianoRoll.tools')}
          </span>
          {TOOLS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={tool === id}
              onClick={() => setTool(id)}
            >
              {t(label)}
            </button>
          ))}
        </span>
        <Quantize
          open={quantizing}
          onOpen={setQuantizing}
          settings={quantize}
          onSettings={setQuantize}
          chosen={ids.length}
          disabled={!ready || recording}
          onApply={applyQuantize}
          onCancel={backToNotes}
        />
        <label className={styles.group}>
          <span className={styles.label}>{t('pianoRoll.grid')}</span>
          <select
            value={grid}
            onChange={(e) => setGrid(Number(e.currentTarget.value))}
            data-testid="piano-roll-grid"
          >
            {GRIDS.map(({ ticks, label }) => (
              <option key={ticks} value={ticks}>
                {t(label)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          aria-label={t('pianoRoll.undo')}
          aria-keyshortcuts="Control+Z"
          disabled={!view?.undo || recording}
          onClick={() => void change({ op: 'undo' })}
        >
          ↶
        </button>
        <button
          type="button"
          aria-label={t('pianoRoll.redo')}
          aria-keyshortcuts="Control+Shift+Z"
          disabled={!view?.redo || recording}
          onClick={() => void change({ op: 'redo' })}
        >
          ↷
        </button>
        {trouble || news ? (
          <span
            className={trouble ? styles.trouble : styles.news}
            data-testid="piano-roll-note"
          >
            {trouble || news}
          </span>
        ) : null}
        <span className={styles.space} />
        <button
          type="button"
          aria-pressed={expanded}
          onClick={() => onExpand(!expanded)}
        >
          {t('pianoRoll.expand')}
        </button>
        <button
          type="button"
          aria-label={t('pianoRoll.closeLabel')}
          onClick={() => void close()}
        >
          {t('pianoRoll.close')}
        </button>
      </div>
      <div
        ref={scroller}
        className={styles.scroller}
        onScroll={onScroll}
        data-testid="piano-roll-scroller"
      >
        <div className={styles.canvas} style={{ width: KEYS_PX + width }}>
          {/* Mouse only, like the arrange view's. */}
          <div className={styles.ruler} aria-hidden="true">
            <span className={styles.corner} />
            <div
              className={styles.rulerLane}
              onClick={(e) => {
                if (locked) return;
                const r = e.currentTarget.getBoundingClientRect();
                const at = clip.tick + (e.clientX - r.left) / scale;
                const bar = bars.findLast((b) => b.tick <= at);
                if (bar) onSeek(gridStart(bars, at, bar.beatTicks));
              }}
              data-testid="piano-roll-ruler"
            >
              {bars.map((b) =>
                (b.bar - 1) % every === 0 ? (
                  <span
                    key={b.bar}
                    style={{ left: Math.max(0, (b.tick - clip.tick) * scale) }}
                  >
                    {b.bar}
                  </span>
                ) : null,
              )}
            </div>
          </div>
          <div className={styles.field} style={{ height: ROLL_H }}>
            <Keyboard />
            <div
              ref={surface}
              className={styles.surface}
              data-tool={tool}
              style={{ width }}
              role="application"
              aria-label={t('pianoRoll.notes', {
                count: String(notes.length),
              })}
              aria-describedby={help}
              tabIndex={0}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onCancel}
              data-testid="piano-roll-notes"
            >
              <Lines bars={bars} clip={clip.tick} scale={scale} width={width} />
              <Notes
                notes={drawn}
                selected={selected}
                scale={scale}
                from={from}
              />
              {drag?.kind === 'frame' && drag.moved ? (
                <span
                  className={styles.frame}
                  style={{
                    left: Math.min(drag.box.x0, drag.box.x1),
                    top: Math.min(drag.box.y0, drag.box.y1),
                    width: Math.abs(drag.box.x1 - drag.box.x0),
                    height: Math.abs(drag.box.y1 - drag.box.y0),
                  }}
                />
              ) : null}
              {dragLabel()}
            </div>
          </div>
          <div className={styles.strengths} aria-hidden="true">
            <span className={styles.strengthName}>
              {t('pianoRoll.strength')}
            </span>
            <div
              className={styles.strengthLane}
              style={{ width }}
              // The focus stays on the notes, where the press puts it.
              onMouseDown={(e) => e.preventDefault()}
              onPointerDown={(e) => onStrength(e, true)}
              onPointerMove={(e) => onStrength(e, false)}
              onPointerUp={onUp}
              onPointerCancel={onCancel}
              data-testid="piano-roll-strengths"
            >
              <Strengths
                notes={drawn}
                selected={selected}
                scale={scale}
                from={from}
              />
            </div>
          </div>
          {inside ? (
            <span
              className={styles.playhead}
              style={{ left: KEYS_PX + x }}
              aria-hidden="true"
              data-testid="piano-roll-playhead"
            />
          ) : null}
        </div>
        {note ? <p className={styles.note}>{note}</p> : null}
      </div>
      <p id={help} className={styles.help}>
        {t('pianoRoll.keys')}
      </p>
    </section>
  );
}

const ALL_KEYS = Array.from({ length: KEYS }, (_, key) => key);

const Keyboard = memo(function Keyboard() {
  return (
    <div className={styles.keys} aria-hidden="true">
      {ALL_KEYS.map((key) => (
        <span
          key={key}
          className={isBlackKey(key) ? styles.black : undefined}
          style={{ top: yOfKey(key), height: KEY_H }}
        >
          {key % 12 === 0 ? keyName(key) : ''}
        </span>
      ))}
    </div>
  );
});

const Lines = memo(function Lines({
  bars,
  clip,
  scale,
  width,
}: {
  bars: ReturnType<typeof arrangeBars>;
  clip: number;
  scale: number;
  width: number;
}) {
  const at = (tick: number) => {
    const x = (tick - clip) * scale;
    return x >= 0 && x < width ? `M${x.toFixed(1)} 0V${ROLL_H}` : '';
  };
  const beats = bars.flatMap((b) =>
    Array.from({ length: Math.round(b.ticks / b.beatTicks) - 1 }, (_, i) =>
      at(b.tick + (i + 1) * b.beatTicks),
    ),
  );
  return (
    <svg
      className={styles.lines}
      width={width}
      height={ROLL_H}
      aria-hidden="true"
    >
      {ALL_KEYS.filter(isBlackKey).map((key) => (
        <rect key={key} y={yOfKey(key)} width={width} height={KEY_H} />
      ))}
      <path d={beats.join('')} className={styles.beat} />
      <path
        d={bars.map((b) => at(b.tick)).join('')}
        className={styles.barLine}
      />
    </svg>
  );
});

type Drawn = {
  notes: readonly EditedNote[];
  selected: ReadonlySet<number>;
  scale: number;
  from: number;
};

const Notes = memo(function Notes({ notes, selected, scale, from }: Drawn) {
  return (
    <svg className={styles.noteLayer} aria-hidden="true">
      {notes.map(([id, at, len, key, velocity]) => (
        <rect
          key={id}
          className={selected.has(id) || id < 0 ? styles.chosen : undefined}
          x={(at - from) * scale}
          y={yOfKey(key) + 1}
          width={Math.max(NOTE_MIN_PX, len * scale - 1)}
          height={KEY_H - 2}
          rx={3}
          fillOpacity={0.45 + (velocity / 127) * 0.55}
          data-testid={`note-${id}`}
        />
      ))}
    </svg>
  );
});

const Strengths = memo(function Strengths({
  notes,
  selected,
  scale,
  from,
}: Drawn) {
  // The chosen ones on top: a chord's bars lie in one place.
  const bars = [...notes].sort(
    (a, b) => Number(selected.has(a[0])) - Number(selected.has(b[0])),
  );
  return (
    <svg className={styles.noteLayer} aria-hidden="true">
      {bars.map(([id, at, , , velocity]) => {
        const h = strengthHeight(velocity);
        return (
          <rect
            key={id}
            className={selected.has(id) || id < 0 ? styles.chosen : undefined}
            x={(at - from) * scale}
            y={STRENGTH_H - 6 - h}
            width={4}
            height={h}
            data-testid={`strength-${id}`}
          />
        );
      })}
    </svg>
  );
});
