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
 *
 * Further edits (D14, #335; canvas › Clip…, `ClipParts`): S splits the clip
 * at the playhead and Ctrl + click where it points, Ctrl+D puts a copy
 * behind it; Alt held puts a drag, a trim or a cut off the beat (Alt + ← →
 * in small steps). The toolbar, the inspector and the clip's own menu
 * (right click, Shift+F10) do the same.
 *
 * Audio files (D12, #334, docs/import-design.md §3): dropped from the
 * system (`import_drops`; onto an audio track's row, else a new track each)
 * or picked (「音声ファイルを読み込む…」, Ctrl+Shift+I: at the playhead's beat).
 * `ImportParts` draws them; `lib/audioImport/importer.ts` does the work.
 *
 * MIDI tracks (D11, #340, docs/midi-design.md; canvas › Midi…): rows and
 * clips like the audio ones (`MidiParts`), their notes in place of a
 * waveform; a clip stays among the tracks of its kind. The inspector chooses
 * the instrument they listen to (`useTrackMidi`) and what they sound as.
 */
import { insertsByChannel } from '../../lib/engine/inserts';
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { parseSong } from '../../lib/parseSong';
import {
  CURVE_KEYS,
  offBeat,
  placeText,
  SIDE_KEYS,
  signedDb,
} from '../../lib/clipWords';
import { useT } from '../../hooks/useT';
import { useArrangeSong } from '../../hooks/useArrangeSong';
import {
  useBlobNotes,
  useBlobPeaks,
  type NotesEntry,
  type PeaksEntry,
} from '../../hooks/useBlobPeaks';
import { firstOf } from '../../hooks/useWorkspaceEngine';
import { useTrackMidi, type TrackMidiPorts } from '../../hooks/useTrackMidi';
import type { LiveMidi } from '../../hooks/useLiveMidi';
import { portForNewTrack, soundOfPort } from '../../lib/midi/trackMidi';
import {
  AddTrack,
  ClipNotes,
  LiveClip,
  LoopMark,
  TakePicker,
  LiveSwitch,
  MidiInputField,
  TrackIcon,
} from './MidiParts';
import { ClipActionsMenu, FadeMenu, FineMarks, PlaceMark } from './ClipParts';
import {
  FadeField,
  FadeHandle,
  FadeShade,
  OverlapMark,
  type DrawnFade,
} from './ClipFades';
import {
  duplicateClip,
  edgeAt,
  FADE_CURVES,
  fadeLine,
  longestFade,
  normalGain,
  onBeatLine,
  overlapAt,
  reverseLine,
  seamClips,
  songOverlaps,
  splitClip,
  type ClipEdge,
  type ClipOverlap,
  type FadeSide,
} from '../../lib/clipEdit';
import {
  DEFAULT_ARRANGE_ZOOM,
  arrangeModel,
  chooseTake,
  barsAndBeats,
  beatStart,
  clipNotes,
  followScroll,
  framesToTicks,
  gainValue,
  movedShape,
  noteMarks,
  partKey,
  shapeLine,
  shapeOf,
  snapTick,
  stepTick,
  takeGroups,
  tickOfX,
  trimmedShape,
  trackKey,
  waveformPath,
  ticksToFrames,
  xOfTick,
  zoomStep,
  type ArrangeClip,
  type ArrangeModel,
  type ClipShape,
  type RowKey,
  type TakeGroup,
} from '../../lib/arrange';
import type { BlobLevel, EngineCommands } from '../../lib/engine/engine';
import type { TakeWritten } from '../../lib/engine/takes';
import {
  useTrackInputs,
  type TrackInputDevice,
} from '../../hooks/useTrackInputs';
import {
  channelsLabel,
  inputChoices,
  type InputChoice,
} from '../../lib/engine/trackInputs';
import {
  TICKS_PER_QUARTER,
  songToEngine,
  type EnginePart,
  type EngineSong,
} from '../../lib/engine/songParts';
import type { SongTextSource } from '../../lib/engine/songText';
import {
  partLabel,
  typedElsewhere,
  type PartMutes,
} from '../../lib/engine/session';
import {
  followSection,
  keepPlace,
  placeOfTick,
  tickOf,
  type ClipPlace,
  type ClipProblem,
} from '../../lib/engine/timeline';
import {
  addTrackLine,
  formatBarBeat,
  MIDI_KIND,
  MIDI_SOUNDS,
  isClipTrack,
  moveTrackLine,
  newTrackNumber,
  removeLine,
  cleanTrackName,
  removeTrackLines,
  renameTrackLine,
  replaceLines,
  replaceWithLines,
  setClipField,
  setTrackKitLine,
  setTrackRoleLine,
  setTrackSoundLine,
  trackLine,
  type MidiSound,
  type ClipFade,
  type FadeCurve,
  type TimelineClip,
  type TimelineTrack,
  type TrackRole,
} from '../../lib/timeline';
import {
  ROLE_LABEL,
  TRACK_ROLES,
  guessRole,
  partRole,
} from '../../lib/engine/roles';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import type { MessageKey, Translate } from '../../lib/i18n/i18n';
import type { AudioImports } from '../../hooks/useAudioImport';
import type { DropPlace, ImportDrops } from '../../lib/audioImport/audioImport';
import type { ImportTarget } from '../../lib/audioImport/importer';
import { listenDrops } from '../../lib/audioImport/dropFeed';
import {
  GHOST_BARS,
  importLimit,
  isMidiFile,
  newTrackNames,
  snapBar,
  sortByName,
} from '../../lib/audioImport/place';
import {
  importGhosts,
  importWords,
  type Ghost,
  type ImportRefusal,
} from '../../lib/audioImport/importWords';
import {
  DropMark,
  DropTag,
  GhostClip,
  GhostRow,
  ImportBand,
  ImportMemory,
  ImportResults,
} from './ImportParts';
import { PianoRoll } from '../PianoRoll/PianoRoll';
import type { OpenMidi } from '../../hooks/useMidiEditor';
import importStyles from './ImportParts.module.css';
import styles from './ArrangeView.module.css';

/** The track heads' column. */
export const HEAD_PX = 188;
/** Room after the last bar. */
const TAIL_PX = 120;
const WAVE_H = 30;

export type ArrangeViewProps = {
  /** The open song's text; clip edits go back through `edit`. */
  songText: SongTextSource | null;
  /**
   * The engine, for the clips' waveforms and the tracks' input channels;
   * none = the desktop has none.
   */
  engine: Pick<
    EngineCommands,
    | 'peaks'
    | 'level'
    | 'midiNotes'
    | 'audioSettings'
    | 'devices'
    | 'setTrackInput'
    | 'setTrackMidi'
  > | null;
  /** The MIDI ports, for the MIDI tracks' instruments; null = none here. */
  midi?: TrackMidiPorts | null;
  /** The piano roll's clip (D11); null = no clip can be opened here. */
  midiEditor?: OpenMidi | null;
  /** What is played on the MIDI tracks being recorded; null = nothing. */
  liveMidi?: LiveMidi | null;
  /** The loop's ticks; null while it is off. */
  loop?: { start: number; end: number } | null;
  /** Recording over the loop: the pass that is on, from 1. */
  loopPass?: number | null;
  /** A MIDI track's instrument, or its switch, was changed and kept. */
  onInstrument?(): void;
  /** The open song's id (the tracks' input channels are kept per song). */
  songId?: string | null;
  /** The engine runs (peaks are only asked then). */
  running: boolean;
  /** The playhead, in the song's ticks. */
  tick: number;
  playing: boolean;
  /** No seeking: a take is being recorded, or there is no engine. */
  locked: boolean;
  /**
   * A take is being recorded (D6-3c): no clip or track edits, no R, no
   * input change.
   */
  recording: boolean;
  /** The audio tracks ● records onto (R, #303); none = the 「録音」 track. */
  armed: readonly string[];
  onArm(ids: readonly string[]): void;
  /** 重ね録り: MIDI tracks record into the clip that is there (D11). */
  overdub?: boolean;
  /** Without it the button is not shown. */
  onOverdub?(on: boolean): void;
  /** What the last recording wrote: said, and undone, while the text is it. */
  taken?: TakeWritten | null;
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
  /** Opens the MIX view on a row's channel (D7-1: the inspector's 「MIX で開く」). */
  onOpenMix?(key: RowKey): void;
  /** The track chosen, or the chosen clip's; null = neither. Stable. */
  onSelectTrack?(id: string | null): void;
  /** Importing audio files (D12, the desktop app); null = not here. */
  imports?: AudioImports | null;
};

/** How long 「N つ読み込みました」 stays. */
export const IMPORTED_MS = 10_000;

/** Files held over the view: where they would go. */
type Hover = {
  /** The pointer in the window. */
  x: number;
  y: number;
  alt: boolean;
  files: string[];
  target: (ImportTarget & { tick: number }) | null;
  refusal: ImportRefusal | null;
};

type Selection =
  | { kind: 'track'; id: string }
  | { kind: 'part'; id: string }
  | { kind: 'clip'; id: string }
  /** A clip of 「その他」, by its place there (ids may repeat). */
  | { kind: 'other'; index: number }
  /** A track of 「その他」 (a repeated id, an unknown kind), by its place there. */
  | { kind: 'otherTrack'; index: number }
  | null;

/** A track's name being dragged to reorder the tracks. */
type RowDrag = {
  id: string;
  y0: number;
  moved: boolean;
  /** Where it would go: before this track's row (null = after the last). */
  before: string | null;
};

const PROBLEM_KEYS: Record<ClipProblem, MessageKey> = {
  duplicate: 'arrange.problem.duplicate',
  blobName: 'arrange.problem.blobName',
  noPlace: 'arrange.problem.noPlace',
  noRange: 'arrange.problem.noRange',
  notAudio: 'arrange.problem.notAudio',
};

const NO_CLIPS: readonly ArrangeClip[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

/** 「aD5 に録りました · 前の midi-1 は消音にしました」. */
function takenWords(taken: TakeWritten, t: Translate): string {
  const { tracks, muted, added, loop } = taken;
  const notes = added.map(({ clip, notes }) =>
    t('arrange.taken.added', { clip, count: String(notes) }),
  );
  return [
    ...notes,
    tracks.length > 0 &&
      (loop
        ? t(loop.overdub ? 'arrange.taken.laid' : 'arrange.taken.passes', {
            count: String(loop.passes),
          })
        : t('arrange.taken.recorded', { tracks: firstOf(tracks, t) })),
    muted.length > 0 && t('arrange.taken.muted', { clips: firstOf(muted, t) }),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 「2 小節 1 拍」: `ticks` from `tick` in the song's bars. */
function musicalLength(
  song: EngineSong,
  tick: number,
  ticks: number,
  t: Translate,
): string {
  const { bars, beats } = barsAndBeats(song, tick, ticks);
  const words = { bars: String(bars), beats: String(beats) };
  if (bars === 0)
    return beats === 0
      ? t('arrange.length.short')
      : t('arrange.length.beats', words);
  return beats === 0
    ? t('arrange.length.bars', words)
    : t('arrange.length.barsBeats', words);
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
  /** Alt is held: off the beat too. */
  fine: boolean;
};

/** An edit 「元に戻す」 takes back, until the next one or another change of the text. */
type Undo = {
  /** What was done, and what is said once it is taken back. */
  words: string;
  undone: string;
  /** The clip the focus goes back to; `other` = in 「その他」. */
  id: string;
  other: boolean;
  /** The text before and after (any other text = changed elsewhere). */
  before: string;
  after: string;
  /** The text drawn when it was made: may still be for a moment. */
  drawn: string;
  /** `after` was drawn. */
  seen?: true;
};

/** Where Ctrl + click would cut the clip under the pointer. */
type Cut = { id: string; tick: number; fine: boolean };

/** A clip as a text has it now, to make others from it. */
type ClipNow = {
  c: ArrangeClip;
  song: EngineSong;
  /** Every clip's id. */
  taken: ReadonlySet<string>;
};

/** A fade's length being dragged, in the file's frames. */
type FadeDrag = { id: string; side: FadeSide; frames: number };

/** Alt + ← → moves a clip this much of a beat. */
const FINE_STEP = 0.05;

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
  liveMidi = null,
  loop = null,
  loopPass = null,
  onInstrument,
  recording,
  armed,
  onArm,
  overdub = false,
  onOverdub,
  taken = null,
  songId = null,
  onSeek,
  mutes,
  onMutes,
  trackMutes,
  onTrackMutes,
  solo,
  onSolo,
  onOpenMix,
  onSelectTrack,
  imports = null,
  midi = null,
  midiEditor = null,
}: ArrangeViewProps & {
  read: NonNullable<ReturnType<typeof useArrangeSong>>;
}) {
  const t = useT();
  const [zoom, setZoom] = useState(DEFAULT_ARRANGE_ZOOM);
  const [selected, setSelected] = useState<Selection>(null);
  const selectedTrack =
    selected?.kind === 'track'
      ? selected.id
      : selected?.kind === 'clip'
        ? (read.song.timeline?.clips.find(
            (c) => c.id === selected.id && !c.duplicate,
          )?.track ?? null)
        : null;
  useEffect(() => {
    onSelectTrack?.(selectedTrack);
  }, [onSelectTrack, selectedTrack]);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  // The view's one live region (edits said in words).
  const [said, setSaid] = useState('');
  const say = (message: string) =>
    setSaid((prev) => (prev === message ? `${message}\u00a0` : message));
  const [undo, setUndo] = useState<Undo | null>(null);
  if (undo && read.text === undo.after) {
    if (!undo.seen) setUndo({ ...undo, seen: true });
  } else if (
    undo &&
    // Also the text before, once the edit was drawn: taken back elsewhere.
    (undo.seen || ![undo.before, undo.drawn].includes(read.text))
  ) {
    setUndo(null);
  }
  /** Why the last split did nothing, while its clip stays chosen. */
  const [refused, setRefused] = useState<{
    clip: string;
    words: string;
    /** The text and the playhead then: at another one it says nothing. */
    text: string;
    /** None = wherever the playhead is. */
    tick?: number;
  } | null>(null);
  /** The clip whose loudest sample is being measured. */
  const [measuringIn, setMeasuring] = useState<{
    id: string;
    song: string | null;
  } | null>(null);
  const measuring =
    measuringIn?.song === songId ? (measuringIn?.id ?? null) : null;
  /** The measurement that is waited for; another song's gives way. */
  const measure = useRef<{ song: string | null } | null>(null);
  const [fadeDrag, setFadeDrag] = useState<FadeDrag | null>(null);
  const [cut, setCut] = useState<Cut | null>(null);
  const [menu, setMenu] = useState<{
    id: string;
    x: number;
    y: number;
    /** Where the pointer was on the clip; none by the keyboard. */
    tick?: number;
    /** The ◆ of this end was clicked, not the clip. */
    fade?: FadeSide;
  } | null>(null);
  /** Where the pointer is over a clip, for a Ctrl or Alt pressed there. */
  const pointer = useRef<{
    id: string;
    el: HTMLElement;
    x: number;
    y: number;
  } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  // Where focus goes after an edit, so it never falls to the page: the clip
  // (a move may put it in another row; a clip of 「その他」 by its id
  // there), or 「元に戻す」 when the clip went.
  const focusAfter = useRef<
    // `drawn` = the text drawn before the edit that makes the clip.
    | { clip: string; other?: boolean; again?: true; drawn?: string }
    | { track: string }
    | { find: string; or?: string }
    | 'undo'
    | null
  >(null);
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
    if ('track' in want) {
      find(`[data-track-row="${want.track}"] button`)?.focus();
      return;
    }
    if ('find' in want) {
      const el = find(want.find);
      const usable = el && !(el as HTMLButtonElement).disabled;
      (usable ? el : want.or ? find(want.or) : el)?.focus();
      return;
    }
    const playing = `[data-testid="clip-${want.clip}"]`;
    const other = `[data-other-id="${want.clip}"]`;
    const el = want.other
      ? (find(other) ?? find(playing))
      : (find(playing) ?? find(other));
    // Not drawn yet: this may be the draw before the edit's.
    if (!el && want.drawn === read.text) focusAfter.current = want;
    else if (!el && !want.again) focusAfter.current = { ...want, again: true };
    el?.focus();
  });
  // Only the clips that play have their waveform asked for.
  const [blobs, midiBlobs] = useMemo(() => {
    const { tracks } = arrangeModel(read.song, read.engine);
    const of = (midi: boolean) =>
      tracks
        .filter((tr) => (tr.sound !== undefined) === midi)
        .flatMap((tr) => tr.clips.map((c) => c.place.clip.blob));
    return [of(false), of(true)];
  }, [read]);
  const peaks = useBlobPeaks(engine, running, blobs);
  const fileNotes = useBlobNotes(engine, midiBlobs);
  // The clip open in the piano roll shows as it is there.
  const openMidi = midiEditor?.state ?? null;
  const openNotes = openMidi?.view?.notes;
  const openEntry = useMemo(
    (): NotesEntry | undefined =>
      openNotes && {
        state: 'ready',
        notes: openNotes.map(([, ...note]) => note),
      },
    [openNotes],
  );
  const notesOf = (clip: TimelineClip): NotesEntry | undefined =>
    (clip.id === openMidi?.clip ? openEntry : undefined) ??
    fileNotes.get(clip.blob);
  const [rollExpanded, setRollExpanded] = useState(false);
  // Drawn once more after the roll has gone: the focus goes to its clip.
  const [, rollClosed] = useReducer((n: number) => n + 1, 0);
  const openRoll = (clip: TimelineClip) => {
    setSelected({ kind: 'clip', id: clip.id });
    void midiEditor?.editor.open(clip.id);
  };
  const isMidi = (id: string) =>
    read.song.timeline?.tracks.find((x) => x.id === id)?.kind === MIDI_KIND;
  const inputs = useTrackInputs(engine, running, songId, [
    ...new Set([
      ...(selected?.kind === 'track' && !isMidi(selected.id)
        ? [selected.id]
        : []),
      ...armed.filter((id) => !isMidi(id)),
    ]),
  ]);
  const [adding, setAdding] = useState(false);
  const instruments = useTrackMidi(
    engine,
    midi,
    songId,
    adding ||
      (read.song.timeline?.tracks.some((x) => x.kind === MIDI_KIND) ?? false),
  );
  const model: ArrangeModel = arrangeModel(read.song, read.engine, (blob) => {
    const p = peaks.get(blob);
    return p?.state === 'ready' ? p.rate : undefined;
  });
  const [seams, fades] = useMemo(() => {
    const clips = arrangeModel(read.song, read.engine).tracks.flatMap(
      (tr) => tr.clips,
    );
    const { tempo } = read.engine;
    return [
      seamClips(clips, tempo),
      // What the engine is given (`songEdges`).
      songOverlaps(
        clips.map((c) => c.place),
        tempo,
      ),
    ];
  }, [read]);
  // R goes with its track (deleted here or in the editor).
  const armedLeft = armed.filter((id) => model.tracks.some((x) => x.id === id));
  const armedGone = armedLeft.length < armed.length;
  const armedKey = armedLeft.join(' ');
  useEffect(() => {
    if (armedGone && !recording) onArm(armedKey ? armedKey.split(' ') : []);
  }, [armedGone, armedKey, recording, onArm]);
  const songWidthPx = Math.ceil(xOfTick(model.endTick, zoom)) + TAIL_PX;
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
  /** R: ● records onto `id` too (again: no more). */
  const arm = (id: string, name: string) => {
    if (recording) return;
    if (armedLeft.includes(id)) {
      const left = armedLeft.filter((x) => x !== id);
      onArm(left);
      say(
        left.length > 0
          ? t('arrange.edit.disarmedOne', { track: name })
          : t('arrange.edit.disarmed', { track: name }),
      );
    } else {
      onArm([...armedLeft, id]);
      say(t('arrange.edit.armed', { track: name }));
    }
  };
  const setInput = (id: string, choice: InputChoice) => {
    if (recording) return;
    inputs.set(id, choice).then(
      () =>
        say(
          choice.stereo
            ? t('arrange.edit.inputPair', {
                track: trackName(id),
                channels: channelsLabel(choice),
              })
            : t('arrange.edit.input', {
                track: trackName(id),
                channel: String(choice.channel),
              }),
        ),
      (e: unknown) =>
        say(t('arrange.inspector.inputFailed', { error: String(e) })),
    );
  };
  const setLive = (id: string, on: boolean) => {
    if (recording) return;
    const track = trackName(id);
    instruments.set(id, instruments.deviceOf(id), on).then(
      () => {
        say(t(on ? 'arrange.edit.liveOn' : 'arrange.edit.liveOff', { track }));
        onInstrument?.();
      },
      (e: unknown) =>
        say(t('arrange.inspector.inputFailed', { error: String(e) })),
    );
  };
  const setInstrument = (id: string, device: string | null) => {
    if (recording) return;
    const track = trackName(id);
    instruments.set(id, device).then(
      () => {
        onInstrument?.();
        say(
          device === null
            ? t('arrange.edit.midiInputNone', { track })
            : t('arrange.edit.midiInput', { track, device }),
        );
      },
      (e: unknown) =>
        say(t('arrange.inspector.inputFailed', { error: String(e) })),
    );
  };
  const toggleSolo = (key: RowKey) =>
    onSolo(solo.includes(key) ? solo.filter((k) => k !== key) : [...solo, key]);

  // --- Edits: each one line edit of the song's text ------------------------

  /** An edit did not go in (none while a take is being recorded). */
  const failed = () =>
    say(t(recording ? 'arrange.edit.recording' : 'arrange.edit.failed'));
  /** Applies `change` to the editor's text; the new text, or null when nothing took it. */
  const edit = (change: (text: string) => string | null): string | null => {
    if (!songText || recording) return null;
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
      failed();
      return;
    }
    setUndo(null);
    say(message);
  };
  const placeWords = (tick: number) => {
    const p = placeOfTick(read.engine, tick);
    return { bar: String(p.bar), beat: String(p.beat) };
  };
  /** 「（＋ 0.5 拍）」 off the beat, else nothing. */
  const offWords = (tick: number) => {
    const beats = offBeat(read.engine, tick);
    return beats ? t('arrange.edit.off', { beats }) : '';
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
      (trimmed
        ? c.midi
          ? t('arrange.edit.trimmedMidi', {
              clip,
              ...placeWords(shape.tick),
              length: musicalLength(read.engine, shape.tick, shape.ticks, t),
            })
          : t('arrange.edit.trimmed', {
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
          : t('arrange.edit.moved', { clip, ...placeWords(shape.tick) })) +
        offWords(shape.tick),
    );
  };
  const toBeat = (c: ArrangeClip) => {
    const line = onBeatLine(c, read.engine);
    if (!line) return;
    const clip = c.place.clip.id;
    // Its button may go with the mark.
    focusAfter.current = { clip };
    writeClip(
      c.place.clip,
      line,
      t('arrange.edit.onBeat', {
        clip,
        ...placeWords(snapTick(read.engine, c.tick)),
      }),
    );
  };

  /** The clip in `text`, read again: a save may have come between. */
  const clipNow = (text: string, id: string): ClipNow | null => {
    const song = parseSong(text);
    const engineSong = songToEngine(song);
    const c = arrangeModel(song, engineSong, (blob) => {
      const p = peaks.get(blob);
      return p?.state === 'ready' ? p.rate : undefined;
    })
      .tracks.flatMap((tr) => tr.clips)
      .find((x) => x.place.clip.id === id);
    if (!c) return null;
    const taken = new Set((song.timeline?.clips ?? []).map((x) => x.id));
    return { c, song: engineSong, taken };
  };
  /** An edit waits for the piano roll's notes to be saved. */
  const making = useRef(false);
  /** The text drawn now: it may have changed since a save was waited for. */
  const drawnText = () => latest.current?.text ?? read.text;
  /**
   * One clip's line becomes `make`'s lines, in one edit that 「元に戻す」
   * takes back; the new clip is chosen. `make` gives null when it cannot be
   * done there: `refuse` says why.
   */
  const makeClip = async (
    /** The clip; `made` may be itself (its own line changed). */
    id: string,
    make: (now: ClipNow) => {
      lines: string[];
      made: string;
      words: string;
      undone: string;
    } | null,
    refuse: () => void,
    /** The person did not wait for it: what is chosen, and the focus, stay. */
    late = false,
  ) => {
    // One is still waiting for the piano roll's notes.
    if (making.current && !late) return;
    setRefused(null);
    if (recording) {
      failed();
      return;
    }
    // Open in the piano roll: both clips get what was changed there.
    if (openMidi?.clip === id && openMidi.view?.unsaved) {
      making.current = true;
      const saved = await midiEditor?.editor
        .save()
        .finally(() => (making.current = false));
      // Another song, or the view is gone.
      if (latest.current?.songId !== songId) return;
      if (latest.current.recording) {
        say(t('arrange.edit.recording'));
        return;
      }
      if (!saved) {
        failed();
        return;
      }
    }
    const done: {
      before: string;
      now?: ClipNow;
      of?: ReturnType<typeof make>;
    } = { before: '' };
    const after = edit((text) => {
      const now = clipNow(text, id);
      const of = now && make(now);
      Object.assign(done, { before: text, now: now ?? undefined, of });
      return (
        now && of && replaceWithLines(text, now.c.place.clip.line, of.lines)
      );
    });
    if (after === null || !done.of) {
      if (done.now && !done.of) refuse();
      else failed();
      return;
    }
    const { made, words, undone } = done.of;
    const drawn = drawnText();
    setUndo({
      words,
      undone,
      id,
      other: false,
      before: done.before,
      after,
      drawn,
    });
    if (!late) {
      setSelected({ kind: 'clip', id: made });
      focusAfter.current = { clip: made, drawn };
    }
    say(words);
  };
  const refuseSplit = (clip: string, words: string) => {
    setSelected({ kind: 'clip', id: clip });
    setRefused({ clip, words, text: drawnText(), tick });
    say(words);
  };
  /** Cuts the clip at `at`; without it at the playhead. */
  const split = (id: string, at?: number) =>
    void makeClip(
      id,
      ({ c, song, taken }) => {
        const cutAt = at ?? tick;
        const two = splitClip(c, song, cutAt, taken);
        if (!two) return null;
        const whole = Math.round(cutAt);
        const { bar, beat } = placeOfTick(song, whole);
        return {
          lines: [two.left, two.right],
          made: two.rightId,
          words: t('arrange.split.done', {
            clip: id,
            place:
              beat === 1 && !offBeat(song, whole)
                ? t('arrange.place.bar', { bar: String(bar) })
                : placeText(song, whole, t),
          }),
          undone: t('arrange.edit.restored', { clip: id }),
        };
      },
      () =>
        refuseSplit(
          id,
          at === undefined
            ? t('arrange.split.outside', { clip: id })
            : t('arrange.split.noBeat'),
        ),
    );
  const duplicate = (id: string) =>
    void makeClip(
      id,
      ({ c, song, taken }) => {
        const copy = duplicateClip(c, song, taken);
        return {
          lines: [c.place.clip.line, copy.line],
          made: copy.id,
          words: t('arrange.duplicate.done', { clip: id, copy: copy.id }),
          undone: t('arrange.edit.deleted', { clip: copy.id }),
        };
      },
      failed,
    );

  // --- Fades, crossfades, direction, level (audio clips, D14) -------------

  const msOf = (c: ArrangeClip, frames: number) =>
    Math.round((frames / c.rate) * 1000);
  const writeFade = (
    c: ArrangeClip,
    side: FadeSide,
    fade: ClipFade | undefined,
  ) => {
    const { clip } = c.place;
    const line = fadeLine(clip, side, fade);
    if (line === clip.line) return;
    const names = { clip: clip.id, side: t(SIDE_KEYS[side]) };
    writeClip(
      clip,
      line,
      !fade
        ? t('arrange.edit.fadeAuto', names)
        : fade.frames === 0
          ? t('arrange.edit.fadeOff', names)
          : t('arrange.edit.fade', {
              ...names,
              ms: String(msOf(c, fade.frames)),
              curve: t(CURVE_KEYS[fade.curve]),
            }),
    );
  };
  /** The end's fade as it plays, to go on from; a fade of 0 without one. */
  const fadeNow = (c: ArrangeClip, side: FadeSide): ClipFade => {
    const edge = edgeAt(c.place.clip, side, fades);
    return 'frames' in edge
      ? { frames: edge.frames, curve: edge.curve }
      : { frames: 0, curve: 'line' };
  };
  const clampFade = (c: ArrangeClip, side: FadeSide, frames: number) =>
    Math.round(Math.max(0, Math.min(longestFade(c.place.clip, side), frames)));
  /** Its length set by hand; at 0 it is off, or 自動 where nothing overlaps. */
  const setFadeLength = (c: ArrangeClip, side: FadeSide, frames: number) => {
    const length = clampFade(c, side, frames);
    const { curve } = fadeNow(c, side);
    writeFade(
      c,
      side,
      length > 0
        ? { frames: length, curve }
        : overlapAt(c, side, fades)?.state === 'cross'
          ? { frames: 0, curve: 'line' }
          : undefined,
    );
  };
  const setFadeCurve = (c: ArrangeClip, side: FadeSide, curve: FadeCurve) => {
    const { frames } = fadeNow(c, side);
    if (frames > 0) writeFade(c, side, { frames, curve });
  };
  const focusFade = (id: string, side: FadeSide) =>
    root.current
      ?.querySelector<HTMLElement>(`[data-fade="${id}:${side}"]`)
      ?.focus();
  const onFadeKey = (
    e: KeyboardEvent<HTMLElement>,
    c: ArrangeClip,
    side: FadeSide,
  ) => {
    if (e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const arrow = key === 'ArrowLeft' || key === 'ArrowRight';
    if (!arrow && e.altKey) return;
    if (key === 'Escape') {
      e.preventDefault();
      focusAfter.current = null;
      root.current
        ?.querySelector<HTMLElement>(`[data-testid="clip-${c.place.clip.id}"]`)
        ?.focus();
      return;
    }
    if (!arrow && !['c', '0', 'Backspace', 'f'].includes(key)) return;
    e.preventDefault();
    if (key === 'f') {
      focusFade(c.place.clip.id, e.shiftKey ? 'out' : 'in');
      return;
    }
    if (recording) return;
    const now = fadeNow(c, side);
    if (arrow) {
      // → makes a fade in longer, and a fade out shorter: as it is drawn.
      const longer = (key === 'ArrowRight') === (side === 'in');
      const step = e.altKey ? 1 : e.shiftKey ? 100 : 10;
      const ms = msOf(c, now.frames) + (longer ? step : -step);
      setFadeLength(c, side, (ms * c.rate) / 1000);
    } else if (key === 'c') {
      const at = FADE_CURVES.indexOf(now.curve);
      setFadeCurve(c, side, FADE_CURVES[(at + 1) % FADE_CURVES.length]);
    } else
      writeFade(
        c,
        side,
        key === '0' ? { frames: 0, curve: 'line' } : undefined,
      );
  };
  /** Both ends of an overlap in one edit: no fade there, or worked out again. */
  const setOverlap = (o: ClipOverlap, how: 'auto' | 'off') => {
    const fade =
      how === 'off' ? { frames: 0, curve: 'line' as const } : undefined;
    const done = edit((text) => {
      const first = clipNow(text, o.first);
      const second = clipNow(text, o.second);
      return (
        first &&
        second &&
        replaceLines(text, [
          [first.c.place.clip.line, fadeLine(first.c.place.clip, 'out', fade)],
          [second.c.place.clip.line, fadeLine(second.c.place.clip, 'in', fade)],
        ])
      );
    });
    if (done === null) {
      failed();
      return;
    }
    setUndo(null);
    say(
      t(
        how === 'off' ? 'arrange.edit.overlapOff' : 'arrange.edit.overlapAuto',
        {
          first: o.first,
          second: o.second,
        },
      ),
    );
  };
  const reverse = (id: string) =>
    void makeClip(
      id,
      ({ c }) => ({
        lines: [reverseLine(c.place.clip)],
        made: id,
        words: t(
          c.place.clip.reverse
            ? 'arrange.reverse.undone'
            : 'arrange.reverse.done',
          { clip: id },
        ),
        undone: t('arrange.edit.restored', { clip: id }),
      }),
      failed,
    );
  /** Why no clip can be measured now. */
  const noNormalize =
    !engine || !running
      ? t('arrange.normalize.noEngine')
      : measuring !== null
        ? t('arrange.normalize.measuring')
        : undefined;
  const normalize = async (c: ArrangeClip) => {
    if (recording) {
      failed();
      return;
    }
    if (!engine || noNormalize !== undefined) return;
    // Pressed twice before it was drawn.
    if (measure.current && measure.current.song === songId) return;
    const { clip } = c.place;
    const mine = { song: songId };
    measure.current = mine;
    setMeasuring({ id: clip.id, song: songId });
    let level: BlobLevel | { error: string };
    try {
      level = await engine.level(clip.blob, clip.in ?? 0, clip.len ?? 0);
    } catch (e) {
      level = { error: String(e) };
    }
    if (measure.current !== mine) return;
    measure.current = null;
    setMeasuring(null);
    // Another song, or the view is gone.
    if (latest.current?.songId !== songId) return;
    latest.current.measured(clip, level);
  };
  /** `was` was measured: nothing is done when it is not that any more. */
  const measured = (
    was: TimelineClip,
    level: BlobLevel | { error: string },
  ) => {
    if (recording) {
      failed();
      return;
    }
    const text = songText?.get();
    const { id } = was;
    const now = text ? clipNow(text, id)?.c.place.clip : undefined;
    if (now?.blob !== was.blob || now.in !== was.in || now.len !== was.len)
      return;
    const tell = (words: string) => {
      setRefused({ clip: id, words, text: read.text });
      say(words);
    };
    if ('error' in level) {
      tell(t('arrange.normalize.failed', { clip: id, error: level.error }));
      return;
    }
    if ('waiting' in level) {
      tell(t('arrange.normalize.waiting', { clip: id }));
      return;
    }
    if (level.peak === null) {
      tell(t('arrange.normalize.silent', { clip: id }));
      return;
    }
    const { db, top, capped } = normalGain(level.peak);
    const gain = gainValue(db);
    const before = now.gain ?? 0;
    if (gain === gainValue(before)) {
      tell(t('arrange.normalize.same', { clip: id }));
      return;
    }
    void makeClip(
      id,
      (at) => ({
        lines: [setClipField(at.c.place.clip, 'gain', gain)],
        made: id,
        words: capped
          ? t('arrange.normalize.capped', { clip: id, top: signedDb(top) })
          : gainValue(before) === undefined
            ? t('arrange.normalize.done', { clip: id, db: signedDb(db) })
            : t('arrange.normalize.changed', {
                clip: id,
                before: signedDb(before),
                db: signedDb(db),
              }),
        undone: t('arrange.edit.restored', { clip: id }),
      }),
      failed,
      true,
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
  /** Another take of a place is the one to be heard, in one edit. */
  const pickTake = (take: ArrangeClip, name: string) => {
    const { clip } = take.place;
    const clips =
      model.tracks.find((x) => x.id === clip.track)?.clips ?? NO_CLIPS;
    const changes = chooseTake(clips, take);
    // None: it is the one that sounds already.
    if (
      changes.length > 0 &&
      edit((text) => replaceLines(text, changes)) === null
    ) {
      failed();
      return;
    }
    focusAfter.current = { clip: clip.id };
    setSelected({ kind: 'clip', id: clip.id });
    if (changes.length === 0) return;
    setUndo(null);
    say(t('arrange.takes.chosen', { take: name }));
  };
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
    const was = { text: read.text };
    const after = edit((text) => {
      was.text = text;
      return removeLine(text, clip.line)?.text ?? null;
    });
    if (after === null) {
      failed();
      return;
    }
    const name = { clip: clip.id || t('arrange.others.noId') };
    const words = t('arrange.edit.deleted', name);
    setUndo({
      words,
      undone: t('arrange.edit.restored', name),
      id: clip.id,
      other,
      before: was.text,
      after,
      drawn: read.text,
    });
    setSelected(null);
    focusAfter.current = 'undo';
    say(words);
  };
  const restore = () => {
    if (!undo) return;
    // Only onto the text the edit left: anything else changed meanwhile.
    const done = edit((text) => (text === undo.after ? undo.before : null));
    setUndo(null);
    // Its button goes either way.
    focusAfter.current = { clip: undo.id, other: undo.other };
    if (done === null) {
      failed();
      return;
    }
    if (selected?.kind === 'clip') setSelected({ kind: 'clip', id: undo.id });
    say(undo.undone);
  };
  const undoTake = () => {
    focusAfter.current = {
      find: '[data-testid="arrange-overdub"]',
      or: '[data-testid="arrange-add-track"]',
    };
    const done = edit((text) =>
      taken && text === taken.after ? taken.before : null,
    );
    if (done === null) failed();
    else say(t('arrange.taken.undone'));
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

  // --- Tracks (§4): each change reads the text it is given again ----------

  /** The track `id` (the first with it) in `text`'s timeline. */
  const trackIn = (text: string, id: string) => {
    const timeline = parseSong(text).timeline;
    const track = timeline?.tracks.find((x) => x.id === id && !x.duplicate);
    return timeline && track ? { timeline, track } : null;
  };
  const writeText = (
    change: (text: string) => string | null,
    message: string | (() => string),
  ): boolean => {
    if (edit(change) === null) {
      failed();
      return false;
    }
    setUndo(null);
    say(typeof message === 'string' ? message : message());
    return true;
  };
  const addTrack = () => {
    // The number from the text the edit is made on.
    const made = { id: '', name: '' };
    const done = writeText(
      (text) => {
        const timeline = parseSong(text).timeline;
        const n = newTrackNumber(timeline?.tracks ?? []);
        made.id = `a${n}`;
        made.name = t('arrange.track.newName', { n: String(n) });
        const line = trackLine({ id: made.id, name: made.name, kind: 'audio' });
        return addTrackLine(text, timeline, line);
      },
      () => t('arrange.edit.trackAdded', { name: made.name }),
    );
    if (done) {
      setSelected({ kind: 'track', id: made.id });
      focusAfter.current = { track: made.id };
    }
  };
  /** Adds a MIDI track that listens to the instrument chosen last. */
  const addMidiTrack = (device: string | null) => {
    const made = { id: '', name: '' };
    const done = writeText(
      (text) => {
        const timeline = parseSong(text).timeline;
        const n = newTrackNumber(timeline?.tracks ?? [], 'm');
        made.id = `m${n}`;
        made.name = t('arrange.track.newMidiName', { n: String(n) });
        const line = trackLine({
          id: made.id,
          name: made.name,
          kind: MIDI_KIND,
          sound: soundOfPort(device),
        });
        return addTrackLine(text, timeline, line);
      },
      () =>
        device === null
          ? t('arrange.edit.trackAdded', { name: made.name })
          : t('arrange.edit.midiTrackAdded', { name: made.name, device }),
    );
    if (!done) return;
    setSelected({ kind: 'track', id: made.id });
    focusAfter.current = { track: made.id };
    if (device !== null) {
      instruments
        .set(made.id, device)
        .catch((e: unknown) =>
          say(t('arrange.inspector.inputFailed', { error: String(e) })),
        );
    }
  };
  // Written as the view is once the ports were read (a take may have begun).
  const latest = useRef<{
    add: typeof addMidiTrack;
    songId: string | null;
    recording: boolean;
    text: string;
    measured: typeof measured;
  }>(null);
  useEffect(() => {
    latest.current = {
      add: addMidiTrack,
      songId,
      recording,
      text: read.text,
      measured,
    };
    return () => {
      latest.current = null;
    };
  });
  const startMidiTrack = async () => {
    const now = await instruments.read();
    // Only into the song it was asked for.
    if (latest.current?.songId !== songId) return;
    latest.current.add(
      now && portForNewTrack(now.ports, now.controls, now.kept),
    );
  };
  const [renaming, setRenaming] = useState<string | null>(null);
  // A take starting closes a rename (nothing is written while it runs).
  if (recording && renaming !== null) setRenaming(null);
  if (recording && adding) setAdding(false);
  /** Renames track `id` (nothing when the name, cleaned, is empty or the same). */
  const renameTrack = (id: string, name: string) => {
    const clean = cleanTrackName(name);
    const found = trackIn(read.text, id);
    if (!found || !clean || clean === found.track.name) return;
    writeText(
      (text) => {
        const now = trackIn(text, id);
        const line = now && renameTrackLine(now.track, clean);
        return now && line
          ? replaceLines(text, [[now.track.line, line]])
          : null;
      },
      t('arrange.edit.trackRenamed', { name: clean }),
    );
  };
  /** Writes the track's role (undefined = guessed from its name again). */
  const setTrackRole = (id: string, role: TrackRole | undefined) => {
    const found = trackIn(read.text, id);
    if (!found || found.track.role === role) return;
    writeText(
      (text) => {
        const now = trackIn(text, id);
        const line = now && setTrackRoleLine(now.track, role);
        return now && line
          ? replaceLines(text, [[now.track.line, line]])
          : null;
      },
      t('arrange.edit.trackRole', {
        name: found.track.name || id,
        role: t(ROLE_LABEL[role ?? guessRole(found.track.name)]),
      }),
    );
  };
  /** What a MIDI track sounds as. */
  const setTrackSound = (id: string, sound: MidiSound) => {
    const found = trackIn(read.text, id);
    if (!found || found.track.sound === sound) return;
    writeText(
      (text) => {
        const now = trackIn(text, id);
        const line = now && setTrackSoundLine(now.track, sound);
        return now && line
          ? replaceLines(text, [[now.track.line, line]])
          : null;
      },
      t('arrange.edit.trackSound', {
        name: found.track.name || id,
        sound: t(ROLE_LABEL[sound]),
      }),
    );
  };
  const [confirmTrack, setConfirmTrack] = useState<{
    track: TimelineTrack;
    clips: number;
  } | null>(null);
  /** Takes a track out with its clips (asks first when it has clips). */
  const deleteTrack = (track: TimelineTrack, asked = false) => {
    const timeline = read.song.timeline;
    const shared = timeline?.tracks.some(
      (x) => x !== track && x.id === track.id,
    );
    const clips = shared
      ? 0
      : (timeline?.clips.filter((c) => c.track === track.id).length ?? 0);
    if (clips > 0 && !asked) {
      setConfirmTrack({ track, clips });
      return;
    }
    setConfirmTrack(null);
    const done = writeText(
      (text) => {
        const now = parseSong(text).timeline;
        const same = now?.tracks.find((x) => x.line === track.line);
        return now && same ? removeTrackLines(text, now, same) : null;
      },
      t('arrange.edit.trackDeleted', { name: track.name || track.id }),
    );
    if (done) {
      setSelected(null);
      focusAfter.current = { find: '[data-testid="arrange-add-track"]' };
    }
  };
  /** Puts track `id` before `before` (null = last). */
  const moveTrack = (id: string, before: string | null) => {
    const order = model.tracks.map((x) => x.id);
    const from = order.indexOf(id);
    if (from < 0 || before === id || order[from + 1] === (before ?? undefined))
      return false;
    const want = order.filter((x) => x !== id);
    const place = before === null ? want.length : want.indexOf(before);
    want.splice(place, 0, id);
    const track = model.tracks[from];
    let blocked = false;
    const done = edit((text) => {
      const now = trackIn(text, id);
      if (!now) return null;
      // Only among the tracks in use: other lines stay where they are.
      const used = now.timeline.tracks.filter(
        (x) => !x.duplicate && isClipTrack(x),
      );
      const target = before === null ? null : used.find((x) => x.id === before);
      if (target === undefined) return null;
      const next = moveTrackLine(text, used, now.track, target);
      if (next === null) return null;
      // A track put after a line with its own id would give way to it: the
      // tracks in use must be the same lines, in the new order.
      const lineOf = new Map(used.map((x) => [x.id, x.line]));
      const after = (parseSong(next).timeline?.tracks ?? [])
        .filter((x) => !x.duplicate && isClipTrack(x))
        .map((x) => x.line);
      if (after.join('\n') !== want.map((x) => lineOf.get(x)).join('\n')) {
        blocked = true;
        return null;
      }
      return next;
    });
    if (done === null) {
      if (blocked) say(t('arrange.edit.trackNotMoved'));
      else failed();
      return false;
    }
    setUndo(null);
    say(
      t('arrange.edit.trackMoved', {
        name: track.name || track.id,
        n: String(place + 1),
      }),
    );
    return true;
  };
  const stepTrack = (id: string, dir: -1 | 1) => {
    const order = model.tracks.map((x) => x.id);
    const i = order.indexOf(id);
    const before = dir < 0 ? order[i - 1] : (order[i + 2] ?? null);
    if (before === undefined || (dir > 0 && i === order.length - 1)) return;
    const mine = dir < 0 ? 'arrange-track-up' : 'arrange-track-down';
    const other = dir < 0 ? 'arrange-track-down' : 'arrange-track-up';
    if (moveTrack(id, before)) {
      focusAfter.current = {
        find: `[data-testid="${mine}"]`,
        or: `[data-testid="${other}"]`,
      };
    }
  };

  /** A track's name as written ('' when it has none). */
  const trackNameOf = (id: string) =>
    model.tracks.find((x) => x.id === id)?.name ?? '';

  // Dragging a track's name up or down reorders the tracks.
  const [rowDrag, setRowDrag] = useState<RowDrag | null>(null);
  const rowDragRef = useRef<RowDrag | null>(null);
  const dropping = (() => {
    if (!rowDrag?.moved) return false;
    const order = model.tracks.map((x) => x.id);
    const from = order.indexOf(rowDrag.id);
    return (
      rowDrag.before !== rowDrag.id &&
      order[from + 1] !== (rowDrag.before ?? undefined)
    );
  })();
  const onHeadPointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    id: string,
  ) => {
    if (e.button !== 0 || recording) return;
    rowDragRef.current = { id, y0: e.clientY, moved: false, before: id };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onHeadPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const d = rowDragRef.current;
    if (!d || (!d.moved && Math.abs(e.clientY - d.y0) < DRAG_PX)) return;
    const row = document
      .elementsFromPoint?.(e.clientX, e.clientY)
      .map((el) => el.closest<HTMLElement>('[data-track-row]'))
      .find(Boolean);
    let before = d.before;
    if (row) {
      const id = row.dataset.trackRow!;
      const r = row.getBoundingClientRect();
      const order = model.tracks.map((x) => x.id);
      before =
        e.clientY < r.top + r.height / 2
          ? id
          : (order[order.indexOf(id) + 1] ?? null);
    }
    const next = { ...d, moved: true, before };
    rowDragRef.current = next;
    setRowDrag(next);
  };
  const onHeadPointerUp = () => {
    const d = rowDragRef.current;
    rowDragRef.current = null;
    setRowDrag(null);
    if (d?.moved && moveTrack(d.id, d.before)) {
      focusAfter.current = { track: d.id };
    }
  };
  const onHeadPointerCancel = () => {
    rowDragRef.current = null;
    setRowDrag(null);
  };

  const onClipKey = (e: KeyboardEvent<HTMLButtonElement>, c: ArrangeClip) => {
    if (e.metaKey || e.nativeEvent.isComposing) return;
    const arrow = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
    if (e.altKey) {
      if (!arrow || e.ctrlKey || e.shiftKey) return;
      // Alt + ← is 「戻る」 in a browser, while recording too.
      e.preventDefault();
      if (recording) return;
      const place = placeOfTick(read.engine, c.tick);
      const beat =
        tickOf(read.engine, { ...place, beat: place.beat + 1 }) -
        tickOf(read.engine, place);
      const by = Math.max(1, Math.round(beat * FINE_STEP));
      const to = c.tick + (e.key === 'ArrowLeft' ? -by : by);
      writeShape(
        c,
        movedShape(c, read.engine, to, c.place.clip.track, true),
        false,
      );
      return;
    }
    if (e.ctrlKey) {
      if ((e.key !== 'd' && e.key !== 'D') || e.shiftKey) return;
      // A browser's bookmark.
      e.preventDefault();
      if (!recording && !e.repeat) duplicate(c.place.clip.id);
      return;
    }
    if (recording) return;
    if (arrow) {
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
    } else if ((e.key === 's' || e.key === 'S') && !e.shiftKey) {
      e.preventDefault();
      if (!e.repeat) split(c.place.clip.id);
    } else if ((e.key === 'f' || e.key === 'F') && !c.midi) {
      e.preventDefault();
      setSelected({ kind: 'clip', id: c.place.clip.id });
      focusFade(c.place.clip.id, e.shiftKey ? 'out' : 'in');
    } else if ((e.key === 'r' || e.key === 'R') && e.shiftKey && !c.midi) {
      e.preventDefault();
      if (!e.repeat) reverse(c.place.clip.id);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteClip(c.place.clip);
    }
  };

  // Dragging: the body moves the clip (to another track's row too), the
  // ends trim it. Nothing is written until the pointer is let go.
  /** The button went down without Ctrl: letting go with it cuts nothing. */
  const pressedPlain = useRef(false);
  const onClipPointerDown = (
    e: PointerEvent<HTMLButtonElement>,
    c: ArrangeClip,
  ) => {
    // Ctrl + click cuts (`onClipClick`).
    if (e.button === 0) pressedPlain.current = !e.ctrlKey;
    if (e.button !== 0 || recording || e.ctrlKey) return;
    setCut(null);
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
      fine: false,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  /** Alt was held for a drag or a cut. */
  const altUsed = useRef(false);
  /** Where a cut goes with the pointer at `x` (in the window) over the clip. */
  const cutTick = (el: HTMLElement, x: number, fine: boolean) => {
    const lane = el.parentElement?.getBoundingClientRect().left ?? 0;
    const at = tickOfX(x - lane, zoom);
    return fine ? Math.round(at) : snapTick(read.engine, at);
  };
  /** The pointer is at `p` over the clip, with these keys held. */
  const pointAt = (
    c: ArrangeClip,
    p: { el: HTMLElement; x: number; y: number },
    ctrl: boolean,
    alt: boolean,
  ) => {
    const d = dragRef.current;
    if (alt && (d || ctrl)) altUsed.current = true;
    if (!d) {
      const at = ctrl && !recording ? cutTick(p.el, p.x, alt) : null;
      const next =
        at !== null && splitClip(c, read.engine, at, NO_IDS)
          ? { id: c.place.clip.id, tick: at, fine: alt }
          : null;
      if (
        next?.id !== cut?.id ||
        next?.tick !== cut?.tick ||
        next?.fine !== cut?.fine
      )
        setCut(next);
      return;
    }
    if (d.id !== c.place.clip.id) return;
    const dx = p.x - d.x0;
    if (!d.moved && Math.abs(dx) < DRAG_PX && Math.abs(p.y - d.y0) < DRAG_PX) {
      return;
    }
    const ticks = (dx / zoom) * TICKS_PER_QUARTER;
    let { shape, dy } = d;
    if (d.mode === 'move') {
      // The row under the pointer, not the dragged clip itself (drawn
      // over that row once it is there).
      const self = p.el;
      const under = document
        .elementsFromPoint?.(p.x, p.y)
        .find((el) => !self.contains(el))
        ?.closest<HTMLElement>('[data-track-id]');
      // Only onto a track of its kind: else it stays where it was last.
      const lane =
        under && isMidi(under.dataset.trackId!) === Boolean(c.midi)
          ? under
          : undefined;
      const own = self.parentElement;
      const track = lane?.dataset.trackId ?? shape.track;
      if (lane && own) {
        dy = lane.getBoundingClientRect().top - own.getBoundingClientRect().top;
      }
      shape = movedShape(c, read.engine, c.tick + ticks, track, alt);
    } else {
      const entry = peaks.get(c.place.clip.blob);
      shape = trimmedShape(
        c,
        read.engine,
        d.mode,
        (d.mode === 'start' ? c.tick : c.tick + c.ticks) + ticks,
        // A MIDI clip may be longer than its notes: silence.
        c.midi ? Infinity : entry?.state === 'ready' ? entry.frames : undefined,
        alt,
      );
    }
    const next = { ...d, moved: true, shape, dy, fine: alt };
    dragRef.current = next;
    setDrag(next);
  };
  const onClipPointerMove = (
    e: PointerEvent<HTMLButtonElement>,
    c: ArrangeClip,
  ) => {
    const p = { el: e.currentTarget, x: e.clientX, y: e.clientY };
    pointer.current = { ...p, id: c.place.clip.id };
    pointAt(c, p, e.ctrlKey, e.altKey);
  };
  const onClipPointerLeave = () => {
    if (dragRef.current) return;
    pointer.current = null;
    setCut(null);
  };
  // Ctrl or Alt pressed or let go of with the pointer still.
  const keysHeld = useRef<(e: globalThis.KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keysHeld.current = (e) => {
      const p = pointer.current;
      // Alt alone goes to a window's menu, also when it is let go of after
      // the drag or the cut it was held for.
      if (e.key === 'Alt') {
        if (p && (dragRef.current || e.ctrlKey)) altUsed.current = true;
        if (altUsed.current) e.preventDefault();
        if (e.type === 'keyup') altUsed.current = false;
      }
      if (!p || (e.key !== 'Alt' && e.key !== 'Control')) return;
      const c = model.tracks
        .flatMap((tr) => tr.clips)
        .find((x) => x.place.clip.id === p.id);
      if (c && p.el.isConnected) pointAt(c, p, e.ctrlKey, e.altKey);
    };
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => keysHeld.current(e);
    const away = () => {
      pointer.current = null;
      altUsed.current = false;
      setCut(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', away);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', away);
    };
  }, []);
  const onClipClick = (e: MouseEvent<HTMLButtonElement>, c: ArrangeClip) => {
    const { id } = c.place.clip;
    // By the pointer only: Ctrl + Enter points nowhere.
    if (e.ctrlKey && e.detail > 0 && !pressedPlain.current) {
      setCut(null);
      split(id, cutTick(e.currentTarget, e.clientX, e.altKey));
      return;
    }
    setSelected({ kind: 'clip', id });
  };
  const onClipMenu = (e: MouseEvent<HTMLButtonElement>, c: ArrangeClip) => {
    e.preventDefault();
    const { id } = c.place.clip;
    const r = e.currentTarget.getBoundingClientRect();
    setSelected({ kind: 'clip', id });
    setCut(null);
    setMenu(
      e.button === 2
        ? {
            id,
            x: e.clientX,
            y: e.clientY,
            tick: cutTick(e.currentTarget, e.clientX, e.altKey),
          }
        : // Shift+F10 or the menu key.
          { id, x: r.left, y: r.bottom + 2 },
    );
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
    pointer.current = null;
    dragRef.current = null;
    setDrag(null);
  };

  // --- Audio files (D12) ---------------------------------------------------

  const importer = imports?.importer ?? null;
  const importCommands = imports?.commands ?? null;
  const importState = imports?.state ?? null;
  const unnamedTrack = t('arrange.kind.audio');
  const [hover, setHover] = useState<Hover | null>(null);
  const [picking, setPicking] = useState(false);
  /** Why files cannot go to `track` now; `tracks` = the new ones they need. */
  const refusalOf = (
    files: readonly string[],
    track: string | null,
    folder: boolean,
    tracks: number | null = null,
  ): ImportRefusal | null => {
    if (recording) return { kind: 'recording' };
    if (folder) return { kind: 'folder' };
    if (importState?.job) return { kind: 'busy' };
    const limit = limitFor(files, track, tracks);
    return limit && { kind: 'limit', limit };
  };
  const limitFor = (
    files: readonly string[],
    track: string | null,
    tracks: number | null,
  ) =>
    importLimit(
      read.song,
      track === null ? (tracks ?? files.length) : 0,
      files.filter((name) => !isMidiFile(name)).length,
    );
  /** Where files let go at `at` would go; null = not over the timeline. */
  const targetAt = (at: DropPlace, files: readonly string[]) => {
    const el = scroller.current;
    if (!el) return null;
    const ratio = window.devicePixelRatio || 1;
    const x = at.x / ratio;
    const y = at.y / ratio;
    const r = el.getBoundingClientRect();
    if (x < r.left || x >= r.right || y < r.top || y >= r.bottom) return null;
    // Over the heads (they stay when scrolled): what shows beside them.
    const under = tickOfX(
      Math.max(0, x - r.left - HEAD_PX) + el.scrollLeft,
      zoom,
    );
    const tick = (at.alt ? snapTick : snapBar)(read.engine, under);
    const row =
      files.length === 1 && !isMidiFile(files[0])
        ? document
            .elementsFromPoint?.(x, y)
            .map((e) => e.closest<HTMLElement>('[data-track-row]'))
            .find(Boolean)
        : undefined;
    const over = row?.dataset.trackRow;
    return {
      // Audio does not go onto a MIDI track: a new one.
      track: over === undefined || isMidi(over) ? null : over,
      place: placeOfTick(read.engine, tick),
      tick,
    };
  };
  const onDrops = ({ drag: over, dropped }: ImportDrops) => {
    if (dropped) {
      const { batch, folder } = dropped;
      const files = batch.files.map((f) => f.name);
      const target = targetAt(dropped, files);
      if (!target || refusalOf(files, target.track, folder) !== null)
        importer?.refuse(batch, null);
      else
        void importer?.begin(batch, {
          track: target.track,
          place: target.place,
        });
    }
    if (!over) {
      setHover(null);
      return;
    }
    const target = targetAt(over, over.files);
    const ratio = window.devicePixelRatio || 1;
    setHover({
      x: over.x / ratio,
      y: over.y / ratio,
      alt: over.alt,
      files: over.files,
      target,
      refusal: refusalOf(
        over.files,
        target?.track ?? null,
        over.folder,
        over.tracks,
      ),
    });
  };
  const onDropsRef = useRef(onDrops);
  useEffect(() => {
    onDropsRef.current = onDrops;
  });
  useEffect(
    () =>
      importCommands
        ? listenDrops(importCommands, (news) => onDropsRef.current(news))
        : undefined,
    [importCommands],
  );

  const cannotPick = recording || picking || Boolean(importState?.job);
  /** 「音声ファイルを読み込む…」: at the beat the playhead is in. */
  const pickFiles = async () => {
    if (!importer || !importCommands || cannotPick) return;
    const place = placeOfTick(read.engine, tick);
    const chosen =
      selected?.kind === 'track' && !isMidi(selected.id) ? selected.id : null;
    setPicking(true);
    try {
      const batch = await importCommands.pick();
      if (!batch || batch.files.length === 0) return;
      const names = batch.files.map((f) => f.name);
      const track = names.length === 1 && !isMidiFile(names[0]) ? chosen : null;
      const limit = limitFor(names, track, null);
      if (
        batch.files.some((f) => f.state === 'failed' && f.reason === 'folder')
      )
        importer.refuse(batch, { kind: 'folder' });
      else if (limit) importer.refuse(batch, { kind: 'limit', limit });
      else void importer.begin(batch, { track, place });
    } catch (e) {
      importer.notify({ kind: 'failed', error: String(e) });
    } finally {
      setPicking(false);
    }
  };
  const pickRef = useRef(pickFiles);
  useEffect(() => {
    pickRef.current = pickFiles;
  });
  const canImport = importer !== null;
  useEffect(() => {
    if (!canImport) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.code !== 'KeyI' || !e.ctrlKey || !e.shiftKey || e.altKey) return;
      if (e.metaKey || e.repeat || typedElsewhere(e)) return;
      e.preventDefault();
      void pickRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [canImport]);

  // The band's words are said when they change (the reading's count only at
  // its beginning).
  const importSaid =
    importState?.job?.shown && importState.job.phase !== 'recording'
      ? t('arrange.import.reading', {
          count: String(importState.job.files.length),
        })
      : importState && importWords(importState, t);
  const [importHeard, setImportHeard] = useState(importSaid);
  if (importHeard !== importSaid) {
    setImportHeard(importSaid);
    if (importSaid) say(importSaid);
  }
  // 「N つ読み込みました」 goes by itself, not while its button has the focus.
  const importDone =
    importState !== null &&
    !importState.job &&
    !importState.notice &&
    !importState.open &&
    importState.rows.length > 0 &&
    importState.rows.every((r) => r.state === 'placed' || r.state === 'failed');
  useEffect(() => {
    if (!importDone || !importer) return;
    const timer = setInterval(() => {
      const band = root.current?.querySelector('[data-testid="import-band"]');
      if (!band?.contains(document.activeElement) && !band?.matches(':hover'))
        importer.dismiss();
    }, IMPORTED_MS);
    return () => clearInterval(timer);
  }, [importDone, importer]);

  // What a recording did, until the text is another; said once.
  const takenShown = !recording && taken?.after === read.text ? taken : null;
  const [takenHeard, setTakenHeard] = useState(taken);
  if (takenShown && takenHeard !== takenShown) {
    setTakenHeard(takenShown);
    say(takenWords(takenShown, t));
  }

  const toImportButton = () => {
    focusAfter.current = {
      find: '[data-testid="arrange-import"]',
      or: '[data-testid="arrange-add-track"]',
    };
  };
  const answerImport = (key: string, put: boolean) => {
    // Its buttons go: the list's own, or the band's.
    focusAfter.current = {
      find: '[data-testid="import-results-close"]',
      or: '[data-testid="arrange-import"]',
    };
    void importer?.answer(key, put);
  };
  const retimeImport = async (key: string, as: 'beats' | 'seconds') => {
    if (!importer) return;
    if (await importer.retime(key, as))
      say(
        t(
          as === 'beats'
            ? 'arrange.import.midi.asBeats'
            : 'arrange.import.midi.asSeconds',
        ),
      );
    else failed();
  };
  const undoImport = () => {
    toImportButton();
    if (importer?.undo()) say(t('arrange.import.undone'));
    else failed();
  };
  const closeImport = () => {
    if (importState?.notice) {
      toImportButton();
      importer?.dismiss();
      return;
    }
    focusAfter.current = {
      find: '[data-testid="import-open"]',
      or: '[data-testid="arrange-import"]',
    };
    importer?.setOpen(false);
  };

  const ghosts = importState ? importGhosts(importState, t) : [];
  const ghostTick = (ghost: Ghost) => tickOf(read.engine, ghost.place);
  const ghostTicks = (ghost: Ghost) => {
    if (ghost.ticks) return ghost.ticks;
    if (ghost.frames)
      return framesToTicks(
        ghost.frames.frames,
        ghost.frames.rate,
        read.engine.tempo,
      );
    const { bar, beat } = ghost.place;
    return (
      tickOf(read.engine, { bar: bar + GHOST_BARS, beat }) - ghostTick(ghost)
    );
  };
  const giveUp = ({ giveUp: what }: Ghost) => {
    if (!what) return;
    if ('row' in what) {
      answerImport(what.row, false);
      return;
    }
    toImportButton();
    void importer?.cancel(what.file);
  };
  const ghostClip = (ghost: Ghost) => (
    <GhostClip
      key={ghost.key}
      ghost={ghost}
      left={xOfTick(ghostTick(ghost), zoom)}
      width={xOfTick(ghostTicks(ghost), zoom)}
      onGiveUp={() => giveUp(ghost)}
    />
  );
  const hasTrack = (id: string | null) => model.tracks.some((x) => x.id === id);
  const newRows = ghosts.filter((g) => !hasTrack(g.track));
  const hoverAt = hover && !hover.refusal ? hover.target : null;
  const hoverNew = hoverAt?.track === null ? hover!.files : [];
  // Named as they will be: the tracks there are, then the ones not written.
  const newNames = newTrackNames(
    [
      ...newRows.map((g) => g.name),
      ...sortByName(hoverNew.map((name) => ({ name }))).map((f) => f.name),
    ],
    (read.song.timeline?.tracks ?? []).map((x) => x.name),
    unnamedTrack,
  );
  const hoverPlace = () => {
    if (!hover || !hoverAt) return undefined;
    const { bar, beat } = hoverAt.place;
    const words = {
      bar: String(bar),
      beat: String(beat),
      count: String(hover.files.length),
      track: hoverAt.track === null ? '' : trackName(hoverAt.track),
    };
    const place = hover.alt
      ? t('arrange.import.at.beat', words)
      : t('arrange.import.at.bar', words);
    return {
      name: hoverName(hover.files),
      place:
        hoverAt.track !== null
          ? t('arrange.import.at.track', { ...words, place })
          : hover.files.length > 1
            ? t('arrange.import.at.newTracks', { ...words, place })
            : t('arrange.import.at.newTrack', { place }),
    };
  };
  const hoverName = (files: readonly string[]) =>
    files.length === 1
      ? files[0]
      : t('arrange.import.files', { count: String(files.length) });
  const hoverNote = () => {
    if (!hover) return '';
    if (hover.files.length > 1) return t('arrange.import.tag.many');
    if (hover.alt) return t('arrange.import.tag.beat');
    return hoverAt?.track === null
      ? t('arrange.import.tag.newTrack')
      : t('arrange.import.tag.alt');
  };
  const width = Math.max(
    songWidthPx,
    ...ghosts.map(
      (g) => Math.ceil(xOfTick(ghostTick(g) + ghostTicks(g), zoom)) + TAIL_PX,
    ),
  );

  const rowHead = (
    key: RowKey,
    name: string,
    kind: ReactNode,
    muted: boolean,
    onMute: () => void,
    isSelected: boolean,
    onSelect: () => void,
    tone: string,
    /** A track: its name can be dragged and renamed. */
    trackId?: string,
  ) => (
    <div className={`${styles.head} ${styles[tone] ?? ''}`}>
      {trackId !== undefined && renaming === trackId ? (
        <input
          className={styles.rename}
          aria-label={t('arrange.track.rename', { name })}
          defaultValue={trackNameOf(trackId)}
          ref={(el) => {
            if (el && !el.dataset.ready) {
              el.dataset.ready = '1';
              el.focus();
              el.select();
            }
          }}
          onBlur={(e) => {
            setRenaming(null);
            renameTrack(trackId, e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            // Enter / Esc that end a conversion stay with the IME.
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              focusAfter.current = { track: trackId };
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.currentTarget.value = trackNameOf(trackId);
              focusAfter.current = { track: trackId };
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        <button
          type="button"
          className={styles.name}
          aria-pressed={isSelected}
          onClick={onSelect}
          {...(trackId !== undefined
            ? {
                onDoubleClick: () => {
                  if (!recording) setRenaming(trackId);
                },
                onPointerDown: (e: PointerEvent<HTMLButtonElement>) =>
                  onHeadPointerDown(e, trackId),
                onPointerMove: onHeadPointerMove,
                onPointerUp: onHeadPointerUp,
                onPointerCancel: onHeadPointerCancel,
              }
            : {})}
        >
          <span className={styles.nameText}>
            {trackId !== undefined ? (
              <TrackIcon midi={tone === MIDI_KIND} />
            ) : null}
            {name}
          </span>
          <span className={styles.kind}>{kind}</span>
        </button>
      )}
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
      {trackId !== undefined ? (
        <button
          type="button"
          className={styles.r}
          aria-pressed={armed.includes(trackId)}
          aria-label={t('arrange.arm', { name })}
          disabled={recording}
          onClick={() => arm(trackId, name)}
          data-testid={`arrange-arm-${trackId}`}
        >
          R
        </button>
      ) : (
        <span className={styles.rSpace} aria-hidden="true" />
      )}
    </div>
  );

  const midiKind = (id: string): ReactNode => {
    const { now } = instruments;
    if (!now) return t('arrange.kind.midi');
    const device = instruments.deviceOf(id);
    if (device === null) return t('arrange.kind.midiNoInput');
    if (now.ports.includes(device))
      return t('arrange.kind.midiInput', { device });
    return (
      <>
        {t('arrange.kind.midi')} ·{' '}
        <span className={styles.away}>{t('arrange.kind.midiAway')}</span>
      </>
    );
  };

  const notesNote = (entry: NotesEntry | undefined): string =>
    entry?.state === 'ready'
      ? ''
      : entry?.state === 'failed'
        ? t('arrange.clip.midiFailed')
        : entry?.state === 'waiting'
          ? t('arrange.clip.midiWaiting')
          : engine
            ? t('arrange.clip.midiReading')
            : '';

  const clipNote = (entry: PeaksEntry | undefined): string =>
    !engine || !running
      ? t('arrange.clip.noEngine')
      : entry?.state === 'failed'
        ? t('arrange.clip.failed')
        : entry?.state === 'waiting'
          ? t('arrange.clip.waiting')
          : t('arrange.clip.reading');

  /** 「midi-9 · 3 周目 · 消音」, with what is wrong with it. */
  const clipTitle = ({ midi, place: { clip, check } }: ArrangeClip) => {
    const written = midi ? notesOf(clip) : undefined;
    const words = [
      clip.id,
      clip.pass !== undefined &&
        t('arrange.takes.pass', { pass: String(clip.pass) }),
      clip.mute && t('arrange.clip.muted'),
      midi && notesNote(written),
    ];
    const mark = check ? '⚠ ' : '';
    const failed = written?.state === 'failed' ? '! ' : '';
    return `${mark}${failed}${words.filter(Boolean).join(' · ')}`;
  };
  const takePicker = (group: TakeGroup) => {
    const { top } = group;
    const { clip } = top.place;
    if (drag?.id === clip.id && drag.moved) return null;
    return (
      <TakePicker
        key={`takes-${clip.id}`}
        group={group}
        label={clipTitle(top)}
        left={xOfTick(top.tick, zoom)}
        width={Math.max(6, xOfTick(top.ticks, zoom))}
        disabled={recording}
        onChoose={pickTake}
      />
    );
  };
  /** How long `frames` of the clip's file are drawn. */
  const framesPx = (c: ArrangeClip, frames: number) =>
    xOfTick(framesToTicks(frames, c.rate, read.engine.tempo), zoom);
  /** The end's own fade as it is drawn: the one dragged, else the written one. */
  const drawnFade = (
    c: ArrangeClip,
    side: FadeSide,
    /** The clip's width: it may be being trimmed. */
    width = Infinity,
  ): DrawnFade | null => {
    if (c.midi) return null;
    const { clip } = c.place;
    const edge = edgeAt(clip, side, fades);
    if (fadeDrag?.id === clip.id && fadeDrag.side === side) {
      const { curve } = fadeNow(c, side);
      return fadeDrag.frames > 0
        ? { px: Math.min(width, framesPx(c, fadeDrag.frames)), curve }
        : null;
    }
    return edge.kind === 'written' && edge.frames > 0
      ? {
          px: Math.min(width, framesPx(c, edge.frames)),
          curve: edge.curve,
        }
      : null;
  };
  /** Why an overlap of the clip has no crossfade. */
  const cannotFade = (c: ArrangeClip): string => {
    const { id } = c.place.clip;
    const bad = fades.overlaps.find(
      (o) => o.state !== 'cross' && (o.first === id || o.second === id),
    );
    return bad
      ? t(
          bad.state === 'inside'
            ? 'arrange.overlap.inside'
            : 'arrange.overlap.many',
        )
      : '';
  };
  const fadeHandle = (
    c: ArrangeClip,
    side: FadeSide,
    left: number,
    width: number,
    chosen: boolean,
  ) => {
    const { id } = c.place.clip;
    const drawn = drawnFade(c, side, width);
    const edge = edgeAt(c.place.clip, side, fades);
    const { frames, curve } = fadeNow(c, side);
    const ms = msOf(c, frames);
    const toFrames = (px: number) =>
      clampFade(
        c,
        side,
        ticksToFrames(
          tickOfX(Math.max(0, px), zoom),
          c.rate,
          read.engine.tempo,
        ),
      );
    return (
      <FadeHandle
        key={`${id}-${side}`}
        clip={id}
        side={side}
        left={left}
        width={width}
        px={drawn?.px ?? 0}
        set={drawn !== null}
        chosen={chosen}
        ms={ms}
        maxMs={msOf(c, longestFade(c.place.clip, side))}
        valueText={
          edge.kind === 'written'
            ? frames === 0
              ? t('arrange.fade.off')
              : t('arrange.fade.value', {
                  ms: String(ms),
                  curve: t(CURVE_KEYS[curve]),
                })
            : t('arrange.fade.auto')
        }
        onDrag={(px) => {
          if (px === null || recording) setFadeDrag(null);
          else setFadeDrag({ id, side, frames: toFrames(px) });
        }}
        onDrop={(px) => {
          setFadeDrag(null);
          if (!recording) setFadeLength(c, side, toFrames(px));
        }}
        onKey={(e) => onFadeKey(e, c, side)}
        onMenu={(at) => {
          setSelected({ kind: 'clip', id });
          setMenu({ id, ...at, fade: side });
        }}
      />
    );
  };
  /**
   * `clips` of one track where two sound at once. What cannot fade is drawn
   * once where several of them lie over each other.
   */
  const overlapMarks = (clips: readonly ArrangeClip[]) => {
    const at = new Map(clips.map((c, i) => [c.place.clip.id, { c, i }]));
    let hatched = -Infinity;
    return fades.overlaps.map((o) => {
      const first = at.get(o.first);
      const second = at.get(o.second);
      if (!first || !second) return null;
      if (drag?.moved && (drag.id === o.first || drag.id === o.second))
        return null;
      const from = o.state === 'cross' ? o.from : Math.max(o.from, hatched);
      if (o.state !== 'cross') {
        if (o.to <= hatched) return null;
        hatched = o.to;
      }
      const left = xOfTick(from, zoom);
      const end = (c: ArrangeClip, side: FadeSide) => {
        const edge: ClipEdge = edgeAt(c.place.clip, side, fades);
        return {
          edge,
          px: 'frames' in edge ? framesPx(c, edge.frames) : 0,
        };
      };
      // The chosen one is in front, else the later line's.
      const front =
        selected?.kind === 'clip' &&
        (selected.id === o.first || selected.id === o.second)
          ? selected.id
          : first.i > second.i
            ? o.first
            : o.second;
      return (
        <OverlapMark
          key={`${o.first} ${o.second}`}
          overlap={o}
          left={left}
          width={Math.max(2, xOfTick(o.to, zoom) - left)}
          out={end(first.c, 'out')}
          into={end(second.c, 'in')}
          hidden={front === o.first ? o.second : o.first}
          onChoose={(id) => {
            setSelected({ kind: 'clip', id });
            focusAfter.current = { clip: id };
          }}
        />
      );
    });
  };
  const clipButton = (c: ArrangeClip, sound?: MidiSound) => {
    const { clip } = c.place;
    const written = c.midi ? notesOf(clip) : undefined;
    const midiState = c.midi ? notesNote(written) : '';
    const place =
      formatBarBeat(clip.bar ?? c.place.atBar ?? { bar: 1, beat: 1 }) +
      offWords(c.tick);
    const dragged = drag?.id === clip.id && drag.moved ? drag : null;
    const shape = dragged?.shape ?? shapeOf(c);
    const left = xOfTick(shape.tick, zoom);
    const w = Math.max(6, xOfTick(shape.ticks, zoom));
    const entry = peaks.get(clip.blob);
    const cols = Math.min(2000, Math.max(1, Math.round(w)));
    const isSelected = selected?.kind === 'clip' && selected.id === clip.id;
    const before = fades.overlaps.find(
      (o) => o.state === 'cross' && o.second === clip.id,
    );
    const nameAfter =
      before && !(drag?.moved && [before.first, clip.id].includes(drag.id))
        ? xOfTick(before.to - before.from, zoom)
        : 0;
    const off = offBeat(read.engine, shape.tick) !== undefined;
    const start = drawnFade(c, 'in', w);
    const end = drawnFade(c, 'out', w);
    // The name begins after the fade, or what lies over the clip there.
    const nameFrom = Math.max(start ? start.px + 4 : 0, nameAfter);
    const reason = c.midi ? '' : cannotFade(c);
    const button = (
      <button
        key={clip.id}
        type="button"
        className={`${styles.clip} ${clip.mute ? styles.clipMuted : ''} ${
          c.place.check ? styles.clipCheck : ''
        } ${off ? styles.clipOff : ''} ${dragged ? styles.clipDragged : ''} ${
          clip.reverse && !c.midi ? styles.clipReverse : ''
        } ${
          sound
            ? `${styles.midiClip} ${styles[sound]} ${
                written?.state === 'failed'
                  ? styles.midiFailed
                  : written?.state === 'waiting'
                    ? styles.midiWaiting
                    : ''
              }`
            : ''
        }`}
        style={{
          left,
          width: w,
          ...(dragged?.dy ? { transform: `translateY(${dragged.dy}px)` } : {}),
        }}
        aria-pressed={isSelected}
        aria-keyshortcuts={`ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Alt+ArrowLeft Alt+ArrowRight S Control+D M Delete${
          c.midi ? '' : ' F Shift+F Shift+R'
        }`}
        aria-haspopup="menu"
        onKeyDown={(e) => onClipKey(e, c)}
        onPointerDown={(e) => onClipPointerDown(e, c)}
        onPointerMove={(e) => onClipPointerMove(e, c)}
        onPointerUp={() => onClipPointerUp(c)}
        onPointerCancel={onClipPointerCancel}
        onPointerLeave={onClipPointerLeave}
        onContextMenu={(e) => onClipMenu(e, c)}
        aria-label={[
          c.midi
            ? t('arrange.clip.midiLabel', {
                clip: clip.id,
                place,
                length: musicalLength(read.engine, c.tick, c.ticks, t),
              })
            : t('arrange.clip.label', {
                clip: clip.id,
                place,
                seconds: ((clip.len ?? 0) / c.rate).toFixed(1),
              }),
          c.place.check ? t('arrange.clip.check') : '',
          clip.pass === undefined
            ? ''
            : t('arrange.takes.pass', { pass: String(clip.pass) }),
          clip.mute ? t('arrange.clip.muted') : '',
          seams.has(clip.id) ? t('arrange.clip.seam') : '',
          clip.reverse && !c.midi ? t('arrange.clip.reversed') : '',
          reason,
          midiState,
        ]
          .filter(Boolean)
          .join('、')}
        title={
          c.place.check
            ? t('arrange.clip.check')
            : reason || (off ? t('arrange.clip.off') : undefined)
        }
        onClick={(e) => onClipClick(e, c)}
        onDoubleClick={c.midi && midiEditor ? () => openRoll(clip) : undefined}
        data-clip={clip.id}
        data-testid={`clip-${clip.id}`}
      >
        <span
          className={styles.clipName}
          // Only as far as some of it still shows.
          style={
            nameFrom > 0 && nameFrom < w - 24
              ? { marginLeft: nameFrom }
              : undefined
          }
        >
          {clipTitle(c)}
          {clip.reverse && !c.midi ? (
            <span className={styles.reverseTag}>
              {t('arrange.clip.reverse')}
            </span>
          ) : null}
        </span>
        {c.midi ? (
          written?.state === 'ready' ? (
            <ClipNotes
              notes={written.notes}
              from={shape.in}
              len={shape.len}
              zoom={zoom}
              dots={sound === 'drums'}
              testId={`notes-${clip.id}`}
            />
          ) : null
        ) : entry?.state === 'ready' ? (
          <svg
            className={`${styles.wave} ${clip.reverse ? styles.waveReverse : ''}`}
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
        <FadeShade
          width={w}
          start={start}
          end={end}
          testId={`fades-${clip.id}`}
        />
        <span
          className={styles.edgeStart}
          data-edge="start"
          aria-hidden="true"
        />
        <span className={styles.edgeEnd} data-edge="end" aria-hidden="true" />
      </button>
    );
    if (c.midi) return button;
    return (
      <Fragment key={clip.id}>
        {button}
        {dragged
          ? null
          : (['in', 'out'] as const).map((side) =>
              fadeHandle(c, side, left, w, isSelected),
            )}
      </Fragment>
    );
  };

  /** The thin double line where a clip goes on from the one before it. */
  const seamMark = (c: ArrangeClip) =>
    seams.has(c.place.clip.id) && !drag?.moved ? (
      <span
        key={`seam-${c.place.clip.id}`}
        className={styles.seam}
        style={{ left: xOfTick(c.tick, zoom) }}
        aria-hidden="true"
        data-testid={`seam-${c.place.clip.id}`}
      />
    ) : null;
  /** Where a fine drag puts the end that is held. */
  const fineTick =
    drag?.moved && drag.fine
      ? drag.shape.tick + (drag.mode === 'end' ? drag.shape.ticks : 0)
      : null;
  /** On the track's row: the place of a cut, or of a fine drag. */
  const placeMark = (track: string, clips: readonly ArrangeClip[]) => {
    if (cut && clips.some((c) => c.place.clip.id === cut.id))
      return (
        <PlaceMark x={xOfTick(cut.tick, zoom)} cut fine={cut.fine}>
          {t('arrange.split.tag', {
            place: placeText(read.engine, cut.tick, t),
          })}
        </PlaceMark>
      );
    if (fineTick === null || drag?.shape.track !== track) return null;
    return (
      <PlaceMark x={xOfTick(fineTick, zoom)} fine>
        {t('arrange.fine.tag', { place: placeText(read.engine, fineTick, t) })}
      </PlaceMark>
    );
  };
  const clipOf = (id: string) =>
    model.tracks.flatMap((tr) => tr.clips).find((c) => c.place.clip.id === id);
  const chosen = selected?.kind === 'clip' ? clipOf(selected.id) : undefined;
  const refusedShown =
    refused &&
    refused.clip === chosen?.place.clip.id &&
    refused.text === read.text &&
    (playing || refused.tick === undefined || refused.tick === tick)
      ? refused.words
      : null;
  const menuClip = menu && clipOf(menu.id);
  /** The overlap a clip's menu is about: the one pointed at, else its first. */
  const overlapOf = (id: string, at?: number) => {
    const own = fades.overlaps.filter(
      (o) => o.state === 'cross' && (o.first === id || o.second === id),
    );
    return (
      own.find((o) => at !== undefined && at >= o.from && at <= o.to) ?? own[0]
    );
  };

  // The clip in the piano roll, as its line says now.
  const rolled = (() => {
    if (!openMidi) return null;
    const track = model.tracks.find((x) =>
      x.clips.some((c) => c.midi && c.place.clip.id === openMidi.clip),
    );
    const c = track?.clips.find((x) => x.place.clip.id === openMidi.clip);
    if (!track || !c) return null;
    const { id, in: start = 0, len = 0 } = c.place.clip;
    const name = track.name || track.id;
    const line = read.song.timeline?.tracks.find(
      (x) => x.id === track.id && !x.duplicate,
    );
    const drums = line?.sound === 'drums' ? (line.kit ?? '') : null;
    return {
      id,
      track: name,
      tick: c.tick,
      in: start,
      len,
      trackId: track.id,
      drums,
    };
  })();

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
  const normalizeButton = (c: ArrangeClip) => {
    const busy = measuring === c.place.clip.id;
    return (
      <button
        type="button"
        // Not `disabled`: the focus stays while it measures.
        aria-disabled={noNormalize !== undefined || undefined}
        title={noNormalize ?? t('arrange.normalize.hint')}
        onClick={() => void normalize(c)}
        data-testid="arrange-normalize"
      >
        {busy ? (
          <>
            <span aria-hidden="true">◌ </span>
            {t('arrange.normalize.measuring')}
          </>
        ) : (
          t('arrange.normalize')
        )}
      </button>
    );
  };
  /** What 自動 does at this end now. */
  const fadeState = (c: ArrangeClip, side: FadeSide): string => {
    const o = overlapAt(c, side, fades);
    if (o?.state === 'inside') return t('arrange.overlap.inside');
    if (o?.state === 'many') return t('arrange.overlap.many');
    if (o)
      return t('arrange.fade.cross', {
        clip: o.first === c.place.clip.id ? o.second : o.first,
        seconds: (
          ticksToFrames(o.to - o.from, c.rate, read.engine.tempo) / c.rate
        ).toFixed(1),
      });
    const edge = edgeAt(c.place.clip, side, fades);
    return edge.kind === 'join'
      ? t('arrange.fade.join', { clip: edge.with })
      : t('arrange.fade.plain');
  };
  const fadeFields = (c: ArrangeClip) =>
    (['in', 'out'] as const).map((side) => {
      const { clip } = c.place;
      const fade = side === 'in' ? clip.fadeIn : clip.fadeOut;
      const o = overlapAt(c, side, fades);
      return (
        <FadeField
          key={`${clip.id}-${side}`}
          side={side}
          fade={fade}
          rate={c.rate}
          longest={longestFade(clip, side)}
          state={fadeState(c, side)}
          onChange={(next) => writeFade(c, side, next)}
          onLength={() => {
            const now = fadeNow(c, side);
            // Without one yet: 100 ms to begin with.
            const frames = clampFade(
              c,
              side,
              now.frames || Math.min(c.rate / 10, (clip.len ?? 0) / 2),
            );
            // No room: the other end's takes all of the clip.
            if (frames > 0) writeFade(c, side, { frames, curve: now.curve });
          }}
        >
          {o?.state === 'cross' ? (
            <div className={styles.controls}>
              {fade ? (
                <button type="button" onClick={() => setOverlap(o, 'auto')}>
                  {t('arrange.overlap.auto')}
                </button>
              ) : (
                <button type="button" onClick={() => setOverlap(o, 'off')}>
                  {t('arrange.overlap.off')}
                </button>
              )}
            </div>
          ) : null}
        </FadeField>
      );
    });
  const inspector = (
    <Inspector
      model={model}
      selected={selected}
      peaks={peaks}
      notesOf={notesOf}
      onOpenRoll={midiEditor ? openRoll : undefined}
      instrumentField={(id) => (
        <MidiInputField
          now={instruments.now}
          device={instruments.deviceOf(id)}
          onChange={(device) => setInstrument(id, device)}
        />
      )}
      liveField={(id) => (
        <LiveSwitch
          on={instruments.liveOf(id)}
          disabled={instruments.deviceOf(id) === null}
          onChange={(on) => setLive(id, on)}
        />
      )}
      read={read}
      recording={recording}
      onOpenMix={onOpenMix}
      input={{
        input: inputs.input,
        known: inputs.known,
        choiceOf: inputs.choiceOf,
        set: setInput,
        refresh: inputs.refresh,
      }}
      actions={{
        toggleMute,
        setGain,
        deleteClip,
        settle,
        renameTrack,
        setTrackRole,
        setTrackSound,
        stepTrack,
        deleteTrack,
        split: (clip) => split(clip.id),
        duplicate: (clip) => duplicate(clip.id),
        toBeat,
        reverse: (clip) => reverse(clip.id),
      }}
      normalizeButton={normalizeButton}
      fadeFields={fadeFields}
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
        <AddTrack
          open={adding}
          disabled={recording}
          onOpen={setAdding}
          onAudio={addTrack}
          onMidi={() => void startMidiTrack()}
        />
        {importer ? (
          <button
            type="button"
            onClick={() => void pickFiles()}
            disabled={cannotPick}
            aria-keyshortcuts="Control+Shift+I"
            data-testid="arrange-import"
          >
            {t('arrange.import.pick')}
          </button>
        ) : null}
        {onOverdub ? (
          <button
            type="button"
            className={styles.toggle}
            aria-pressed={overdub}
            disabled={recording}
            title={t(
              recording ? 'arrange.edit.recording' : 'arrange.overdub.hint',
            )}
            onClick={() => onOverdub(!overdub)}
            data-testid="arrange-overdub"
          >
            <span aria-hidden="true">{overdub ? '☑ ' : '☐ '}</span>
            {t('arrange.overdub')}
          </button>
        ) : null}
        <span className={styles.toolSplit} aria-hidden="true" />
        <button
          type="button"
          disabled={recording || !chosen}
          title={t('arrange.tool.splitHint')}
          onClick={() => chosen && split(chosen.place.clip.id)}
          data-testid="arrange-split"
        >
          <span aria-hidden="true">✂ </span>
          {t('arrange.tool.split')}
        </button>
        <button
          type="button"
          disabled={recording || !chosen}
          title={t('arrange.tool.duplicateHint')}
          onClick={() => chosen && duplicate(chosen.place.clip.id)}
          data-testid="arrange-duplicate"
        >
          <span aria-hidden="true">⧉ </span>
          {t('arrange.tool.duplicate')}
        </button>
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
        {importState && importer ? (
          <ImportBand
            state={importState}
            recording={recording}
            onCancelAll={() => {
              toImportButton();
              void importer.cancel();
            }}
            onOpen={() => {
              if (importState.open) importer.setOpen(false);
              else {
                focusAfter.current = {
                  find: '[data-testid="import-results-close"]',
                };
                importer.setOpen(true);
              }
            }}
            onUndo={undoImport}
            onDismiss={closeImport}
          />
        ) : null}
        {undo ? (
          <div className={styles.undoBand} data-testid="arrange-undo">
            <span>{undo.words}</span>
            <button
              type="button"
              className={styles.toggle}
              onClick={restore}
              disabled={recording}
            >
              {t('arrange.undo')}
            </button>
          </div>
        ) : null}
        {refusedShown ? (
          <div
            className={`${styles.undoBand} ${styles.refusedBand}`}
            data-testid="arrange-refused"
          >
            {refusedShown}
          </div>
        ) : null}
        {recording && loopPass !== null ? <LoopMark pass={loopPass} /> : null}
        {takenShown ? (
          <div className={styles.undoBand} data-testid="arrange-taken">
            <span>{takenWords(takenShown, t)}</span>
            <button type="button" className={styles.toggle} onClick={undoTake}>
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
      <div className={styles.body} hidden={rolled !== null && rollExpanded}>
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
                  {loop ? (
                    <span
                      className={styles.loopRange}
                      style={{
                        left: xOfTick(loop.start, zoom),
                        width: xOfTick(loop.end - loop.start, zoom),
                      }}
                      data-testid="arrange-loop"
                    />
                  ) : null}
                  {model.bars.map((b) => (
                    <span
                      key={b.bar}
                      className={styles.barMark}
                      style={{ left: xOfTick(b.tick, zoom) }}
                    >
                      {(b.bar - 1) % showEvery === 0 ? b.bar : ''}
                    </span>
                  ))}
                  {cut?.fine || fineTick !== null ? (
                    <FineMarks
                      bars={model.bars}
                      tick={fineTick ?? cut!.tick}
                      zoom={zoom}
                    />
                  ) : null}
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
              {hoverAt && hover?.alt
                ? model.bars.flatMap((b) =>
                    Array.from(
                      { length: Math.round(b.ticks / b.beatTicks) - 1 },
                      (_, i) => (
                        <span
                          key={`${b.bar}-${i}`}
                          className={importStyles.beat}
                          style={{
                            left: xOfTick(b.tick + (i + 1) * b.beatTicks, zoom),
                          }}
                        />
                      ),
                    ),
                  )
                : null}
            </div>
            {model.tracks.length === 0 && newNames.length === 0 ? (
              importer ? (
                <div className={importStyles.empty} data-testid="import-empty">
                  <strong>{t('arrange.import.empty')}</strong>
                  <span>{t('arrange.import.emptyMore')}</span>
                  <button
                    type="button"
                    onClick={() => void pickFiles()}
                    disabled={cannotPick}
                  >
                    {t('arrange.import.pick')}
                  </button>
                </div>
              ) : (
                <p className={styles.note}>{t('arrange.noTracks')}</p>
              )
            ) : null}
            {model.tracks.map((track) => {
              const name = track.name || track.id;
              return (
                <div
                  key={track.id}
                  className={`${styles.row} ${
                    hoverAt?.track === track.id ? styles.rowTarget : ''
                  } ${
                    dropping && rowDrag?.before === track.id
                      ? styles.dropBefore
                      : ''
                  } ${
                    dropping &&
                    rowDrag?.before === null &&
                    track === model.tracks.at(-1)
                      ? styles.dropAfter
                      : ''
                  }`}
                  role="group"
                  aria-label={name}
                  data-testid={`track-${track.id}`}
                  data-track-row={track.id}
                >
                  {rowHead(
                    trackKey(track.id),
                    name,
                    track.sound !== undefined
                      ? midiKind(track.id)
                      : armed.includes(track.id) && inputs.known
                        ? t('arrange.kind.input', {
                            channels: channelsLabel(inputs.choiceOf(track.id)),
                          })
                        : t('arrange.kind.audio'),
                    Boolean(trackMutes[track.id]),
                    () =>
                      onTrackMutes({
                        ...trackMutes,
                        [track.id]: !trackMutes[track.id],
                      }),
                    selected?.kind === 'track' && selected.id === track.id,
                    () => setSelected({ kind: 'track', id: track.id }),
                    track.sound !== undefined ? MIDI_KIND : 'audio',
                    track.id,
                  )}
                  <div
                    className={styles.lane}
                    style={{ width }}
                    data-track-id={track.id}
                  >
                    {track.clips.map((c) => clipButton(c, track.sound))}
                    {track.clips.map(seamMark)}
                    {track.sound === undefined
                      ? overlapMarks(track.clips)
                      : null}
                    {placeMark(track.id, track.clips)}
                    {track.sound !== undefined
                      ? takeGroups(track.clips).map(takePicker)
                      : null}
                    {liveMidi?.notes.has(track.id) ? (
                      <LiveClip
                        notes={liveMidi.notes.get(track.id)!}
                        start={liveMidi.start}
                        // Laid over each other, the notes of the passes
                        // before are ahead of the playhead too.
                        end={
                          liveMidi.loop?.overdub && (loopPass ?? 1) > 1
                            ? liveMidi.start + liveMidi.loop.lap
                            : tick
                        }
                        pass={loopPass}
                        zoom={zoom}
                        dots={track.sound === 'drums'}
                        testId={`live-${track.id}`}
                      />
                    ) : null}
                    {ghosts.filter((g) => g.track === track.id).map(ghostClip)}
                    {hoverAt?.track === track.id ? (
                      <DropMark
                        x={xOfTick(hoverAt.tick, zoom)}
                        alt={hover!.alt}
                        label={hoverPlace()}
                      />
                    ) : null}
                  </div>
                </div>
              );
            })}
            {newRows.map((ghost, i) => (
              <GhostRow
                key={ghost.key}
                name={newNames[i]}
                width={width}
                headClass={styles.head}
              >
                {ghostClip(ghost)}
              </GhostRow>
            ))}
            {hoverNew.map((_, i) => (
              <GhostRow
                key={i}
                hover
                name={newNames[newRows.length + i]}
                width={width}
                headClass={styles.head}
              >
                <DropMark
                  x={xOfTick(hoverAt!.tick, zoom)}
                  alt={hover!.alt}
                  label={i === 0 ? hoverPlace() : undefined}
                />
              </GhostRow>
            ))}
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
            {model.others.length > 0 || model.otherTracks.length > 0 ? (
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
                  {model.otherTracks.map((tr, i) => (
                    <button
                      key={`track-${i}-${tr.id}`}
                      type="button"
                      className={styles.other}
                      data-other-track={i}
                      aria-pressed={
                        selected?.kind === 'otherTrack' && selected.index === i
                      }
                      onClick={() =>
                        setSelected({ kind: 'otherTrack', index: i })
                      }
                    >
                      ⚠ {t('arrange.others.track', { id: tr.id })}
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
        {importState?.open && importer ? (
          importState.notice?.kind === 'memory' ? (
            <ImportMemory notice={importState.notice} onClose={closeImport} />
          ) : importState.rows.length > 0 ? (
            <ImportResults
              rows={importState.rows}
              recording={recording}
              onAnswer={answerImport}
              onRetime={(key, as) => void retimeImport(key, as)}
              onClose={closeImport}
            />
          ) : null
        ) : null}
      </div>
      {rolled && midiEditor ? (
        <PianoRoll
          key={rolled.id}
          open={midiEditor}
          song={read.engine}
          clip={rolled}
          drums={rolled.drums}
          onKit={(kit) => {
            // Its line as it is now.
            const written = edit((text) => {
              const now = trackIn(text, rolled.trackId);
              const line =
                now?.track.sound === 'drums' && setTrackKitLine(now.track, kit);
              if (!now || !line) return null;
              return line === now.track.line
                ? text
                : replaceLines(text, [[now.track.line, line]]);
            });
            if (written === null) return false;
            setUndo(null);
            return true;
          }}
          tick={tick}
          playing={playing}
          follow={follow}
          onUnfollow={() => setFollow(false)}
          locked={locked}
          recording={recording}
          expanded={rollExpanded}
          onExpand={setRollExpanded}
          say={say}
          onSeek={onSeek}
          onClosed={() => {
            setRollExpanded(false);
            focusAfter.current = { clip: rolled.id };
            rollClosed();
          }}
        />
      ) : null}
      {hover && (hover.refusal ? hover.target : hoverAt) ? (
        <DropTag
          x={hover.x}
          y={hover.y}
          alt={hover.alt}
          name={hoverName(hover.files)}
          note={hoverNote()}
          refusal={hover.refusal}
        />
      ) : null}
      {menu?.fade && menuClip ? (
        <FadeMenu
          key={`${menu.id}-${menu.fade}-${menu.x}-${menu.y}`}
          clip={menuClip.place.clip}
          side={menu.fade}
          edges={fades}
          at={menu}
          recording={recording}
          onCurve={(side, curve) => setFadeCurve(menuClip, side, curve)}
          onFade={(how) =>
            writeFade(
              menuClip,
              menu.fade!,
              how === 'off' ? { frames: 0, curve: 'line' } : undefined,
            )
          }
          onClose={(back) => {
            if (back)
              focusAfter.current = {
                find: `[data-fade="${menu.id}:${menu.fade}"]`,
              };
            setMenu(null);
          }}
        />
      ) : menu && menuClip ? (
        <ClipActionsMenu
          key={`${menu.id}-${menu.x}-${menu.y}`}
          clip={menuClip}
          song={read.engine}
          at={menu}
          playhead={tick}
          recording={recording}
          onOpenRoll={midiEditor ? openRoll : undefined}
          onSplit={split}
          onDuplicate={duplicate}
          onBeat={toBeat}
          onMute={toggleMute}
          onDelete={deleteClip}
          edges={fades}
          overlap={overlapOf(menu.id, menu.tick)}
          onCurve={(side, curve) => setFadeCurve(menuClip, side, curve)}
          onOverlap={setOverlap}
          normalize={{ run: (c) => void normalize(c), not: noNormalize }}
          onReverse={reverse}
          onClose={(back) => {
            if (back) focusAfter.current = { clip: menu.id };
            setMenu(null);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={confirmTrack !== null}
        title={t('arrange.track.confirmTitle', {
          name: confirmTrack
            ? confirmTrack.track.name || confirmTrack.track.id
            : '',
        })}
        message={t('arrange.track.confirmMessage', {
          count: String(confirmTrack?.clips ?? 0),
        })}
        confirmLabel={t('arrange.track.confirm')}
        cancelLabel={t('arrange.track.cancel')}
        danger
        onConfirm={() => confirmTrack && deleteTrack(confirmTrack.track, true)}
        onCancel={() => setConfirmTrack(null)}
      />
    </section>
  );
}

type ClipActions = {
  toggleMute(clip: TimelineClip): void;
  setGain(clip: TimelineClip, db: number): void;
  deleteClip(clip: TimelineClip, other: boolean): void;
  settle(place: ClipPlace, how: 'follow' | 'keep'): void;
  /** At the playhead. */
  split(clip: TimelineClip): void;
  duplicate(clip: TimelineClip): void;
  toBeat(c: ArrangeClip): void;
  reverse(clip: TimelineClip): void;
  renameTrack(id: string, name: string): void;
  setTrackRole(id: string, role: TrackRole | undefined): void;
  setTrackSound(id: string, sound: MidiSound): void;
  stepTrack(id: string, dir: -1 | 1): void;
  deleteTrack(track: TimelineTrack): void;
};

function Inspector({
  model,
  selected,
  peaks,
  read,
  actions,
  recording,
  input,
  notesOf,
  onOpenRoll,
  instrumentField,
  liveField,
  onOpenMix,
  normalizeButton,
  fadeFields,
}: {
  normalizeButton(c: ArrangeClip): ReactNode;
  /** An audio clip's two fades. */
  fadeFields(c: ArrangeClip): ReactNode;
  notesOf(clip: TimelineClip): NotesEntry | undefined;
  onOpenRoll?(clip: TimelineClip): void;
  /** A MIDI track's 「入力の機器」. */
  instrumentField(track: string): ReactNode;
  liveField(track: string): ReactNode;
  onOpenMix?(key: RowKey): void;
  model: ArrangeModel;
  selected: Selection;
  peaks: ReadonlyMap<string, PeaksEntry>;
  read: NonNullable<ReturnType<typeof useArrangeSong>>;
  actions: ClipActions;
  recording: boolean;
  input: {
    input: TrackInputDevice;
    known: boolean;
    choiceOf(track: string): InputChoice;
    set(track: string, choice: InputChoice): void;
    refresh(): void;
  };
}) {
  const t = useT();
  const inserts = insertsByChannel(read.song.timeline);
  /** The channel's inserts by name (D7-3), with the link to the MIX view. */
  const insertsRow = (key: RowKey) =>
    rows([
      [
        t('mix.detail.insert'),
        (inserts.get(key) ?? []).map((i) => i.name || i.id).join('、') ||
          t('arrange.inspector.noInserts'),
      ],
    ]);
  const openMix = (key: RowKey) =>
    onOpenMix ? (
      <button
        type="button"
        className={styles.openMix}
        onClick={() => onOpenMix(key)}
        data-testid="arrange-open-mix"
      >
        {t('arrange.inspector.openMix')}
      </button>
    ) : null;
  const rows = (pairs: [string, ReactNode][]) => (
    <dl className={styles.fields}>
      {pairs.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
  const noteCount = (clip: TimelineClip): [string, string] => {
    const entry = notesOf(clip);
    return [
      t('arrange.inspector.notes'),
      entry?.state === 'ready'
        ? t('arrange.inspector.count', {
            count: String(
              clipNotes(entry.notes, clip.in ?? 0, clip.len ?? 0).length,
            ),
          })
        : '—',
    ];
  };
  let body;
  if (selected?.kind === 'track') {
    const track = model.tracks.find((x) => x.id === selected.id);
    const line = read.song.timeline?.tracks.find(
      (x) => x.id === selected.id && !x.duplicate,
    );
    const at = model.tracks.findIndex((x) => x.id === selected.id);
    if (track && line) {
      body = (
        <>
          <h3>{t('arrange.inspector.of', { name: track.name || track.id })}</h3>
          <TrackNameField
            key={track.id}
            name={track.name}
            onCommit={(name) => actions.renameTrack(track.id, name)}
          />
          <div className={styles.controls}>
            <button
              type="button"
              disabled={at <= 0}
              onClick={() => actions.stepTrack(track.id, -1)}
              data-testid="arrange-track-up"
            >
              {t('arrange.track.up')}
            </button>
            <button
              type="button"
              disabled={at >= model.tracks.length - 1}
              onClick={() => actions.stepTrack(track.id, 1)}
              data-testid="arrange-track-down"
            >
              {t('arrange.track.down')}
            </button>
          </div>
          {rows([
            [
              t('arrange.inspector.kind'),
              track.sound === undefined
                ? t('arrange.kind.audio')
                : t('arrange.kind.midi'),
            ],
            [
              t('arrange.inspector.clips'),
              t('arrange.inspector.count', {
                count: String(track.clips.length),
              }),
            ],
          ])}
          {track.sound === undefined ? (
            <>
              <RoleField
                name={track.name}
                role={line.role}
                onChange={(role) => actions.setTrackRole(track.id, role)}
              />
              <InputField
                choice={input.choiceOf(track.id)}
                known={input.known}
                input={input.input}
                onChange={(choice) => input.set(track.id, choice)}
                onFocus={input.refresh}
              />
              {rows([
                [
                  t('arrange.inspector.monitor'),
                  t('arrange.inspector.monitorDirect'),
                ],
              ])}
            </>
          ) : (
            <>
              {instrumentField(track.id)}
              <SoundField
                sound={track.sound}
                onChange={(sound) => actions.setTrackSound(track.id, sound)}
              />
              {liveField(track.id)}
            </>
          )}
          {insertsRow(trackKey(track.id))}
          {openMix(trackKey(track.id))}
          <p className={styles.hint}>{t('arrange.track.hint')}</p>
          <button
            type="button"
            className={styles.danger}
            onClick={() => actions.deleteTrack(line)}
          >
            {t('arrange.track.delete')}
          </button>
        </>
      );
    }
  } else if (selected?.kind === 'otherTrack') {
    const track = model.otherTracks[selected.index];
    if (track) {
      body = (
        <>
          <h3>{t('arrange.inspector.of', { name: track.name || track.id })}</h3>
          {rows([[t('arrange.inspector.kind'), track.kind || '—']])}
          <p className={styles.warn}>
            {track.duplicate
              ? t('arrange.problem.trackDuplicate')
              : t('arrange.problem.trackKind')}
          </p>
          <button
            type="button"
            className={styles.danger}
            onClick={() => actions.deleteTrack(track)}
          >
            {t('arrange.track.delete')}
          </button>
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
            [
              t('arrange.inspector.role'),
              t('arrange.inspector.roleFromInstrument', {
                role: t(ROLE_LABEL[partRole(part.instrument)]),
              }),
            ],
          ])}
          {insertsRow(partKey(part.id))}
          {openMix(partKey(part.id))}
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
      const beats = arranged && offBeat(read.engine, arranged.tick);
      const off = beats ? (
        <span className={styles.offBeat}>
          {' '}
          {t('arrange.inspector.off', { beats })}
        </span>
      ) : null;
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
              clip.bar ? (
                <>
                  {t('arrange.inspector.bar', {
                    bar: String(clip.bar.bar),
                    beat: String(clip.bar.beat),
                  })}
                  {off}
                </>
              ) : (
                '—'
              ),
            ],
            [
              t('arrange.inspector.section'),
              clip.at ? (
                <>
                  {t('arrange.inspector.at', {
                    label: clip.at.label || t('session.section.unnamed'),
                    bar: String(clip.at.bar),
                    beat: String(clip.at.beat),
                  })}
                  {off}
                </>
              ) : (
                '—'
              ),
            ],
            [
              t('arrange.inspector.length'),
              arranged?.midi
                ? musicalLength(read.engine, arranged.tick, arranged.ticks, t)
                : rate && clip.len !== undefined
                  ? t('arrange.inspector.seconds', {
                      seconds: (clip.len / rate).toFixed(1),
                    })
                  : '—',
            ],
            ...(arranged?.midi ? [noteCount(clip)] : []),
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
              {beats ? (
                <div className={styles.controls}>
                  <button
                    type="button"
                    onClick={() => actions.toBeat(arranged)}
                    data-testid="arrange-to-beat"
                  >
                    {t('arrange.clip.toBeat')}
                  </button>
                </div>
              ) : null}
              <div className={styles.controls}>
                {arranged?.midi ? null : (
                  <GainField
                    key={clip.id}
                    gain={clip.gain ?? 0}
                    onCommit={(db) => actions.setGain(clip, db)}
                  />
                )}
                {arranged && !arranged.midi ? normalizeButton(arranged) : null}
                <button
                  type="button"
                  aria-pressed={clip.mute}
                  onClick={() => actions.toggleMute(clip)}
                >
                  {t('arrange.clip.mute')}
                </button>
              </div>
              {arranged && !arranged.midi ? (
                <>
                  <p className={styles.hint}>{t('arrange.normalize.hint')}</p>
                  {fadeFields(arranged)}
                  <label className={styles.check}>
                    <input
                      type="checkbox"
                      checked={Boolean(clip.reverse)}
                      onChange={() => actions.reverse(clip)}
                      data-testid="arrange-reverse"
                    />
                    {t('arrange.clip.playReverse')}
                  </label>
                </>
              ) : null}
              {arranged ? (
                <div className={styles.controls}>
                  <button type="button" onClick={() => actions.split(clip)}>
                    {t('arrange.menu.split')}
                  </button>
                  <button type="button" onClick={() => actions.duplicate(clip)}>
                    {t('arrange.tool.duplicate')}
                  </button>
                </div>
              ) : null}
              {arranged?.midi && onOpenRoll ? (
                <>
                  <button
                    type="button"
                    className={styles.openMix}
                    onClick={() => onOpenRoll(clip)}
                    data-testid="arrange-open-roll"
                  >
                    {t('arrange.inspector.openRoll')}
                  </button>
                  <p className={styles.hint}>
                    {t('arrange.inspector.openRollHint')}
                  </p>
                </>
              ) : null}
              <p className={styles.hint}>
                {t(
                  arranged?.midi
                    ? 'arrange.clip.keys'
                    : 'arrange.clip.keysAudio',
                )}
              </p>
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
      {/* Only where something could be changed (not a part of the score). */}
      {recording && body && selected?.kind !== 'part' ? (
        <p className={styles.hint}>{t('arrange.edit.recording')}</p>
      ) : null}
      {/* A take being recorded: nothing here can change. */}
      <fieldset className={styles.lockable} disabled={recording}>
        {body ?? <p className={styles.hint}>{t('arrange.inspector.empty')}</p>}
      </fieldset>
    </div>
  );
}

/**
 * The track's role for the initial balance (D7-4): 「名前から（歌）」 =
 * no `role:` (guessed from the name), else the role written on its line.
 */
function RoleField({
  name,
  role,
  onChange,
}: {
  name: string;
  role: TrackRole | undefined;
  onChange(role: TrackRole | undefined): void;
}) {
  const t = useT();
  const id = `${useId()}-role`;
  return (
    <div className={styles.inputField}>
      <label htmlFor={id}>{t('arrange.inspector.role')}</label>
      <select
        id={id}
        value={role ?? ''}
        onChange={(e) => {
          const v = e.currentTarget.value;
          onChange(v === '' ? undefined : (v as TrackRole));
        }}
        data-testid="arrange-track-role"
      >
        <option value="">
          {t('arrange.inspector.roleGuessed', {
            role: t(ROLE_LABEL[guessRole(name)]),
          })}
        </option>
        {TRACK_ROLES.map((r) => (
          <option key={r} value={r}>
            {t(ROLE_LABEL[r])}
          </option>
        ))}
      </select>
    </div>
  );
}

/** What a MIDI track sounds as: the built-in sound source's four (D11). */
function SoundField({
  sound,
  onChange,
}: {
  sound: MidiSound;
  onChange(sound: MidiSound): void;
}) {
  const t = useT();
  const id = `${useId()}-sound`;
  return (
    <div className={styles.inputField}>
      <label htmlFor={id}>{t('arrange.inspector.sound')}</label>
      <select
        id={id}
        value={sound}
        onChange={(e) => onChange(e.currentTarget.value as MidiSound)}
        data-testid="arrange-track-sound"
      >
        {MIDI_SOUNDS.map((s) => (
          <option key={s} value={s}>
            {t(ROLE_LABEL[s])}
          </option>
        ))}
      </select>
      <span className={styles.inputNote}>
        {t('arrange.inspector.soundNote')}
      </span>
    </div>
  );
}

/** A choice in the inspector's 入力. */
function choiceText(choice: InputChoice, t: Translate): string {
  return choice.stereo
    ? t('arrange.inspector.inputPair', { channels: channelsLabel(choice) })
    : t('arrange.inspector.inputChannel', { channel: String(choice.channel) });
}

/**
 * What an audio track records (D6-3c): one of the chosen input's channels
 * or a stereo pair of them (#303), listed while the engine runs; channel 1
 * by default. A kept choice the input lacks still shows.
 */
function InputField({
  choice,
  known,
  input,
  onChange,
  onFocus,
}: {
  choice: InputChoice;
  /** The kept choice was read. */
  known: boolean;
  input: TrackInputDevice;
  onChange(choice: InputChoice): void;
  /** The select is focused: the input is read again. */
  onFocus(): void;
}) {
  const t = useT();
  const baseId = useId();
  if (input.state !== 'ready' || !known) {
    const note =
      input.state === 'stopped'
        ? t('arrange.inspector.inputNoEngine')
        : input.state === 'none'
          ? t('arrange.inspector.inputNone')
          : null;
    return (
      <dl className={styles.fields}>
        <div>
          <dt>{t('arrange.inspector.input')}</dt>
          <dd>
            {known ? choiceText(choice, t) : '—'}
            {note ? <span className={styles.inputNote}>{note}</span> : null}
          </dd>
        </div>
      </dl>
    );
  }
  const { device } = input;
  const choices = inputChoices(device.channels ?? 1, choice);
  const id = `${baseId}-input`;
  return (
    <div className={styles.inputField}>
      <label htmlFor={id}>{t('arrange.inspector.input')}</label>
      <select
        id={id}
        value={channelsLabel(choice)}
        onChange={(e) => {
          const to = choices.find(
            (c) => channelsLabel(c) === e.currentTarget.value,
          );
          if (to) onChange(to);
        }}
        onFocus={onFocus}
        data-testid="arrange-track-input"
      >
        {choices.map((c) => (
          <option key={channelsLabel(c)} value={channelsLabel(c)}>
            {choiceText(c, t)}
          </option>
        ))}
      </select>
      <span className={styles.inputNote}>
        {t('arrange.inspector.inputDevice', { name: device.name })}
      </span>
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

/** A track's name: written on Enter or when focus leaves (an empty one is not). */
function TrackNameField({
  name,
  onCommit,
}: {
  name: string;
  onCommit(name: string): void;
}) {
  const t = useT();
  const [text, setText] = useState(name);
  const [shown, setShown] = useState(name);
  if (shown !== name) {
    setShown(name);
    setText(name);
  }
  const commit = () => {
    const clean = cleanTrackName(text);
    // Nothing to write: the field shows the name again.
    if (!clean || clean === name) setText(name);
    else onCommit(clean);
  };
  return (
    <label className={styles.trackName}>
      {t('arrange.track.name')}
      <input
        value={text}
        onChange={(e) => setText(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit();
        }}
      />
    </label>
  );
}
