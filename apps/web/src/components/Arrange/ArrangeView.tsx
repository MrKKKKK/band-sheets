/**
 * The workspace's アレンジ view (D6-3a, #242; docs/arrange-design.md, canvas
 * 「ICE デスクトップUI案」 › Arrange): the open song on one timeline.
 *
 * - Top: the sections (a click seeks to one; ⚠ when a clip tied to it is
 *   「要確認」) and the bar ruler (a click seeks to that beat).
 * - Rows: the audio tracks with their clips (waveforms from the engine's
 *   peaks), then the score's parts (「譜面から」, their notes as thin
 *   lines, read only), then 「その他」 for clips that do not play. Each row
 *   has M and S (this device's; S only here).
 * - Right: the inspector of the chosen row or clip (folds below 800 px).
 * - The playhead; while playing the view follows it until scrolled by hand.
 *   Ctrl + wheel and − / ＋ change the zoom.
 *
 * Drawn from the editor's text at once (`useArrangeSong`). Clip edits
 * (D6-3b, docs/arrange-design.md §3) are one line edit each through
 * `songText.edit`: drag a clip (or ← → on it, Shift = a bar) to move it,
 * drag its ends to trim it, M mutes it, Delete takes its line out (the band's
 * 「元に戻す」 puts it back), the inspector sets the gain and settles
 * 「要確認」. Recording on a track comes with D6-3c.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useT } from '../../hooks/useT';
import { useArrangeSong } from '../../hooks/useArrangeSong';
import { useBlobPeaks, type PeaksEntry } from '../../hooks/useBlobPeaks';
import {
  DEFAULT_ARRANGE_ZOOM,
  arrangeModel,
  beatStart,
  followScroll,
  gainValue,
  movedShape,
  noteMarks,
  partKey,
  shapeLine,
  shapeOf,
  stepTick,
  tickOfX,
  trimmedShape,
  trackKey,
  waveformPath,
  xOfTick,
  zoomStep,
  type ArrangeClip,
  type ArrangeModel,
  type ClipShape,
  type RowKey,
} from '../../lib/arrange';
import type { EngineCommands } from '../../lib/engine/engine';
import { TICKS_PER_QUARTER, type EnginePart } from '../../lib/engine/songParts';
import type { SongTextSource } from '../../lib/engine/songText';
import { partLabel, type PartMutes } from '../../lib/engine/session';
import {
  followSection,
  keepPlace,
  placeOfTick,
  type ClipPlace,
  type ClipProblem,
} from '../../lib/engine/timeline';
import {
  formatBarBeat,
  insertLine,
  removeLine,
  replaceLines,
  setClipField,
  type TimelineClip,
} from '../../lib/timeline';
import type { MessageKey } from '../../lib/i18n/i18n';
import styles from './ArrangeView.module.css';

/** The track heads' column. */
export const HEAD_PX = 188;
/** Room after the last bar. */
const TAIL_PX = 120;
const WAVE_H = 30;

export type ArrangeViewProps = {
  /** The open song's text; clip edits go back through `edit`. */
  songText: SongTextSource | null;
  /** The engine, for the clips' waveforms; none = the desktop has none. */
  engine: Pick<EngineCommands, 'peaks'> | null;
  /** The engine runs (peaks are only asked then). */
  running: boolean;
  /** The playhead, in the song's ticks. */
  tick: number;
  playing: boolean;
  /** No seeking: a take is being recorded, or there is no engine. */
  locked: boolean;
  onSeek(tick: number): void;
  /** The parts' M (shared with the session mode). */
  mutes: PartMutes;
  onMutes(next: PartMutes): void;
  /** The audio tracks' M. */
  trackMutes: PartMutes;
  onTrackMutes(next: PartMutes): void;
  solo: readonly RowKey[];
  onSolo(next: readonly RowKey[]): void;
  /** A setlist is open: it has no arrange view. */
  isSet?: boolean;
};

type Selection =
  | { kind: 'track'; id: string }
  | { kind: 'part'; id: string }
  | { kind: 'clip'; id: string }
  /** A clip of 「その他」, by its place there (ids may repeat). */
  | { kind: 'other'; index: number }
  | null;

const PROBLEM_KEYS: Record<ClipProblem, MessageKey> = {
  duplicate: 'arrange.problem.duplicate',
  blobName: 'arrange.problem.blobName',
  noPlace: 'arrange.problem.noPlace',
  noRange: 'arrange.problem.noRange',
  notAudio: 'arrange.problem.notAudio',
};

