/**
 * The piano roll (D11, #340, docs/midi-design.md §3; canvas 「ICE デスクトップ
 * UI案」 › MidiPianoRoll): the lower half of the arrange view, one MIDI clip.
 *
 * - 選ぶ: a click chooses (Shift / Ctrl adds), a drag moves the chosen notes or
 *   stretches them by an end, a drag from an empty place frames notes.
 * - 描く: a press puts a note in, dragged to its length. 消す: over the notes.
 * - The lane below: the strengths, drawn anew by dragging over the bars.
 *
 * A drum track's clip opens as the drum grid (`DrumGrid.tsx`, `lib/drumGrid.ts`;
 * canvas MidiDrumGrid): the same with a row for each pad, and a place the keys
 * go to, where Enter puts a hit.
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
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  DEFAULT_CURSOR_ROW,
  drumGeometry,
  drumRows,
  gridKey,
  gridStep,
  HIT_TICKS,
  NAMES_PX,
  hitsAt,
  moveHits,
  nextOpening,
  openingWords,
  type DrumRow,
  type GridKey,
} from '../../lib/drumGrid';
import { useRowName } from '../../hooks/useRowName';
import type { OpenMidi } from '../../hooks/useMidiEditor';
import { useT } from '../../hooks/useT';
import { arrangeBars, followScroll } from '../../lib/arrange';
import type { EditedNote, MidiEdit, TrackKit } from '../../lib/engine/midiEdit';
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
  neighbour,
  NEW_VELOCITY,
  NOTE_MIN_PX,
  noteAt,
  notesInBox,
  PIANO,
  ROLL_H,
  rollKey,
  scaleStep,
  shownNotes,
  STRENGTH_H,
  strengthHeight,
  stretchOf,
  yOfKey,
  type Box,
  type Range,
} from '../../lib/pianoRoll';
import type { MessageKey } from '../../lib/i18n/i18n';
import type { KitChange } from '../../lib/visualizer/visualizer';
import { KitPanel } from '../Visualizer/KitPanel';
import { DrumLines, Hits, RowNames } from './DrumGrid';
import { Quantize } from './Quantize';
import styles from './PianoRoll.module.css';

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
  /** Its track's a drum track: the `kit:` of its line (empty = none). */
  drums?: string | null;
  /** The line's `kit:` from now on; false = it could not be written. */
  onKit?(kit: string): boolean;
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
  open: { editor, state, quantize, setQuantize, trackKit },
  song,
  clip,
  drums = null,
  onKit,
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

  /** The song's bars as far as the clip goes. */
  const bars = useMemo(
    () =>
      arrangeBars(song, clip.tick + clip.len).filter(
        (b) => b.tick + b.ticks > clip.tick && b.tick < clip.tick + clip.len,
      ),
    [song, clip.tick, clip.len],
  );

  // --- The drum grid's rows ---------------------------------------------------

  const [asGrid, setAsGrid] = useState(true);
  const inGrid = drums !== null && asGrid;
  const [kit, setKit] = useState<TrackKit | null>(null);
  const [kitError, setKitError] = useState('');
  useEffect(() => {
    if (drums === null) return;
    let gone = false;
    trackKit(drums).then(
      (read) => {
        if (gone) return;
        setKit(read);
        setKitError('');
      },
      (e: unknown) => {
        if (!gone) setKitError(String(e));
      },
    );
    return () => {
      gone = true;
    };
  }, [trackKit, drums]);
  const rows = useMemo(
    () => (inGrid && kit ? drumRows(kit, notes) : null),
    [inGrid, kit, notes],
  );
  const geo = useMemo(() => (rows ? drumGeometry(rows) : PIANO), [rows]);
  const side = inGrid ? NAMES_PX : PIANO.side;
  const rowName = useRowName();
  /** Where the keys are in the grid: a row and a place in the file. */
  const [cursor, setCursor] = useState<{ row: string; at: number } | null>(
    null,
  );
  const row: DrumRow | undefined =
    rows?.find((r) => r.id === cursor?.row) ??
    rows?.find((r) => r.id === DEFAULT_CURSOR_ROW) ??
    rows?.[0];
  const rowOf = (key: number) => rows?.find((r) => r.keys.includes(key));
  /** What a hit put in begins with. */
  const [strength, setStrength] = useState(NEW_VELOCITY);
  const openings = useMemo(() => new Map(view?.open), [view?.open]);
  /** The note that is being assigned to a pad. */
  const [assigning, setAssigning] = useState<{ note: number } | null>(null);

  // --- The picture's size ---------------------------------------------------

  const scroller = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(SOME_WIDTH);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const read = () => {
      if (el.clientWidth > side) setRoom(el.clientWidth - side);
    };
    read();
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [side]);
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
      const x = e.clientX - el.getBoundingClientRect().left - side;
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
  }, [side]);
  // Opened: its notes in the middle, and the keyboard on them.
  const ready = view !== null && (!inGrid || rows !== null);
  const edit = view?.edit;
  const focused = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || edit === undefined || !ready) return;
    const tops = shownNotes(editor.get()?.view?.notes ?? [], range).map((n) =>
      geo.y(n[3]),
    );
    const middle =
      tops.length > 0
        ? (Math.min(...tops) + Math.max(...tops)) / 2
        : inGrid
          ? geo.height
          : geo.y(60);
    el.scrollTop =
      middle - (el.clientHeight - RULER_H - STRENGTH_H - geo.h) / 2;
    if (focused.current === edit) return;
    focused.current = edit;
    surface.current?.focus({ preventScroll: true });
    // Only when it opens, or shows the other way: not each time the clip is
    // trimmed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, editor, ready, inGrid]);

  const clipStart = clip.tick - clip.in;
  const x = (tick - clip.tick) * scale;
  const inside = tick >= clip.tick && tick < clip.tick + clip.len;
  const lastLeft = useRef(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing || !follow || !inside) return;
    const next = followScroll(
      el.scrollLeft,
      Math.max(0, el.clientWidth - side),
      x,
    );
    if (next === null || next === el.scrollLeft) return;
    el.scrollLeft = next;
    ours.current = el.scrollLeft;
  }, [playing, follow, inside, x, side]);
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
        return t(inGrid ? 'drumGrid.said.added' : 'pianoRoll.said.added', n);
      case 'remove':
        return t(
          inGrid ? 'drumGrid.said.removed' : 'pianoRoll.said.removed',
          n,
        );
      case 'move':
      case 'keys':
        return t(inGrid ? 'drumGrid.said.moved' : 'pianoRoll.said.moved', n);
      case 'opening':
        return t('drumGrid.said.opening', n);
      case 'stretch':
        return t('pianoRoll.said.stretched', n);
      case 'velocity':
        return t(
          inGrid ? 'drumGrid.said.strength' : 'pianoRoll.said.strength',
          n,
        );
      case 'duplicate':
        return t(inGrid ? 'drumGrid.said.copied' : 'pianoRoll.said.copied', n);
      case 'quantize':
        return t(
          inGrid ? 'drumGrid.said.quantized' : 'pianoRoll.said.quantized',
          n,
        );
      case 'undo':
        return t('pianoRoll.said.undone');
      case 'redo':
        return t('pianoRoll.said.redone');
    }
  };
  const [failure, setFailure] = useState('');
  const copying = useRef(false);
  /** Edits on their way: what the grid's keys go by is not there yet. */
  const underWay = useRef(0);
  /** `choose` false: the hits it makes are not chosen. */
  const change = async (what: MidiEdit, choose = true) => {
    if (recording) {
      say(t('arrange.edit.recording'));
      return;
    }
    // The first copies are not chosen yet: these would land on them.
    if (what.op === 'duplicate' && copying.current) return;
    if (what.op === 'duplicate') copying.current = true;
    const before = editor.get()?.view?.rev;
    underWay.current += 1;
    try {
      const next = await editor.change(what);
      setFailure('');
      if (choose && next.made.length > 0) setSelected(new Set(next.made));
      if (next.rev === before) {
        say(t('pianoRoll.said.nothing'));
        return;
      }
      const count =
        what.op === 'add'
          ? what.notes.length
          : 'values' in what
            ? what.values.length
            : what.op === 'quantize' && what.ids.length === 0
              ? notes.length
              : 'ids' in what
                ? what.ids.length
                : 0;
      const changed =
        what.op === 'move'
          ? what.ids
          : inGrid && 'values' in what
            ? what.values.map(([id]) => id)
            : inGrid && what.op === 'add'
              ? next.made
              : [];
      const one =
        changed.length === 1
          ? next.notes.find(([id]) => id === changed[0])
          : undefined;
      const copy = next.notes.find(([id]) => id === next.made[0]);
      const seen =
        (what.op === 'velocity' || what.op === 'add' ? undefined : one) ??
        (what.op === 'duplicate' ? copy : undefined);
      if (seen) {
        reveal(seen);
        toCursor(seen);
      }
      if (one && what.op === 'add') toCursor(one);
      say(one ? noteWords(one, new Map(next.open)) : words(what, count));
    } catch (e) {
      const message = t('pianoRoll.changeFailed', { error: String(e) });
      setFailure(message);
      say(message);
    } finally {
      underWay.current -= 1;
      if (what.op === 'duplicate') copying.current = false;
    }
  };
  /** A place in the grid, finer than a beat. */
  const placeWords = (at: number) => {
    const tick = clipStart + at;
    const { bar, beat } = placeOfTick(song, tick);
    const here = bars.find((b) => b.bar === bar);
    const past = here
      ? (((tick - here.tick) % here.beatTicks) + here.beatTicks) %
        here.beatTicks
      : 0;
    const part = here ? Math.floor((past / here.beatTicks) * 100) / 100 : 0;
    return { bar: String(bar), beat: String(beat + part) };
  };
  const noteWords = (
    [id, at, , key, velocity]: EditedNote,
    open: ReadonlyMap<number, number> = openings,
  ) => {
    const hit = rowOf(key);
    if (hit) {
      const opening = open.get(id);
      const said = {
        row: rowName(hit),
        ...placeWords(at),
        strength: String(velocity),
      };
      return opening === undefined
        ? t('drumGrid.hit', said)
        : t('drumGrid.hatHit', { ...said, opening: t(openingWords(opening)) });
    }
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
    const left = (at - from) * scale;
    revealBox(left, left + geo.width(len * scale), geo.y(key));
  };
  const revealBox = (left: number, right: number, y: number) => {
    const el = scroller.current;
    if (!el) return;
    const seen = el.clientWidth - side;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + seen)
      el.scrollLeft = Math.min(left, right - seen);
    const high = el.clientHeight - RULER_H - STRENGTH_H;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + geo.h > el.scrollTop + high) el.scrollTop = y + geo.h - high;
  };

  // A take, or a file that has not come: the window does not open again by itself.
  if (quantizing && (!ready || recording)) setQuantizing(false);
  if (assigning && (!inGrid || !view || recording)) setAssigning(null);
  const backToNotes = () => {
    setQuantizing(false);
    surface.current?.focus({ preventScroll: true });
  };

  // --- The grid's place ---------------------------------------------------------

  /** The grid lines around the place of the keys, in the file's ticks. */
  const cell = (at = cursor?.at ?? from) => {
    const here = Math.max(from, Math.min(end - 1, at));
    const step = (tick: number, dir: 1 | -1) =>
      gridStep(bars, tick + clipStart, grid, dir) - clipStart;
    // A clip may begin between two lines.
    let tick = Math.max(
      from,
      gridStart(bars, here + clipStart, grid) - clipStart,
    );
    let next = step(tick, 1);
    // A hit just before a line is that line's.
    if (next < end && here >= (tick + next) / 2)
      [tick, next] = [next, step(next, 1)];
    return {
      tick,
      before: tick <= from ? -Infinity : Math.max(from, step(tick, -1)),
      after: next >= end ? Infinity : next,
      next: Math.min(end, next),
    };
  };
  const toCursor = ([, at, , key]: EditedNote) => {
    const hit = rowOf(key);
    if (hit) setCursor({ row: hit.id, at });
  };
  const sayCell = (r: DrumRow, at: number) => {
    const hits = hitsAt(notes, r, cell(at));
    say(
      hits.length > 0
        ? hits.map((n) => noteWords(n)).join(' ')
        : t('drumGrid.empty', { row: rowName(r), ...placeWords(at) }),
    );
  };
  const onGridKey = (what: GridKey) => {
    if (!rows || !row) return;
    const here = cell();
    if (what.do === 'cursor') {
      const i = rows.indexOf(row) - what.rows;
      const next = rows[Math.max(0, Math.min(rows.length - 1, i))];
      const at =
        what.ticks === 0
          ? here.tick
          : what.ticks > 0
            ? here.next < end
              ? here.next
              : here.tick
            : Math.max(from, here.before);
      setCursor({ row: next.id, at });
      const left = (at - from) * scale;
      revealBox(left, left + grid * scale, geo.y(next.key));
      sayCell(next, at);
      return;
    }
    if (what.do === 'deselect') {
      setSelected(new Set());
      sayCell(row, here.tick);
      return;
    }
    if (what.do === 'nothing' || underWay.current > 0) return;
    if (recording) {
      say(t('arrange.edit.recording'));
      return;
    }
    const hits = hitsAt(notes, row, here);
    if (what.do === 'toggle') {
      setSelected(new Set());
      void change(
        hits.length > 0
          ? { op: 'remove', ids: hits.map(([id]) => id) }
          : {
              op: 'add',
              notes: [
                {
                  at: here.tick,
                  len: Math.min(HIT_TICKS, end - here.tick),
                  key: row.key,
                  velocity: strength,
                },
              ],
            },
        false,
      );
      return;
    }
    const those = chosen.length > 0 ? chosen : hits;
    if (what.do === 'strength') {
      setStrength(what.velocity);
      if (those.length === 0)
        say(t('drumGrid.next', { strength: String(what.velocity) }));
      else
        void change({
          op: 'velocity',
          values: those.map(([id]) => [id, what.velocity]),
        });
      return;
    }
    if (what.do !== 'opening' || !kit) return;
    const hats = those.filter(([id]) => openings.has(id));
    if (hats.length === 0) {
      say(t('drumGrid.noHiHat'));
      return;
    }
    const values = hats.flatMap(([id, , , key]): [number, number][] => {
      const next = nextOpening(kit, key, openings.get(id)!, what.dir);
      return next === null ? [] : [[id, next]];
    });
    if (values.length === 0) say(t('pianoRoll.said.nothing'));
    else void change({ op: 'opening', values });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    const onNotes = e.target === surface.current;
    // The grid's list keeps its keys, Esc too.
    if ((e.target as Element).tagName === 'SELECT') return;
    // The window for the pads keeps its keys, but for Esc.
    if ((e.target as Element).closest('[data-testid="kit-panel"]')) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeAssign();
      return;
    }
    const own = inGrid && ready && onNotes ? gridKey(e, ids.length > 0) : null;
    // Esc ends a drag first, as in the roll.
    if (own && (!dragRef.current || own.do !== 'deselect')) {
      e.preventDefault();
      // Not the view's either.
      e.stopPropagation();
      const once = own.do === 'toggle' || own.do === 'strength';
      if (!dragRef.current && !(once && e.repeat)) onGridKey(own);
      return;
    }
    const what = rollKey(e, ids, grid);
    if (!what) return;
    if (what.do === 'close') {
      e.preventDefault();
      e.stopPropagation();
      if (dragRef.current) onCancel();
      else if (quantizing) backToNotes();
      else if (assigning) closeAssign();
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
      toCursor(next);
      say(noteWords(next));
      return;
    }
    e.preventDefault();
    if (what.do !== 'edit') {
      setSelected(new Set(notes.map(([id]) => id)));
      say(t('pianoRoll.selected', { count: String(notes.length) }));
      return;
    }
    if (what.edit.op === 'move' && inGrid) {
      if (underWay.current > 0) return;
      const by = geo.shift(chosen, what.edit.ticks, what.edit.keys, range);
      void change(moveHits(geo, notes, ids, by.ticks, by.keys));
      return;
    }
    void change(
      what.edit.op === 'duplicate'
        ? {
            ...what.edit,
            ticks: copyDistance(
              // How long a hit is says nothing here.
              inGrid
                ? chosen.map(([id, at, , k, v]) => [id, at, 1, k, v])
                : chosen,
              grid,
            ),
          }
        : what.edit,
    );
  };

  // --- The pointer --------------------------------------------------------------

  const pointIn = (e: PointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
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
    new Set([...d.before, ...notesInBox(notes, d.box, scale, from, geo)]);

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !ready) return;
    if (recording) {
      say(t('arrange.edit.recording'));
      return;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const p = pointIn(e);
    const start = { x0: p.x, y0: p.y, moved: false };
    const near = noteAt(notes, p.x, p.y, scale, from, geo);
    // Drawn small, a hit's mark goes over the next line: a hit can go there.
    const hit =
      near &&
      inGrid &&
      tool === 'draw' &&
      cell(near.note[1]).tick !== cell(lineAt(p.x)).tick
        ? null
        : near;
    const under = rowOf(geo.keyAt(p.y));
    if (under)
      setCursor({
        row: under.id,
        at: hit ? hit.note[1] : Math.min(end - 1, lineAt(p.x)),
      });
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
      const len = Math.min(end, at + (inGrid ? HIT_TICKS : grid)) - at;
      show({ ...start, kind: 'draw', at, len, key: geo.keyAt(p.y) });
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
      const keys = -Math.round(dy / geo.h);
      show({ ...d, moved, ...geo.shift(those, ticks, keys, range) });
    } else if (d.kind === 'stretch') {
      const ticks = e.altKey ? Math.round(dx / scale) : steps(dx);
      show({ ...d, moved, ticks });
    } else if (d.kind === 'draw' && inGrid) {
      // A hit has no length to draw: it goes along.
      const at = Math.min(lineAt(Math.min(p.x, width - 1)), end - 1);
      const len = Math.min(end, at + HIT_TICKS) - at;
      show({ ...d, moved, at, len, key: geo.keyAt(p.y) });
    } else if (d.kind === 'draw') {
      const to = Math.max(d.at, lineAt(p.x)) + grid;
      show({ ...d, moved, len: Math.min(end, to) - d.at });
    } else if (d.kind === 'erase') {
      const over = notesInBox(
        notes,
        { x0: d.x, y0: d.y, x1: p.x, y1: p.y },
        scale,
        from,
        geo,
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
          geo,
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
      const velocity = inGrid ? strength : NEW_VELOCITY;
      letGo({ op: 'add', notes: [{ at, len, key, velocity }] });
    } else if (d.kind === 'erase' && d.ids.size > 0)
      letGo({ op: 'remove', ids: [...d.ids] });
    else if (d.kind === 'move' && (d.ticks !== 0 || d.keys !== 0))
      letGo(
        inGrid
          ? moveHits(geo, notes, d.ids, d.ticks, d.keys)
          : { op: 'move', ids: d.ids, ticks: d.ticks, keys: d.keys },
      );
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

  /** The strengths' lane shows the grid's row only. */
  const inRow = (those: readonly EditedNote[]) =>
    inGrid ? those.filter((n) => row?.keys.includes(n[3])) : those;
  const [chosenNotes, allNotes] = [chosen, notes];
  /** The bars a stroke draws: the chosen notes' when it began on one of them. */
  const drawable = (px: number) => {
    const [chosen, notes] = [inRow(chosenNotes), inRow(allNotes)];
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
    const was = !down && d?.kind === 'strength' ? d : null;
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
          ? [n[0], n[1] + drag.ticks, n[2], geo.moved(n[3], drag.keys), n[4]]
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
      return [
        ...notes,
        [-1, drag.at, drag.len, drag.key, inGrid ? strength : NEW_VELOCITY],
      ];
    return notes;
  }, [notes, drag, range, geo, inGrid, strength]);
  const strengthsDrawn = inGrid ? inRow(drawn) : drawn;

  const first = placeOfTick(song, clip.tick).bar;
  const last = placeOfTick(song, clip.tick + Math.max(0, clip.len - 1)).bar;
  const barPx = (bars[0]?.ticks ?? 3840) * scale;
  const every = [1, 2, 4, 8, 16, 32].find((n) => n * barPx >= 28) ?? 64;
  const dragLabel = () => {
    if (drag?.kind !== 'move' || !drag.moved) return null;
    const { ticks, keys } = drag;
    const step = Math.abs(ticks) / grid;
    const lead = drawn.find(([id]) => id === drag.ids[0]);
    const parts = [
      t('pianoRoll.selected', { count: String(drag.ids.length) }),
      keys !== 0 &&
        (inGrid
          ? lead && rowName(rowOf(lead[3])!)
          : t(keys > 0 ? 'pianoRoll.drag.up' : 'pianoRoll.drag.down', {
              count: String(Math.abs(keys)),
            })),
      ticks !== 0 &&
        t(ticks > 0 ? 'pianoRoll.drag.later' : 'pianoRoll.drag.earlier', {
          count: String(Math.round(step * 10) / 10),
        }),
    ];
    if (!lead) return null;
    return (
      <span
        className={styles.dragLabel}
        style={{
          left: Math.max(0, (lead[1] - from) * scale),
          top: Math.max(0, geo.y(lead[3]) - 24),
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
        : view && kitError
          ? t('pianoRoll.failed', { error: kitError })
          : t('pianoRoll.opening');
  const trouble = state?.saveError
    ? t('pianoRoll.saveFailed', { error: state.saveError })
    : failure ||
      (inGrid && ready && kitError
        ? t('pianoRoll.failed', { error: kitError })
        : '');
  // Said once each.
  const news = state?.replaced
    ? t('pianoRoll.replaced')
    : view?.recovered
      ? t('pianoRoll.recovered')
      : '';
  // The window for the pads: the track's line in place of a device's kit.
  const onKitRef = useRef(onKit);
  useEffect(() => {
    onKitRef.current = onKit;
  });
  const kitCommands = useMemo(
    () => ({
      kit: () => trackKit(drums ?? ''),
      setKit: async (_: string, changes: readonly KitChange[]) => {
        const next = await trackKit(drums ?? '', changes);
        if (onKitRef.current?.(next.text) !== true)
          throw new Error(t('drumGrid.assignLost'));
        return next;
      },
    }),
    [trackKit, drums, t],
  );
  const closeAssign = () => {
    setAssigning(null);
    surface.current?.focus({ preventScroll: true });
  };
  const place = cell();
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
      style={{ '--roll-side': `${side}px` } as CSSProperties}
      aria-label={t(inGrid ? 'drumGrid.title' : 'pianoRoll.title')}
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
        {drums !== null ? (
          <span
            className={styles.group}
            role="group"
            aria-label={t('drumGrid.shownAs')}
          >
            {[false, true].map((grid) => (
              <button
                key={String(grid)}
                type="button"
                aria-pressed={asGrid === grid}
                onClick={() => {
                  onCancel();
                  setAsGrid(grid);
                }}
              >
                {t(grid ? 'drumGrid.title' : 'pianoRoll.title')}
              </button>
            ))}
          </span>
        ) : null}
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
          disabled={!ready || !view?.undo || recording}
          onClick={() => void change({ op: 'undo' })}
        >
          ↶
        </button>
        <button
          type="button"
          aria-label={t('pianoRoll.redo')}
          aria-keyshortcuts="Control+Shift+Z"
          disabled={!ready || !view?.redo || recording}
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
        <div className={styles.canvas} style={{ width: side + width }}>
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
          <div
            className={styles.field}
            style={{ height: inGrid && !rows ? 0 : geo.height }}
          >
            {rows && row ? (
              <RowNames
                rows={rows}
                current={row.id}
                locked={recording}
                onRow={(r) => {
                  setCursor({ row: r.id, at: place.tick });
                  surface.current?.focus({ preventScroll: true });
                }}
                onAssign={(r) => setAssigning({ note: r.key })}
              />
            ) : inGrid ? (
              <div className={styles.rowNames} />
            ) : (
              <Keyboard />
            )}
            <div
              ref={surface}
              className={styles.surface}
              data-tool={tool}
              style={{ width }}
              role="application"
              aria-label={t(inGrid ? 'drumGrid.hits' : 'pianoRoll.notes', {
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
              {rows && row ? (
                <>
                  <DrumLines
                    rows={rows.length}
                    bars={bars}
                    clip={clip.tick}
                    scale={scale}
                    width={width}
                  />
                  <span
                    className={styles.cursor}
                    style={{
                      left: (place.tick - from) * scale,
                      top: geo.y(row.key),
                      width: Math.max(8, (place.next - place.tick) * scale),
                      height: geo.h,
                    }}
                    data-testid="drum-grid-cursor"
                  />
                  <Hits
                    notes={drawn}
                    rows={rows}
                    openings={openings}
                    selected={selected}
                    scale={scale}
                    from={from}
                  />
                </>
              ) : inGrid ? null : (
                <>
                  <Lines
                    bars={bars}
                    clip={clip.tick}
                    scale={scale}
                    width={width}
                  />
                  <Notes
                    notes={drawn}
                    selected={selected}
                    scale={scale}
                    from={from}
                  />
                </>
              )}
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
              {row
                ? t('drumGrid.strength', { row: rowName(row) })
                : t('pianoRoll.strength')}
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
                notes={strengthsDrawn}
                selected={selected}
                scale={scale}
                from={from}
              />
            </div>
          </div>
          {inside ? (
            <span
              className={styles.playhead}
              style={{ left: side + x }}
              aria-hidden="true"
              data-testid="piano-roll-playhead"
            />
          ) : null}
        </div>
        {note ? <p className={styles.note}>{note}</p> : null}
      </div>
      {assigning ? (
        <KitPanel
          key={assigning.note}
          commands={kitCommands}
          device=""
          hit={assigning}
          heading="h2"
          onHold={NOTHING}
          onChange={(note) =>
            say(t('drumGrid.said.assigned', { note: String(note) }))
          }
          onClose={closeAssign}
        />
      ) : null}
      <p id={help} className={styles.help}>
        {t(inGrid ? 'drumGrid.keys' : 'pianoRoll.keys')}
      </p>
    </section>
  );
}

const NOTHING = () => {};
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