function seconds(clip: ArrangeClip): string {
  return ((clip.place.clip.len ?? 0) / clip.rate).toFixed(1);
}

/** A clip being dragged: what it would become, drawn before it is written. */
type Drag = {
  id: string;
  mode: 'move' | 'start' | 'end';
  x0: number;
  y0: number;
  moved: boolean;
  shape: ClipShape;
  /** How far the row it would go to is below its own (px). */
  dy: number;
};

/** A deleted clip line, until the next edit or another change of the text. */
type Undo = {
  id: string;
  /** It was in 「その他」 (focus goes back there). */
  other: boolean;
  line: string;
  index: number;
  /** The text before and after (any other text = changed elsewhere). */
  before: string;
  after: string;
};

/** A pointer moves this far before a press becomes a drag. */
const DRAG_PX = 4;

export function ArrangeView(props: ArrangeViewProps) {
  const t = useT();
  const read = useArrangeSong(props.isSet ? null : props.songText);
  if (props.isSet || !read) {
    return (
      <section
        className={styles.arrange}
        aria-label={t('workspace.view.arrange')}
        data-testid="arrange"
      >
        <p className={styles.empty}>
          {t(props.isSet ? 'arrange.setlist' : 'arrange.loading')}
        </p>
      </section>
    );
  }
  return <Arrange {...props} read={read} />;
}

function Arrange({
  read,
  songText,
  engine,
  running,
  tick,
  playing,
  locked,
  onSeek,
  mutes,
  onMutes,
  trackMutes,
  onTrackMutes,
  solo,
  onSolo,
}: ArrangeViewProps & {
  read: NonNullable<ReturnType<typeof useArrangeSong>>;
}) {
  const t = useT();
  const [zoom, setZoom] = useState(DEFAULT_ARRANGE_ZOOM);
  const [selected, setSelected] = useState<Selection>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  // The view's one live region (edits said in words).
  const [said, setSaid] = useState('');
  const say = (message: string) =>
    setSaid((prev) => (prev === message ? `${message}\u00a0` : message));
  const [undo, setUndo] = useState<Undo | null>(null);
  if (undo && read.text !== undo.before && read.text !== undo.after) {
    setUndo(null);
  }
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  // Where focus goes after an edit, so it never falls to the page: the clip
  // (a move may put it in another row; a clip of 「その他」 by its id
  // there), or 「元に戻す」 when the clip went.
  const focusAfter = useRef<{ clip: string; other?: boolean } | 'undo' | null>(
    null,
  );
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    const want = focusAfter.current;
    if (want === null) return;
    focusAfter.current = null;
    const find = (selector: string) =>
      root.current?.querySelector<HTMLElement>(selector);
    if (want === 'undo') {
      find('[data-testid="arrange-undo"] button')?.focus();
      return;
    }
    const playing = `[data-testid="clip-${want.clip}"]`;
    const other = `[data-other-id="${want.clip}"]`;
    (want.other
      ? (find(other) ?? find(playing))
      : (find(playing) ?? find(other))
    )?.focus();
  });
  // Only the clips that play have their waveform asked for.
  const blobs = useMemo(
    () =>
      arrangeModel(read.song, read.engine).tracks.flatMap((tr) =>
        tr.clips.map((c) => c.place.clip.blob),
      ),
    [read],
  );
  const peaks = useBlobPeaks(engine, running, blobs);
  const model: ArrangeModel = arrangeModel(read.song, read.engine, (blob) => {
    const p = peaks.get(blob);
    return p?.state === 'ready' ? p.rate : undefined;
  });
  const width = Math.ceil(xOfTick(model.endTick, zoom)) + TAIL_PX;
  const playheadX = xOfTick(tick, zoom);

  // Following the playhead: on again at each ▶, off when scrolled by hand.
  const [follow, setFollow] = useState(true);
  const [wasPlaying, setWasPlaying] = useState(playing);
  if (wasPlaying !== playing) {
    setWasPlaying(playing);
    if (playing) setFollow(true);
  }
  const scroller = useRef<HTMLDivElement>(null);
  const ours = useRef<number | null>(null);
  const lastLeft = useRef(0);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !playing || !follow) return;
    const next = followScroll(
      el.scrollLeft,
      Math.max(0, el.clientWidth - HEAD_PX),
      playheadX,
    );
    if (next === null || next === el.scrollLeft) return;
    const before = el.scrollLeft;
    el.scrollLeft = next;
    // What the browser made of it (kept within what can scroll).
    if (el.scrollLeft !== before) ours.current = el.scrollLeft;
  }, [playing, follow, playheadX]);
  const onScroll = () => {
    const el = scroller.current;
    if (!el || el.scrollLeft === lastLeft.current) return;
    lastLeft.current = el.scrollLeft;
    if (ours.current !== null && Math.abs(el.scrollLeft - ours.current) < 2) {
      ours.current = null;
      return;
    }
    ours.current = null;
    if (playing) setFollow(false);
  };
  // Ctrl + wheel zooms (a native listener: React's wheel events are passive).
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      setZoom((z) => zoomStep(z, e.deltaY < 0 ? 1 : -1));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const seekX = (x: number) => {
    if (!locked) onSeek(beatStart(read.engine, tickOfX(x, zoom)));
  };
  const toggleSolo = (key: RowKey) =>
    onSolo(solo.includes(key) ? solo.filter((k) => k !== key) : [...solo, key]);

  // --- Edits: each one line edit of the song's text ------------------------

  /** Applies `change` to the editor's text; the new text, or null when nothing took it. */
  const edit = (change: (text: string) => string | null): string | null => {
    if (!songText) return null;
    let next: string | null = null;
    const taken = songText.edit((text) => {
      next = change(text);
      return next ?? text;
    });
    return taken ? next : null;
  };
  /** The clip's line replaced by `line`, then `message` said. */
  const writeClip = (clip: TimelineClip, line: string, message: string) => {
    if (edit((text) => replaceLines(text, [[clip.line, line]])) === null) {
      say(t('arrange.edit.failed'));
      return;
    }
    setUndo(null);
    say(message);
  };
  const placeWords = (tick: number) => {
    const p = placeOfTick(read.engine, tick);
    return { bar: String(p.bar), beat: String(p.beat) };
  };
  const trackName = (id: string) => {
    const track = model.tracks.find((x) => x.id === id);
    return track ? track.name || track.id : id;
  };
  const writeShape = (c: ArrangeClip, shape: ClipShape, trimmed: boolean) => {
    const line = shapeLine(c, read.engine, shape);
    if (!line) return;
    const clip = c.place.clip.id;
    focusAfter.current = { clip };
    writeClip(
      c.place.clip,
      line,
      trimmed
        ? t('arrange.edit.trimmed', {
            clip,
            ...placeWords(shape.tick),
            seconds: (shape.len / c.rate).toFixed(1),
          })
        : shape.track !== c.place.clip.track
          ? t('arrange.edit.movedTrack', {
              clip,
              track: trackName(shape.track),
              ...placeWords(shape.tick),
            })
          : t('arrange.edit.moved', { clip, ...placeWords(shape.tick) }),
    );
  };
  const toggleMute = (clip: TimelineClip) =>
    writeClip(
      clip,
      setClipField(clip, 'mute', clip.mute ? undefined : '1'),
      t(clip.mute ? 'arrange.edit.unmuted' : 'arrange.edit.muted', {
        clip: clip.id,
      }),
    );
  const setGain = (clip: TimelineClip, db: number) => {
    const value = gainValue(db);
    if (value === (clip.gain === undefined ? undefined : gainValue(clip.gain)))
      return;
    writeClip(
      clip,
      setClipField(clip, 'gain', value),
      t('arrange.edit.gain', { clip: clip.id, db: value ?? '0' }),
    );
  };
  const deleteClip = (clip: TimelineClip, other = false) => {
    const removed: { index?: number } = {};
    const before = read.text;
    const after = edit((text) => {
      const r = removeLine(text, clip.line);
      removed.index = r?.index;
      return r?.text ?? null;
    });
    if (after === null || removed.index === undefined) {
      say(t('arrange.edit.failed'));
      return;
    }
    const name = clip.id || t('arrange.others.noId');
    setUndo({
      id: clip.id,
      other,
      line: clip.line,
      index: removed.index,
      before,
      after,
    });
    setSelected(null);
    focusAfter.current = 'undo';
    say(t('arrange.edit.deleted', { clip: name }));
  };
  const restore = () => {
    if (!undo) return;
    // Only onto the text the delete left: anything else changed meanwhile.
    const done = edit((text) =>
      text === undo.after ? insertLine(text, undo.index, undo.line) : null,
    );
    setUndo(null);
    if (done === null) {
      say(t('arrange.edit.failed'));
      return;
    }
    focusAfter.current = { clip: undo.id, other: undo.other };
    say(
      t('arrange.edit.restored', {
        clip: undo.id || t('arrange.others.noId'),
      }),
    );
  };
  const settle = (place: ClipPlace, how: 'follow' | 'keep') => {
    const line =
      how === 'follow' ? followSection(place) : keepPlace(place, read.engine);
    if (!line) return;
    // The buttons go with the mark: focus goes to the clip.
    focusAfter.current = { clip: place.clip.id };
    writeClip(
      place.clip,
      line,
      t(how === 'follow' ? 'arrange.edit.followed' : 'arrange.edit.kept', {
        clip: place.clip.id,
      }),
    );
  };

  const onClipKey = (e: KeyboardEvent<HTMLButtonElement>, c: ArrangeClip) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const tick = stepTick(
        read.engine,
        c.tick,
        e.key === 'ArrowLeft' ? -1 : 1,
        e.shiftKey,
      );
      writeShape(c, { ...shapeOf(c), tick }, false);
    } else if ((e.key === 'm' || e.key === 'M') && !e.shiftKey) {
      e.preventDefault();
      toggleMute(c.place.clip);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteClip(c.place.clip);
    }
  };

  // Dragging: the body moves the clip (to another track's row too), the
  // ends trim it. Nothing is written until the pointer is let go.
  const onClipPointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    c: ArrangeClip,
  ) => {
    if (e.button !== 0) return;
    const edge = (e.target as Element)
      .closest('[data-edge]')
      ?.getAttribute('data-edge');
    dragRef.current = {
      id: c.place.clip.id,
      mode: edge === 'start' ? 'start' : edge === 'end' ? 'end' : 'move',
      x0: e.clientX,
      y0: e.clientY,
      moved: false,
      shape: shapeOf(c),
      dy: 0,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onClipPointerMove = (
    e: PointerEvent<HTMLButtonElement>,
    c: ArrangeClip,
  ) => {
    const d = dragRef.current;
    if (!d || d.id !== c.place.clip.id) return;
    const dx = e.clientX - d.x0;
    if (
      !d.moved &&
      Math.abs(dx) < DRAG_PX &&
      Math.abs(e.clientY - d.y0) < DRAG_PX
    ) {
      return;
    }
    const ticks = (dx / zoom) * TICKS_PER_QUARTER;
    let { shape, dy } = d;
    if (d.mode === 'move') {
      // The row under the pointer, not the dragged clip itself (drawn
      // over that row once it is there).
      const self = e.currentTarget;
      const lane = document
        .elementsFromPoint?.(e.clientX, e.clientY)
        .find((el) => !self.contains(el))
        ?.closest<HTMLElement>('[data-track-id]');
      const own = self.parentElement;
      const track = lane?.dataset.trackId ?? shape.track;
      if (lane && own) {
        dy = lane.getBoundingClientRect().top - own.getBoundingClientRect().top;
      }
      shape = movedShape(c, read.engine, c.tick + ticks, track);
    } else {
      const entry = peaks.get(c.place.clip.blob);
      shape = trimmedShape(
        c,
        read.engine,
        d.mode,
        (d.mode === 'start' ? c.tick : c.tick + c.ticks) + ticks,
        entry?.state === 'ready' ? entry.frames : undefined,
      );
    }
    const next = { ...d, moved: true, shape, dy };
    dragRef.current = next;
    setDrag(next);
  };
  const onClipPointerUp = (c: ArrangeClip) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (d?.moved && d.id === c.place.clip.id) {
      writeShape(c, d.shape, d.mode !== 'move');
    }
  };
  const onClipPointerCancel = () => {
    dragRef.current = null;
    setDrag(null);
  };

  const rowHead = (
    key: RowKey,
    name: string,
    kind: string,
    muted: boolean,
    onMute: () => void,
    isSelected: boolean,
    onSelect: () => void,
    tone: string,
  ) => (
    <div className={`${styles.head} ${styles[tone] ?? ''}`}>
      <button
        type="button"
        className={styles.name}
        aria-pressed={isSelected}
        onClick={onSelect}
      >
        <span className={styles.nameText}>{name}</span>
        <span className={styles.kind}>{kind}</span>
      </button>
      <button
        type="button"
        className={styles.m}
        aria-pressed={muted}
        aria-label={t('arrange.mute', { name })}
        onClick={onMute}
      >
        M
      </button>
      <button
        type="button"
        className={styles.s}
        aria-pressed={solo.includes(key)}
        aria-label={t('arrange.solo', { name })}
        onClick={() => toggleSolo(key)}
      >
        S
      </button>
    </div>
  );

  const clipNote = (entry: PeaksEntry | undefined): string =>
    !engine || !running
      ? t('arrange.clip.noEngine')
      : entry?.state === 'failed'
        ? t('arrange.clip.failed')
        : entry?.state === 'waiting'
          ? t('arrange.clip.waiting')
          : t('arrange.clip.reading');

  const clipButton = (c: ArrangeClip) => {
    const { clip } = c.place;
    const dragged = drag?.id === clip.id && drag.moved ? drag : null;
    const shape = dragged?.shape ?? shapeOf(c);
    const left = xOfTick(shape.tick, zoom);
    const w = Math.max(6, xOfTick(shape.ticks, zoom));
    const entry = peaks.get(clip.blob);
    const cols = Math.min(2000, Math.max(1, Math.round(w)));
    const isSelected = selected?.kind === 'clip' && selected.id === clip.id;
    return (
      <button
        key={clip.id}
        type="button"
        className={`${styles.clip} ${clip.mute ? styles.clipMuted : ''} ${
          c.place.check ? styles.clipCheck : ''
        } ${dragged ? styles.clipDragged : ''}`}
        style={{
          left,
          width: w,
          ...(dragged?.dy ? { transform: `translateY(${dragged.dy}px)` } : {}),
        }}
        aria-pressed={isSelected}
        aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight M Delete"
        onKeyDown={(e) => onClipKey(e, c)}
        onPointerDown={(e) => onClipPointerDown(e, c)}
        onPointerMove={(e) => onClipPointerMove(e, c)}
        onPointerUp={() => onClipPointerUp(c)}
        onPointerCancel={onClipPointerCancel}
        aria-label={[
          t('arrange.clip.label', {
            clip: clip.id,
            place: formatBarBeat(
              clip.bar ?? c.place.atBar ?? { bar: 1, beat: 1 },
            ),
            seconds: seconds(c),
          }),
          c.place.check ? t('arrange.clip.check') : '',
          clip.mute ? t('arrange.clip.muted') : '',
        ]
          .filter(Boolean)
          .join('、')}
        title={c.place.check ? t('arrange.clip.check') : undefined}
        onClick={() => setSelected({ kind: 'clip', id: clip.id })}
        data-testid={`clip-${clip.id}`}
      >
        <span className={styles.clipName}>
          {c.place.check ? '⚠ ' : ''}
          {clip.id}
          {clip.mute ? ` · ${t('arrange.clip.muted')}` : ''}
        </span>
        {entry?.state === 'ready' ? (
          <svg
            className={styles.wave}
            viewBox={`0 0 ${cols} ${WAVE_H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
            data-testid={`wave-${clip.id}`}
          >
            <path
              d={waveformPath(
                entry.data,
                entry.every,
                shape.in,
                shape.len,
                cols,
                WAVE_H,
              )}
            />
          </svg>
        ) : (
          <span className={styles.clipNote}>{clipNote(entry)}</span>
        )}
        <span
          className={styles.edgeStart}
          data-edge="start"
          aria-hidden="true"
        />
        <span className={styles.edgeEnd} data-edge="end" aria-hidden="true" />
      </button>
    );
  };

  const songWidth = xOfTick(read.engine.endTick, zoom);
  const partLane = (part: EnginePart) => {
    const marks = noteMarks(part);
    return (
      <div
        className={`${styles.partBlock} ${styles[part.instrument]}`}
        style={{ width: Math.max(6, songWidth) }}
      >
        <span className={styles.clipName}>{partLabel(part, t)}</span>
        <svg
          className={styles.notes}
          width={Math.max(6, songWidth)}
          height={30}
          aria-hidden="true"
        >
          {marks.map((m, i) => (
            <rect
              key={i}
              x={xOfTick(m.tick, zoom)}
              y={2 + m.y * 24}
              width={Math.max(1, xOfTick(m.ticks, zoom) - 1)}
              height={2}
            />
          ))}
        </svg>
      </div>
    );
  };

  const showEvery = zoom * 4 >= 28 ? 1 : zoom * 16 >= 28 ? 4 : 8;
  const inspector = (
    <Inspector
      model={model}
      selected={selected}
      peaks={peaks}
      read={read}
      actions={{ toggleMute, setGain, deleteClip, settle }}
    />
  );

  return (
    <section
      ref={root}
      className={styles.arrange}
      aria-label={t('workspace.view.arrange')}
      data-testid="arrange"
    >
      <div className={styles.toolbar}>
        <div
          className={styles.zoom}
          role="group"
          aria-label={t('arrange.zoom.group')}
        >
          <button
            type="button"
            aria-label={t('arrange.zoom.out')}
            onClick={() => setZoom((z) => zoomStep(z, -1))}
          >
            −
          </button>
          <button
            type="button"
            aria-label={t('arrange.zoom.in')}
            onClick={() => setZoom((z) => zoomStep(z, 1))}
          >
            ＋
          </button>
        </div>
        <button
          type="button"
          className={styles.toggle}
          aria-pressed={follow}
          onClick={() => setFollow((f) => !f)}
          data-testid="arrange-follow"
        >
          {t('arrange.follow')}
        </button>
        <button
          type="button"
          className={`${styles.toggle} ${styles.inspectorToggle}`}
          aria-expanded={inspectorOpen}
          onClick={() => setInspectorOpen((o) => !o)}
        >
          {t('arrange.inspector.title')}
        </button>
        {undo ? (
          <div className={styles.undoBand} data-testid="arrange-undo">
            <span>
              {t('arrange.edit.deleted', {
                clip: undo.id || t('arrange.others.noId'),
              })}
            </span>
            <button type="button" className={styles.toggle} onClick={restore}>
              {t('arrange.undo')}
            </button>
          </div>
        ) : null}
        <p
          className={styles.live}
          aria-live="polite"
          data-testid="arrange-live"
        >
          {said}
        </p>
      </div>
      <div className={styles.body}>
        <div
          className={styles.scroller}
          ref={scroller}
          onScroll={onScroll}
          data-testid="arrange-scroller"
        >
          <div className={styles.canvas} style={{ width: HEAD_PX + width }}>
            <div className={styles.top}>
              <div className={styles.corner}>{t('arrange.tracks')}</div>
              <div className={styles.topLanes} style={{ width }}>
                <div
                  className={styles.sections}
                  role="group"
                  aria-label={t('session.sections')}
                >
                  {model.sections.map((s, i) => {
                    const label = s.label || t('session.section.unnamed');
                    return (
                      <button
                        key={`${i}-${s.label}`}
                        type="button"
                        className={`${styles.section} ${s.check ? styles.sectionCheck : ''}`}
                        style={{
                          left: xOfTick(s.startTick, zoom),
                          width: Math.max(
                            4,
                            xOfTick(s.endTick - s.startTick, zoom),
                          ),
                        }}
                        disabled={locked}
                        aria-label={
                          s.check
                            ? `${t('session.section.go', { label })} ${t('arrange.section.check')}`
                            : t('session.section.go', { label })
                        }
                        onClick={() => onSeek(s.startTick)}
                      >
                        {label}{' '}
                        <span className={styles.firstBar}>{s.firstBar}</span>
                        {s.check ? ' ⚠' : ''}
                      </button>
                    );
                  })}
                </div>
                {/* Mouse only: the sections and the transport seek by keyboard. */}
                <div
                  className={styles.ruler}
                  aria-hidden="true"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    seekX(e.clientX - r.left);
                  }}
                  data-testid="arrange-ruler"
                >
                  {model.bars.map((b) => (
                    <span
                      key={b.bar}
                      className={styles.barMark}
                      style={{ left: xOfTick(b.tick, zoom) }}
                    >
                      {(b.bar - 1) % showEvery === 0 ? b.bar : ''}
                    </span>
                  ))}
                </div>
              </div>
            </div>
            <div className={styles.grid} style={{ width }} aria-hidden="true">
              {model.bars.map((b) => (
                <span
                  key={b.bar}
                  style={{ left: xOfTick(b.tick, zoom) }}
                  className={
                    (b.bar - 1) % 4 === 0 ? styles.gridStrong : undefined
                  }
                />
              ))}
            </div>
            {model.tracks.length === 0 ? (
              <p className={styles.note}>{t('arrange.noTracks')}</p>
            ) : null}
            {model.tracks.map((track) => {
              const name = track.name || track.id;
              return (
                <div
                  key={track.id}
                  className={styles.row}
                  role="group"
                  aria-label={name}
                  data-testid={`track-${track.id}`}
                >
                  {rowHead(
                    trackKey(track.id),
                    name,
                    t('arrange.kind.audio'),
                    Boolean(trackMutes[track.id]),
                    () =>
                      onTrackMutes({
                        ...trackMutes,
                        [track.id]: !trackMutes[track.id],
                      }),
                    selected?.kind === 'track' && selected.id === track.id,
                    () => setSelected({ kind: 'track', id: track.id }),
                    'audio',
                  )}
                  <div
                    className={styles.lane}
                    style={{ width }}
                    data-track-id={track.id}
                  >
                    {track.clips.map(clipButton)}
                  </div>
                </div>
              );
            })}
            {model.parts.map((part) => {
              const name = partLabel(part, t);
              return (
                <div
                  key={part.id}
                  className={styles.row}
                  role="group"
                  aria-label={name}
                  data-testid={`part-${part.id}`}
                >
                  {rowHead(
                    partKey(part.id),
                    name,
                    t('arrange.kind.score'),
                    Boolean(mutes[part.id]),
                    () => onMutes({ ...mutes, [part.id]: !mutes[part.id] }),
                    selected?.kind === 'part' && selected.id === part.id,
                    () => setSelected({ kind: 'part', id: part.id }),
                    part.instrument,
                  )}
                  <div className={styles.lane} style={{ width }}>
                    {partLane(part)}
                  </div>
                </div>
              );
            })}
            {model.others.length > 0 ? (
              <div
                className={`${styles.row} ${styles.otherRow}`}
                role="group"
                aria-label={t('arrange.others')}
                data-testid="arrange-others"
              >
                <div className={styles.head}>
                  <span className={styles.nameText}>{t('arrange.others')}</span>
                </div>
                <div className={styles.otherList}>
                  {model.others.map((p, i) => (
                    <button
                      key={`${i}-${p.clip.id}`}
                      type="button"
                      className={styles.other}
                      data-other-id={p.clip.id}
                      aria-pressed={
                        selected?.kind === 'other' && selected.index === i
                      }
                      onClick={() => setSelected({ kind: 'other', index: i })}
                    >
                      ⚠ {p.clip.id || t('arrange.others.noId')}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <div
              className={styles.playhead}
              style={{ left: HEAD_PX + playheadX }}
              aria-hidden="true"
              data-testid="arrange-playhead"
            />
          </div>
        </div>
        <aside
          className={styles.inspector}
          data-open={inspectorOpen || undefined}
          aria-label={t('arrange.inspector.title')}
        >
          {inspector}
        </aside>
      </div>
    </section>
  );
}

type ClipActions = {
  toggleMute(clip: TimelineClip): void;
  setGain(clip: TimelineClip, db: number): void;
  deleteClip(clip: TimelineClip, other: boolean): void;
  settle(place: ClipPlace, how: 'follow' | 'keep'): void;
};

function Inspector({
  model,
  selected,
  peaks,
  read,
  actions,
}: {
  model: ArrangeModel;
  selected: Selection;
  peaks: ReadonlyMap<string, PeaksEntry>;
  read: NonNullable<ReturnType<typeof useArrangeSong>>;
  actions: ClipActions;
}) {
  const t = useT();
  const rows = (pairs: [string, string][]) => (
    <dl className={styles.fields}>
      {pairs.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
  let body;
  if (selected?.kind === 'track') {
    const track = model.tracks.find((x) => x.id === selected.id);
    if (track) {
      body = (
        <>
          <h3>{t('arrange.inspector.of', { name: track.name || track.id })}</h3>
          {rows([
            [t('arrange.inspector.kind'), t('arrange.kind.audio')],
            [
              t('arrange.inspector.clips'),
              t('arrange.inspector.count', {
                count: String(track.clips.length),
              }),
            ],
            [t('arrange.inspector.input'), t('arrange.inspector.inputFirst')],
            [
              t('arrange.inspector.monitor'),
              t('arrange.inspector.monitorDirect'),
            ],
            [t('arrange.inspector.insert'), t('arrange.inspector.d7')],
            [t('arrange.inspector.send'), t('arrange.inspector.d7')],
          ])}
        </>
      );
    }
  } else if (selected?.kind === 'part') {
    const part = model.parts.find((p) => p.id === selected.id);
    if (part) {
      body = (
        <>
          <h3>{t('arrange.inspector.of', { name: partLabel(part, t) })}</h3>
          {rows([
            [t('arrange.inspector.kind'), t('arrange.kind.score')],
            [
              t('arrange.inspector.notes'),
              t('arrange.inspector.count', {
                count: String(part.notes.length),
              }),
            ],
          ])}
          <p className={styles.hint}>{t('arrange.inspector.scoreHint')}</p>
        </>
      );
    }
  } else if (selected?.kind === 'clip' || selected?.kind === 'other') {
    const place: ClipPlace | undefined =
      selected.kind === 'other'
        ? model.others[selected.index]
        : model.tracks
            .flatMap((tr) => tr.clips)
            .find((c) => c.place.clip.id === selected.id)?.place;
    const arranged = model.tracks
      .flatMap((tr) => tr.clips)
      .find((c) => c.place === place);
    if (place) {
      const { clip } = place;
      const track = read.song.timeline?.tracks.find((x) => x.id === clip.track);
      const entry = peaks.get(clip.blob);
      const rate =
        arranged?.rate ?? (entry?.state === 'ready' ? entry.rate : undefined);
      body = (
        <>
          <h3>
            {t('arrange.inspector.of', {
              name: clip.id || t('arrange.others.noId'),
            })}
          </h3>
          {rows([
            [
              t('arrange.inspector.track'),
              track ? track.name || track.id : clip.track || '—',
            ],
            [
              t('arrange.inspector.place'),
              clip.bar
                ? t('arrange.inspector.bar', {
                    bar: String(clip.bar.bar),
                    beat: String(clip.bar.beat),
                  })
                : '—',
            ],
            [
              t('arrange.inspector.section'),
              clip.at
                ? t('arrange.inspector.at', {
                    label: clip.at.label || t('session.section.unnamed'),
                    bar: String(clip.at.bar),
                    beat: String(clip.at.beat),
                  })
                : '—',
            ],
            [
              t('arrange.inspector.length'),
              rate && clip.len !== undefined
                ? t('arrange.inspector.seconds', {
                    seconds: (clip.len / rate).toFixed(1),
                  })
                : '—',
            ],
          ])}
          {place.problem ? (
            <p className={styles.warn}>{t(PROBLEM_KEYS[place.problem])}</p>
          ) : (
            <>
              {place.check ? (
                <div className={styles.settle}>
                  <p className={styles.warn}>
                    {t('arrange.inspector.checkNote')}
                  </p>
                  <button
                    type="button"
                    disabled={!place.canFollow}
                    onClick={() => actions.settle(place, 'follow')}
                  >
                    {t('arrange.clip.follow')}
                  </button>
                  <button
                    type="button"
                    onClick={() => actions.settle(place, 'keep')}
                  >
                    {t('arrange.clip.keep')}
                  </button>
                </div>
              ) : null}
              <div className={styles.controls}>
                <GainField
                  key={clip.id}
                  gain={clip.gain ?? 0}
                  onCommit={(db) => actions.setGain(clip, db)}
                />
                <button
                  type="button"
                  aria-pressed={clip.mute}
                  onClick={() => actions.toggleMute(clip)}
                >
                  {t('arrange.clip.mute')}
                </button>
              </div>
              <p className={styles.hint}>{t('arrange.clip.keys')}</p>
            </>
          )}
          <button
            type="button"
            className={styles.danger}
            onClick={() => actions.deleteClip(clip, selected.kind === 'other')}
          >
            {t('arrange.clip.delete')}
          </button>
        </>
      );
    }
  }
  return (
    <div className={styles.inspectorBody}>
      <h2 className={styles.inspectorTitle}>{t('arrange.inspector.title')}</h2>
      {body ?? <p className={styles.hint}>{t('arrange.inspector.empty')}</p>}
    </div>
  );
}

/**
 * A clip's gain in dB: written on Enter or when focus leaves. The field
 * stays (focus with it) and shows the clip's value again after each commit,
 * so an empty or out-of-range entry shows what the line holds.
 */
function GainField({
  gain,
  onCommit,
}: {
  gain: number;
  onCommit(db: number): void;
}) {
  const t = useT();
  const [text, setText] = useState(String(gain));
  const [shown, setShown] = useState(gain);
  if (shown !== gain) {
    setShown(gain);
    setText(String(gain));
  }
  const commit = () => {
    const db = Number(text);
    const ok = text.trim() !== '' && Number.isFinite(db);
    if (ok) onCommit(db);
    setText(ok ? (gainValue(db) ?? '0') : String(gain));
  };
  return (
    <label className={styles.gain}>
      {t('arrange.clip.gain')}
      <input
        type="number"
        min={-60}
        max={24}
        step={0.5}
        value={text}
        onChange={(e) => setText(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
      />
    </label>
  );
}
