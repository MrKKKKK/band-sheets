/**
 * The workspace's transport on the audio engine (#231, D5-1b): reads the
 * engine's state while the frame is shown (faster while playing), starts the
 * engine on the first ▶, keeps its tempo in step with the open song, and
 * sends play / stop / seek / loop / click. Leaving the workspace stops the
 * playback.
 *
 * The open song itself (D5-2) is read from `songText` again
 * {@link LOAD_AFTER_MS} after its text stops changing and sent as the parts
 * of the project {@link SONG_PROJECT} (`project.set` + `loadSong`) whenever
 * the engine runs: before the first ▶, after a start or restart, and after
 * each change.
 *
 * Session mode (D5-3a) adds the part mutes (sent with `part.mix` after
 * every load and on each change; another `songKey` opens with every part on,
 * or with `openingMutes`: a setlist's scene, #240) and the
 * practice speed (a percentage of the song's tempo, which the engine gets
 * instead).
 *
 * Audio clips (D6-2): each load also sends the song's clips that changed
 * (`loadClips`); clips whose file has not come into the sync folder yet are
 * sent again every {@link WAITING_CLIPS_EVERY_MS}. At a practice speed
 * other than 100 % every clip is muted (they are not stretched). The MIDI
 * tracks (D11) go the same way (`loadMidi`), and play at any speed.
 *
 * The arrange view (D6-3a, docs/arrange-design.md §5) adds the audio
 * tracks' mutes and the solos (rows of either kind): a part the solos leave
 * out goes into `part.mix` muted, an audio track's clips go into `clip.set`
 * muted (their lines stay as they are). Both are this device's, forgotten
 * with the mutes; the session mode has no S, so the frame clears them there.
 *
 * Recording (D6-2, docs/recording-design.md §4): ● (stopped, at 100 %
 * unless only MIDI tracks are armed, D11)
 * puts the transport on the start of its beat and records a take there
 * (the engine counts in one bar); ● again stops it and the takes go into
 * the open song as one edit (`addTakes` through `songText.edit`). A take
 * that stopped by itself (60 minutes) is stored the same way.
 *
 * The arrange view's R (D6-3c, docs/arrange-design.md §6) chooses the audio
 * tracks that record (`armed`, as many as pressed (#303), this device's;
 * forgotten when `songKey` changes), each the input kept for it in the audio
 * settings (`trackInputs`: a channel or a stereo pair); two with the same
 * input do not start. Without R one take goes on the 「録音」 track and
 * records channel 1.
 *
 * The MIX view (D7-1, docs/mix-design.md §6) adds the returns' and the
 * master's M (this device's, forgotten with the mutes: a return's goes with
 * its `channel.set`, the master's with `project.set`) and `preview`: a fader
 * or knob being moved goes to the engine at once, the latest value only,
 * while its line is written when it is let go (the next load then sends it).
 *
 * Inserts (D7-3): each channel's chain goes with `insert.set` after the
 * channels, only when it changed (`loadInserts`); `insertStates` = how each
 * insert runs as the last answer said (by strip key), `openEditor` opens a
 * plugin's window.
 *
 * A setlist's 「すぐ続ける」 (#240, docs/attacca-design.md §3): `next` is made
 * ready in the other of the {@link SONG_PROJECTS} (`useNextSong`) and the
 * engine starts it at the open song's end. `onWentOn` then opens it here,
 * and the project it plays in is taken over as it is: nothing is loaded
 * again, only what its text turns out to say differently.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DEFAULT_TEMPO } from '../lib/autoScroll';
import {
  beatsPerBar,
  engineErrorText,
  inputFault,
  loopRange,
} from '../lib/engine/audioSettings';
import type {
  EngineCommands,
  EngineMethod,
  EngineStatus,
  InsertEditor,
} from '../lib/engine/engine';
import {
  channelsOf,
  FIRST_INPUT,
  missingChannels,
  sharedInput,
  trackInputFor,
} from '../lib/engine/trackInputs';
import type { Translate } from '../lib/i18n/i18n';
import { withPlayedEdit, type PlayedEdit } from '../lib/engine/midiTracks';
import { isSaveShortcut } from '../lib/saveShortcut';
import { SAVE_MAX_MS } from '../lib/sync/saveCadence';
import { parseSong } from '../lib/parseSong';
import { readEngineSong } from '../lib/engine/readSong';
import {
  channelKey,
  channelParams,
  loadChannels,
  masterGain,
  type EngineChannel,
} from '../lib/engine/mix';
import {
  forgetMidi,
  loadMidi,
  removeGoneMidi,
  type SentMidiTrack,
} from '../lib/engine/midiTracks';
import {
  addTakes,
  isCancelled,
  isStored,
  intoClip,
  mutedBetween,
  overdubTarget,
  type OverdubTarget,
  type PlacedMidi,
  type TakeWritten,
  type WantedMidi,
} from '../lib/engine/takes';
import { awayInstrument, trackMidiFor } from '../lib/midi/trackMidi';
import {
  chainKey,
  loadInserts,
  unsavedInserts,
  withInsertState,
  type InsertChannelKind,
  type InsertState,
} from '../lib/engine/inserts';
import {
  loadSong,
  songToEngine,
  type EngineSong,
  type EnginePart,
  type SentParts,
  TICKS_PER_QUARTER,
} from '../lib/engine/songParts';
import { playsAltered, type PlayAs } from '../lib/engine/playAs';
import type { SongTextSource } from '../lib/engine/songText';
import type { LoudnessMeasured } from '../lib/engine/balance';
import {
  loadClips,
  placeOfTick,
  removeGoneClips,
  tickOf,
} from '../lib/engine/timeline';
import {
  clampSessionSpeed,
  mixParams,
  secondsAt,
  speedBpm,
  tickAt,
  type PartMutes,
} from '../lib/engine/session';
import {
  presentSolo,
  silentTracks,
  soundingPartMutes,
  type RowKey,
} from '../lib/arrange';
import { useT } from './useT';
import {
  SONG_PROJECTS,
  useNextSong,
  type LoadedSong,
  type NextSong,
} from './useNextSong';

export const IDLE_EVERY_MS = 500;
export const PLAYING_EVERY_MS = 50;
/** How long the song's text stays unchanged before the engine gets it. */
export const LOAD_AFTER_MS = 1000;
/**
 * How often clips waiting for their file (and chains waiting for a plugin
 * state's file, D7-3b) are sent again.
 */
export const WAITING_CLIPS_EVERY_MS = 5000;
/** How long a song fades out before the setlist's next one (D8-5). */
export const LEAVE_FADE_MS = 300;
/** The engine project the first open song plays in. */
export const SONG_PROJECT = SONG_PROJECTS[0];
/** How long before the end the plugins' states are saved (#240). */
export const SAVE_BEFORE_END_S = 5;

/** 「A」と「B」: track names in a sentence. */
function trackNames(names: readonly string[], t: Translate): string {
  return names
    .map((name) => t('workspace.record.trackQuoted', { name }))
    .join(t('workspace.record.trackJoin'));
}

/**
 * Many names in the one-line status: the first, and how many more. A take's
 * file is named by a 64-digit hash, and up to 14 come at once (#303). What
 * is left out is in `messageDetail`: it is needed to find the files.
 */
export function firstOf(names: readonly string[], t: Translate): string {
  const [first = '', ...more] = names;
  return more.length === 0
    ? first
    : t('workspace.record.andMore', { first, count: String(more.length) });
}
/** Every one of them, for `messageDetail`. */
const allOf: typeof firstOf = (names) => names.join(', ');

export type WorkspaceEngine = {
  /** The engine project the open song is in. */
  project: string;
  /**
   * The setlist's next song (「すぐ続ける」, #240): being made ready, ready, or
   * it cannot follow without a break.
   */
  next: 'none' | 'loading' | 'ready' | 'cannot';
  /** The engine starts it at the song's end by itself. */
  nextReserved: boolean;
  status: EngineStatus | null;
  /** Reads the status now (after a call made elsewhere). */
  refresh(): Promise<void>;
  /** Starts the engine and gives it the song as it is now (D12). */
  prepare(): Promise<void>;
  playing: boolean;
  /** The tempo the engine plays at (the song's, at the practice speed). */
  bpm: number;
  beats: number;
  /**
   * The open song as the engine plays it (its parts, what was skipped), once
   * read; null without a song.
   */
  song: EngineSong | null;
  /** The last failure, for the status line and the live region. */
  message: string;
  /** The same with every name a short message leaves out (the title). */
  messageDetail: string;
  /**
   * Plays, after `countIn` beats of clicks (the setlist's 「N 拍」, #240);
   * not when `wanted` says no once the song is loaded. Answers whether ▶
   * reached the engine.
   */
  play(countIn?: number, wanted?: () => boolean): Promise<boolean>;
  /** Beats left of the count before playing; null = none. */
  counting: number | null;
  stop(): void;
  toStart(): void;
  setClick(on: boolean): void;
  /** Inclusive bars; `null` turns the loop off. */
  setLoop(range: { first: number; last: number } | null): void;
  /** Moves the playhead (a section chip). */
  seek(seconds: number): void;
  /** The parts' mutes (session mode). */
  mutes: PartMutes;
  setMutes(next: PartMutes): void;
  /** The audio tracks' mutes by track id (the arrange view). */
  trackMutes: PartMutes;
  setTrackMutes(next: PartMutes): void;
  /** The soloed rows (the arrange view); none = everything sounds. */
  solo: readonly RowKey[];
  setSolo(next: readonly RowKey[]): void;
  /** The practice speed in % (100 = the song's tempo). */
  speed: number;
  setSpeed(pct: number): void;
  /** A take is being recorded (counting in or running), or starting / stopping. */
  recording: 'countingIn' | 'running' | 'busy' | null;
  /** The loop's ticks in the song; null while it is off. */
  loop: { start: number; end: number } | null;
  /** Recording over the loop (D11): the pass that is on, from 1. */
  recordingPass: number | null;
  /** Seconds recorded since the count-in ended. */
  recordedSeconds: number;
  /** ● starts a take, or stops the one being recorded. */
  record(): void;
  /** The setlist plays the song in another key or tempo: no ● then. */
  altered: boolean;
  /** ● could record: only MIDI follows a practice speed (D11). */
  recordable: boolean;
  /**
   * Before the setlist's next song (D8-5): fades the song out, stops and
   * puts the transport at the start without a loop. The live input and the
   * sending to SYNCROOM go on. False while a take is being recorded.
   */
  leaveSong(fadeMs?: number): Promise<boolean>;
  /** The audio and MIDI tracks ● records onto (the arrange view's R); none = 「録音」. */
  armed: readonly string[];
  /** Arms these tracks (not while a take is being recorded). */
  setArmed(ids: readonly string[]): void;
  /** What is played on a MIDI track is added to the clip there (重ね録り). */
  overdub: boolean;
  /** Turns it on or off (not while a take is being recorded). */
  setOverdub(on: boolean): void;
  /** What the last recording wrote into this song. */
  taken: TakeWritten | null;
  /** The returns' M by return id (the MIX view). */
  returnMutes: PartMutes;
  setReturnMutes(next: PartMutes): void;
  /** The master's M (the MIX view). */
  masterMute: boolean;
  setMasterMute(on: boolean): void;
  /**
   * Mutes the whole song without changing its M (a version of a clip plays
   * alone, `lib/engine/audition.ts`); done once the engine has it.
   */
  silence(on: boolean): Promise<void>;
  /**
   * Sends a channel's (or the master's) values while they are being moved;
   * only the latest of each goes when the engine is busy. Nothing while it
   * does not run.
   */
  preview(target: EngineChannel | { kind: 'master'; gain: number }): void;
  /** How each insert runs (the last `insert.set` answer), by strip key. */
  insertStates: Readonly<Record<string, readonly InsertState[]>>;
  /** Clips whose file has not come (looked for again), and unreadable ones. */
  waitingClips: readonly string[];
  failedClips: readonly string[];
  /**
   * The open song's inserts whose plugin state changed since it was last
   * written into the song (D7-3b): written within `SAVE_MAX_MS`, on Ctrl+S
   * and when their window closes.
   */
  unsavedInserts: readonly InsertEditor[];
  /**
   * Measures the song's channels (D7-4, `loudness.measure`): starts the
   * engine and loads the song first, at the song's own tempo, with the
   * clips its lines leave unmuted (not this device's M / S).
   */
  measureLoudness(): Promise<LoudnessMeasured>;
  /** Opens an insert's plugin window (titled `title`). */
  openEditor(
    kind: InsertChannelKind,
    id: string,
    insert: string,
    title: string,
  ): Promise<void>;
};

/** An open plugin window's key (its channel and insert). */
function editorKey(who: InsertEditor): string {
  return `${who.kind}:${who.id ?? ''}:${who.insert}`;
}

const NO_IDS: readonly string[] = [];
const NO_STATES: Readonly<Record<string, readonly InsertState[]>> = {};

/** The engine's loop bars in the song's ticks. */
function loopTicks(
  { startBar, endBar }: { startBar: number; endBar: number },
  beats: number,
): { start: number; end: number } {
  const bar = beats * TICKS_PER_QUARTER;
  return { start: (startBar - 1) * bar, end: (endBar - 1) * bar };
}

export function useWorkspaceEngine(
  engine: EngineCommands | null,
  song: { tempo?: number; timeSig?: string },
  songText: SongTextSource | null = null,
  songKey: string | null = null,
  /** The setlist's transpose / tempo of the song (D8-5); stable. */
  as: PlayAs | null = null,
  /** The mutes another song opens with (#240: a setlist's scene). */
  openingMutes: ((parts: readonly EnginePart[]) => PartMutes) | null = null,
  /** The song that follows without a gap (#240); stable. */
  nextSong: NextSong | null = null,
  /** The engine went on to it: open it. */
  onWentOn: (() => void) | null = null,
  /** The MIDI clip open in the piano roll (D11). */
  editing: {
    played: PlayedEdit | null;
    /** Before a take: what is not in a file yet is written; false = it cannot be. */
    settle(): Promise<boolean>;
  } | null = null,
): WorkspaceEngine {
  const t = useT();
  const editingRef = useRef(editing);
  useEffect(() => {
    editingRef.current = editing;
  });
  const openingMutesRef = useRef(openingMutes);
  useEffect(() => {
    openingMutesRef.current = openingMutes;
  });
  // The song switched to, until its text is read for the first time (its
  // mutes are set then, before the engine gets it).
  const opening = useRef(false);
  const openedKey = useRef(songKey);
  const [status, setStatus] = useState<EngineStatus | null>(null);
  // Reads overlap (the timer's and the ones after a call), and one asked for
  // earlier may answer later: only answers newer than the shown one count.
  // An old one would hide a take that just began, so that nobody stops it.
  const reads = useRef({ asked: 0, shown: 0 });
  /** Shows what `read` (just asked for) answers, unless a newer one shows. */
  const showStatus = useCallback(
    async (read: Promise<EngineStatus>, wanted: () => boolean = () => true) => {
      const n = ++reads.current.asked;
      const next = await read;
      if (n > reads.current.shown && wanted()) {
        reads.current.shown = n;
        setStatus(next);
      }
      return next;
    },
    [],
  );
  const [message, setMessage] = useState('');
  // The message `short` with every name in it.
  const [longMessage, setLongMessage] = useState({ short: '', full: '' });
  const [speed, setSpeedState] = useState(100);
  // The open song's engine project: the two take turns through a setlist.
  const [project, setProject] = useState<string>(SONG_PROJECT);
  const projectRef = useRef<string>(SONG_PROJECT);
  const [engineSong, setEngineSong] = useState<EngineSong | null>(null);
  const ahead = useNextSong({
    engine,
    status,
    songId: songKey,
    next: nextSong,
    project: projectRef,
    playing: status?.state === 'running' && Boolean(status.meters?.playing),
    endTick: engineSong?.endTick ?? 0,
    speed,
  });
  // A song that went on plays before its editor says its tempo.
  const known = ahead.known?.songId === songKey ? ahead.known : null;
  const bpm = speedBpm(
    as?.tempo ?? song.tempo ?? known?.tempo ?? DEFAULT_TEMPO,
    speed,
  );
  const altered = playsAltered(song.tempo ?? DEFAULT_TEMPO, as);
  const speedRef = useRef(speed);
  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);
  const beats =
    song.timeSig === undefined && known
      ? known.beats
      : beatsPerBar(song.timeSig);
  const running = status?.state === 'running';
  const playing = Boolean(running && status?.meters?.playing);
  const counting = (running && status?.meters?.countIn) || null;
  // Something to stop on leaving: also a count before playing.
  const playingRef = useRef(false);
  useEffect(() => {
    playingRef.current = playing || counting !== null;
  }, [playing, counting]);

  // The mutes belong to one song: another song starts with every part on,
  // or with what `openingMutes` gives.
  const [mutes, setMutesState] = useState<PartMutes>({});
  const mutesRef = useRef<PartMutes>({});
  // Before the read below, which may set them in the same commit.
  useEffect(() => {
    mutesRef.current = mutes;
  }, [mutes]);

  // What the engine was last given; loads run one after another. `fresh`
  // until this frame's first load (and again after a song switch), which
  // first clears what an earlier frame or song left in the project.
  const loaded = useRef<{ song: EngineSong | null; fresh: boolean }>({
    song: null,
    fresh: true,
  });
  // The song whose plugins the engine's project holds (its key), once the
  // last song's were removed (D7-3b: their unsaved changes are not this one's).
  const [projectSong, setProjectSong] = useState<string | null>(null);
  const songKeyRef = useRef(songKey);
  useEffect(() => {
    songKeyRef.current = songKey;
  }, [songKey]);
  // The unsaved inserts as last read (below), for the saves.
  const unsavedRef = useRef<InsertEditor[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // The parts as last sent (by id).
  const partsSent = useRef<SentParts>(new Map());
  // The clips as last sent (by id), and whether some wait for their file.
  const clipsSent = useRef<Map<string, string>>(new Map());
  // The MIDI tracks as last sent (D11), by id.
  const midiSent = useRef<Map<string, SentMidiTrack>>(new Map());
  // The channels as last sent (D7-1), like the clips.
  const channelsSent = useRef<Map<string, string>>(new Map());
  // The inserts' chains as last sent (D7-3), and how they run.
  const insertsSent = useRef<Map<string, string>>(new Map());
  const [waitingClips, setWaitingClips] = useState<readonly string[]>(NO_IDS);
  const clipsWaiting = waitingClips.length > 0;
  /** Those that could not be read, with what was sent of them then. */
  const [failedClips, setFailedClips] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [insertStates, setInsertStates] = useState<
    Record<string, readonly InsertState[]>
  >({});
  // Another song's states never show; its chains are sent again (and
  // answered) even where they read the same.
  const [statesFor, setStatesFor] = useState(songKey);
  if (statesFor !== songKey) {
    setStatesFor(songKey);
    setInsertStates({});
    setWaitingClips(NO_IDS);
    setFailedClips(new Map());
  }
  const keyLoaded = useRef(songKey);
  // A song that went on, until its editor gives its text.
  const wentOnSong = useRef<EngineSong | null>(null);
  const { take, learn } = ahead;
  const takeOver = useCallback((next: LoadedSong) => {
    // The next song plays already (#240): its project is the open one now.
    loaded.current = { song: next.song, fresh: false };
    projectRef.current = next.project;
    setProject(next.project);
    setProjectSong(next.songId);
    unsavedRef.current = [];
    partsSent.current = next.parts;
    clipsSent.current = next.clips;
    midiSent.current = next.midi;
    channelsSent.current = next.channels;
    insertsSent.current = next.inserts;
    setInsertStates(Object.fromEntries(next.states));
    // A song is only made ready with all its files.
    setWaitingClips(NO_IDS);
    setFailedClips(new Map());
    mutesRef.current = next.mutes;
    setMutesState(next.mutes);
    setEngineSong(next.song);
  }, []);
  useEffect(() => {
    if (openedKey.current === songKey) return;
    openedKey.current = songKey;
    keyLoaded.current = songKey;
    const next = take(songKey);
    wentOnSong.current = next?.song ?? null;
    opening.current = next === null;
    if (!next) {
      // Another song starts from an empty project: no plugin of the last
      // song keeps running (with that song's state) under an id the next one
      // has. Nothing of the last song is sent again meanwhile (a waiting clip
      // or chain): the next load is the new song's.
      loaded.current = { song: null, fresh: true };
      return;
    }
    // What it was given lives in refs until the song is opened here.
    // eslint-disable-next-line react/set-state-in-effect
    takeOver(next);
  }, [songKey, take, takeOver]);

  // The song as the engine plays it: read at once, then again after a pause
  // in typing (reading it imports every part, too slow for each key).
  const pending = useRef<{ timer: number; read: () => EngineSong | null }>(
    null,
  );
  useEffect(() => {
    if (!songText) return;
    const read = () => {
      pending.current = null;
      const text = songText.get();
      // Went on: shown as it plays until its editor gives its text.
      if (text === null && wentOnSong.current) return wentOnSong.current;
      const next = text === null ? null : readEngineSong(text, as);
      if (next) {
        wentOnSong.current = null;
        learn(openedKey.current, next);
      }
      if (next && opening.current) {
        opening.current = false;
        const opened = openingMutesRef.current?.(next.parts) ?? {};
        mutesRef.current = opened;
        setMutesState(opened);
      }
      setEngineSong(next);
      return next;
    };
    read();
    let opened = songText.get() !== null;
    const unsubscribe = songText.subscribe(() => {
      if (pending.current) window.clearTimeout(pending.current.timer);
      // Only typing waits: a song just opened is read at once.
      const now = songText.get() !== null;
      const typing = opened && now;
      opened = now;
      pending.current = {
        timer: window.setTimeout(read, typing ? LOAD_AFTER_MS : 0),
        read,
      };
    });
    return () => {
      unsubscribe();
      if (pending.current) window.clearTimeout(pending.current.timer);
      pending.current = null;
    };
  }, [songText, as, learn]);
  const [trackMutes, setTrackMutesState] = useState<PartMutes>({});
  const trackMutesRef = useRef<PartMutes>({});
  const [solo, setSoloState] = useState<readonly RowKey[]>([]);
  const soloRef = useRef<readonly RowKey[]>([]);
  const [armed, setArmedState] = useState<readonly string[]>([]);
  const armedRef = useRef<readonly string[]>([]);
  const [overdub, setOverdubState] = useState(false);
  const [taken, setTaken] = useState<TakeWritten | null>(null);
  const [returnMutes, setReturnMutesState] = useState<PartMutes>({});
  const returnMutesRef = useRef<PartMutes>({});
  const [masterMute, setMasterMuteState] = useState(false);
  const masterMuteRef = useRef(false);
  const silencedRef = useRef(false);
  const [mutesFor, setMutesFor] = useState(songKey);
  if (mutesFor !== songKey) {
    setMutesFor(songKey);
    setMutesState({});
    setTrackMutesState({});
    setSoloState([]);
    setArmedState([]);
    setOverdubState(false);
    setTaken(null);
    setReturnMutesState({});
    setMasterMuteState(false);
  }
  useEffect(() => {
    armedRef.current = armed;
  }, [armed]);
  // R goes with its track, also when it is taken out away from the
  // arrange view: once a read of the song no longer has it.
  const [idsFor, setIdsFor] = useState(engineSong?.trackIds);
  if (idsFor !== engineSong?.trackIds) {
    setIdsFor(engineSong?.trackIds);
    const left = (id: string) =>
      !idsFor?.includes(id) || Boolean(engineSong?.trackIds?.includes(id));
    // On what a song switch in this render left (none).
    if (!armed.every(left)) setArmedState((now) => now.filter(left));
  }
  useEffect(() => {
    trackMutesRef.current = trackMutes;
    soloRef.current = solo;
    returnMutesRef.current = returnMutes;
    masterMuteRef.current = masterMute;
  }, [trackMutes, solo, returnMutes, masterMute]);
  /** The returns muted here. */
  const mutedReturns = useCallback(
    () =>
      new Set(
        Object.entries(returnMutesRef.current)
          .filter(([, on]) => on)
          .map(([id]) => id),
      ),
    [],
  );
  /** The solos of rows `of` still has (a gone row's would silence all). */
  const soloOf = useCallback(
    (of: EngineSong) =>
      presentSolo(
        soloRef.current,
        of.parts.map((p) => p.id),
        of.trackIds ?? [],
      ),
    [],
  );
  /** The parts' mutes as the engine gets them (M, and what S leaves out). */
  const partMix = useCallback(
    (of: EngineSong) =>
      mixParams(
        of.parts,
        soundingPartMutes(of.parts, mutesRef.current, soloOf(of)),
      ),
    [soloOf],
  );

  /** The latest song, read now if a change is still waiting. */
  const songNow = useCallback((): EngineSong | null => {
    const p = pending.current;
    if (!p) return engineSong;
    window.clearTimeout(p.timer);
    return p.read();
  }, [engineSong]);

  // Why a clip could not be read, kept for the status line until the clips
  // are sent again without a failure (a transport call clears the rest).
  const clipFailure = useRef('');
  // Why a channel was refused at the last load (D7-1), kept the same way.
  const channelFailure = useRef('');
  /** Sends the clips and MIDI tracks of `of` that changed (inside the queue). */
  const sendClips = useCallback(
    async (of: EngineSong) => {
      if (!engine) return;
      const clips = of.clips ?? [];
      const midi = withPlayedEdit(
        of.midi ?? [],
        editingRef.current?.played ?? null,
      );
      const at = projectRef.current;
      const silent = silentTracks(
        [...new Set([...clips.map((c) => c.track), ...midi.map((m) => m.id)])],
        trackMutesRef.current,
        soloOf(of),
      );
      const result = await loadClips(
        engine,
        projectRef.current,
        clips,
        clipsSent.current,
        speedRef.current !== 100,
        silent,
      );
      // The next song went on meanwhile (#240): its own were sent already.
      // Or the engine stopped, or another song opened: all is sent again.
      if (projectRef.current !== at || loaded.current.song !== of) return;
      clipsSent.current = result.sent;
      const notes = await loadMidi(engine, at, midi, midiSent.current, silent);
      if (projectRef.current !== at || loaded.current.song !== of) return;
      midiSent.current = notes.sent;
      const waiting = [...result.waiting, ...notes.waiting];
      setWaitingClips((was) => (was.join() === waiting.join() ? was : waiting));
      // One that failed counts as sent, so it is told only once.
      setFailedClips((was) => {
        const now = new Map(
          [...was].filter(
            ([id, sent]) =>
              result.sent.get(id) === sent || notes.kept.has(sent),
          ),
        );
        for (const { id } of result.failed)
          now.set(id, result.sent.get(id) ?? '');
        for (const { id, notes: sent } of notes.failed) now.set(id, sent);
        return now.size === 0 && was.size === 0 ? was : now;
      });
      const failed = result.failed[0] ?? notes.failed[0];
      clipFailure.current = failed
        ? t('audio.clipFailed', { clip: failed.id, error: failed.error })
        : '';
      if (failed) setMessage(clipFailure.current);
    },
    [engine, t, soloOf],
  );
  const [insertsWaiting, setInsertsWaiting] = useState(false);
  /** Sends the chains of `of` that changed (inside the queue). */
  const sendInserts = useCallback(
    async (of: EngineSong) => {
      if (!engine) return;
      const at = projectRef.current;
      const inserts = await loadInserts(
        engine,
        projectRef.current,
        of.inserts ?? [],
        insertsSent.current,
      );
      if (projectRef.current !== at || loaded.current.song !== of) return;
      insertsSent.current = inserts.sent;
      setInsertsWaiting(inserts.waiting);
      if (inserts.states.size > 0) {
        setInsertStates((prev) => {
          const out = { ...prev };
          for (const [key, list] of inserts.states) {
            if (list.length === 0) delete out[key];
            else out[key] = list;
          }
          return out;
        });
      }
      if (inserts.failed)
        setMessage(t('audio.callFailed', { error: inserts.failed }));
    },
    [engine, t],
  );
  /** Sends the chains waiting for a state's file again (D7-3b). */
  const resendInserts = useCallback(() => {
    const run = queue.current.then(async () => {
      const loadedSong = loaded.current.song;
      if (loadedSong && !loaded.current.fresh) await sendInserts(loadedSong);
    });
    queue.current = run.catch(() => {});
    return run;
  }, [sendInserts]);
  /** Sends the loaded song's clips again (a speed change, a waiting file). */
  const resendClips = useCallback(() => {
    const run = queue.current.then(async () => {
      const loadedSong = loaded.current.song;
      if (loadedSong && !loaded.current.fresh) await sendClips(loadedSong);
    });
    queue.current = run.catch(() => {});
    return run;
  }, [sendClips]);
  // Counts the times the engine stopped: a load it cut short must not say
  // afterwards that its song is loaded (the song is given again).
  const stops = useRef(0);
  useEffect(() => {
    if (!running) return;
    return () => {
      stops.current += 1;
    };
  }, [running]);
  const load = useCallback(
    (next: EngineSong | null): Promise<void> => {
      // Another song opened meanwhile: this one is dropped where it is, and
      // the project stays `fresh`, so the next load empties it first.
      const key = keyLoaded.current;
      const stopped = stops.current;
      const gone = () => keyLoaded.current !== key || stops.current !== stopped;
      const run = queue.current.then(async () => {
        if (!engine || !next || gone() || loaded.current.song === next) return;
        if (loaded.current.fresh) {
          await engine.call('project.remove', { id: projectRef.current });
          if (gone()) return;
          loaded.current = { ...loaded.current, fresh: false };
          partsSent.current = new Map();
          // The last song's plugins are gone: none of them is unsaved in
          // this one (not even in a status read before the removal).
          setProjectSong(songKeyRef.current);
          unsavedRef.current = [];
          setStatus((s) =>
            s?.meters ? { ...s, meters: { ...s.meters, unsaved: {} } } : s,
          );
          clipsSent.current = new Map();
          midiSent.current = new Map();
          channelsSent.current = new Map();
          insertsSent.current = new Map();
          setInsertStates({});
          setWaitingClips(NO_IDS);
          setFailedClips(new Map());
        }
        await engine.call('project.set', {
          id: projectRef.current,
          gain: masterGain(next.mix?.masterDb ?? 0),
          mute: masterMuteRef.current || silencedRef.current,
        });
        if (gone()) return;
        // `loadSong` sends the song's tempo: at the practice speed.
        await loadSong(
          engine,
          projectRef.current,
          { ...next, tempo: speedBpm(next.tempo, speedRef.current) },
          partsSent.current,
        );
        if (gone()) return;
        loaded.current = { song: next, fresh: false };
        // The song's mutes again, every time: a frame's first load took
        // them out, and a restarted engine gets back the mix it had then.
        await engine.call('part.mix', {
          project: projectRef.current,
          parts: partMix(next),
        });
        if (gone()) return;
        // Gone clips first: they may free a track's slot for a new channel.
        const kept = await removeGoneClips(
          engine,
          projectRef.current,
          next.clips ?? [],
          clipsSent.current,
        );
        if (gone()) return;
        clipsSent.current = kept;
        const midi = await removeGoneMidi(
          engine,
          projectRef.current,
          next.midi ?? [],
          midiSent.current,
        );
        if (gone()) return;
        midiSent.current = midi;
        const channels = await loadChannels(
          engine,
          projectRef.current,
          next.mix?.channels ?? [],
          channelsSent.current,
          mutedReturns(),
        );
        if (gone()) return;
        channelsSent.current = channels.sent;
        channelFailure.current = channels.failed
          ? t('audio.callFailed', { error: channels.failed })
          : '';
        if (channels.failed) setMessage(channelFailure.current);
        if (gone()) return;
        await sendInserts(next);
        if (gone()) return;
        await sendClips(next);
      });
      queue.current = run.catch(() => {});
      return run;
    },
    [engine, sendClips, sendInserts, partMix, mutedReturns, t],
  );

  // A clip being edited plays as it is now; once it is in its file, the file
  // (the song is read at once then, not after the pause in typing).
  const played = editing?.played ?? null;
  const playedSent = useRef<PlayedEdit | null>(null);
  const songNowRef = useRef(songNow);
  useEffect(() => {
    songNowRef.current = songNow;
  });
  useEffect(() => {
    if (playedSent.current === played) return;
    playedSent.current = played;
    if (!running) return;
    load(songNowRef.current())
      .then(resendClips)
      .catch((e: unknown) =>
        setMessage(t('audio.callFailed', { error: String(e) })),
      );
  }, [running, played, load, resendClips, t]);
  // Clips follow the practice speed (muted unless 100 %), and those whose
  // file has not come are sent again until it has.
  useEffect(() => {
    if (!running) return;
    resendClips().catch((e: unknown) =>
      setMessage(t('audio.callFailed', { error: String(e) })),
    );
  }, [running, speed, resendClips, t]);
  useEffect(() => {
    if (!running || !clipsWaiting) return;
    const timer = window.setInterval(
      () => void resendClips().catch(() => {}),
      WAITING_CLIPS_EVERY_MS,
    );
    return () => window.clearInterval(timer);
  }, [running, clipsWaiting, resendClips]);
  useEffect(() => {
    if (!running || !insertsWaiting) return;
    const timer = window.setInterval(
      () => void resendInserts().catch(() => {}),
      WAITING_CLIPS_EVERY_MS,
    );
    return () => window.clearInterval(timer);
  }, [running, insertsWaiting, resendInserts]);
  useEffect(() => {
    // A stopped engine gets the song again when it runs; the ids stay, so
    // parts the song lost meanwhile are still removed.
    if (!running) {
      loaded.current = { ...loaded.current, song: null };
      partsSent.current = new Map(
        [...partsSent.current.keys()].map((id) => [id, '']),
      );
      // Every clip is sent again when it runs (one the restarted engine
      // could not get back is said then); gone ones are still removed.
      clipsSent.current = new Map(
        [...clipsSent.current.keys()].map((id) => [id, '']),
      );
      midiSent.current = forgetMidi(midiSent.current);
      channelsSent.current = new Map(
        [...channelsSent.current.keys()].map((key) => [key, '']),
      );
      insertsSent.current = new Map(
        [...insertsSent.current.keys()].map((key) => [key, '']),
      );
      return;
    }
    load(engineSong).catch((e: unknown) =>
      setMessage(t('audio.callFailed', { error: String(e) })),
    );
  }, [running, engineSong, load, t]);

  // The sending to SYNCROOM (D8-4) has a level to show too.
  const lively =
    playing || counting !== null || Boolean(running && status?.meters?.send);
  useEffect(() => {
    if (!engine) return;
    let cancelled = false;
    const read = () =>
      showStatus(engine.status(), () => !cancelled).catch(() => {});
    void read();
    const timer = window.setInterval(
      () => void read(),
      lively ? PLAYING_EVERY_MS : IDLE_EVERY_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine, lively, showStatus]);
  const refresh = useCallback(async () => {
    if (engine) await showStatus(engine.status());
  }, [engine, showStatus]);

  // The open song's tempo, whenever the engine runs or the song changes.
  useEffect(() => {
    if (!engine || !running) return;
    void engine
      .call('transport.tempo', { bpm, beatsPerBar: beats })
      .catch(() => {});
  }, [engine, running, bpm, beats]);

  // Leaving the workspace stops the sound and takes the song's parts out.
  useEffect(
    () => () => {
      if (!engine) return;
      if (playingRef.current) {
        void engine.call('transport.stop').catch(() => {});
      }
      if (
        partsSent.current.size > 0 ||
        clipsSent.current.size > 0 ||
        midiSent.current.size > 0 ||
        channelsSent.current.size > 0 ||
        insertsSent.current.size > 0
      ) {
        void engine
          .call('project.remove', { id: projectRef.current })
          .catch(() => {});
      }
      // Nothing of it is sent any more (`silence` may still be called).
      loaded.current = { song: null, fresh: true };
    },
    [engine],
  );

  /** Starts the engine when it does not run, and gives it the latest song. */
  const prepare = useCallback(async () => {
    if (!engine) return;
    let s = status;
    if (s?.state !== 'running') {
      s = await engine.start();
      // Its answer is of when it had started: newer than any read asked for
      // meanwhile.
      await showStatus(Promise.resolve(s));
      if (s.state !== 'running') throw new Error(s.lastExit ?? s.state);
      await engine.call('transport.tempo', { bpm, beatsPerBar: beats });
    }
    // The latest song first, even when a change is still waiting (a song
    // just opened or edited): nothing when it is loaded already.
    await load(songNow());
  }, [engine, status, bpm, beats, load, songNow, showStatus]);

  const send = useCallback(
    async (
      method: EngineMethod,
      params?: Record<string, unknown>,
      wanted?: () => boolean,
    ): Promise<boolean> => {
      if (!engine) return false;
      try {
        await prepare();
        if (wanted && !wanted()) return false;
        await engine.call(method, params);
        await showStatus(engine.status());
        setMessage(channelFailure.current || clipFailure.current);
        return true;
      } catch (e) {
        setMessage(t('audio.callFailed', { error: String(e) }));
        return false;
      }
    },
    [engine, t, prepare, showStatus],
  );

  // Recording: the place the take starts at (the beat ● put the transport
  // on), kept until the take is stored.
  const [recordBusy, setRecordBusy] = useState(false);
  const takePlace = useRef<{ bar: number; beat: number } | null>(null);
  // The song the take was started in: a take stopped after a song switch
  // is not written into the other song.
  const takeSong = useRef<string | null>(null);
  // The track each take goes on, in the order asked for (id null = the
  // 「録音」 track).
  const takeTracks = useRef<{ id: string | null; name: string }[]>([]);
  // … and the MIDI tracks recorded with them (D11).
  const takeMidi = useRef<(WantedMidi & { name: string })[]>([]);
  // … and the clips they are played over, by track: null = no overdub.
  const takeTargets = useRef<Map<string, OverdubTarget> | null>(null);
  const overdubRef = useRef(false);
  useEffect(() => {
    overdubRef.current = overdub;
  }, [overdub]);
  // The take in the meters: seen there, and asked to stop (once is enough
  // when the engine died).
  const takeLife = useRef({ seen: false, asked: false });
  // Plugin windows opened in this song (D7-3b): when one closes (`seen` =
  // the status listed it), its plugin's state is stored and its line names
  // it. Only these: a plugin nobody opened keeps the state its line names.
  const opened = useRef(
    new Map<
      string,
      { who: InsertEditor; song: string | null; seen: boolean }
    >(),
  );
  useEffect(() => {
    opened.current = new Map();
  }, [songKey]);
  const saveState = useCallback(
    async (who: InsertEditor, song: string | null) => {
      if (!engine || !songText) return;
      const hasIt = () =>
        Boolean(
          parseSong(songText.get() ?? '').timeline?.inserts.some(
            (i) => i.id === who.insert && !i.duplicate,
          ),
        );
      // An insert taken out (or moved: a new id) closes its window too.
      if (!hasIt()) return;
      try {
        const { state } = await engine.insertState(who);
        const now = songText.get();
        if (songKeyRef.current !== song || now === null) return;
        const next = withInsertState(now, who.insert, state);
        if (next === null || next === now) return;
        songText.edit(
          (text) => withInsertState(text, who.insert, state) ?? text,
        );
      } catch (e) {
        if (songKeyRef.current === song)
          setMessage(t('audio.insertStateFailed', { error: String(e) }));
      }
    },
    [engine, songText, t],
  );
  // One save of an insert at a time (a window closing while its state is
  // being written at the autosave's time asks once).
  const saving = useRef(new Set<string>());
  const saveOnce = useCallback(
    (who: InsertEditor, song: string | null) => {
      const key = editorKey(who);
      if (saving.current.has(key)) return;
      saving.current.add(key);
      void saveState(who, song).finally(() => saving.current.delete(key));
    },
    [saveState],
  );
  // Plugins changed since their state was written (D7-3b, the meters'
  // `unsaved`): written at the autosave's time — `SAVE_MAX_MS` after the
  // first change, so turning a knob writes at most that often — and on
  // Ctrl+S. Kept as text, so a status read that changes nothing changes
  // nothing.
  const unsavedText =
    running && projectSong === songKey
      ? JSON.stringify(unsavedInserts(status?.meters, project))
      : '[]';
  const unsaved = useMemo(
    () => JSON.parse(unsavedText) as InsertEditor[],
    [unsavedText],
  );
  useEffect(() => {
    unsavedRef.current = unsaved;
  }, [unsaved]);
  const saveUnsaved = useCallback(() => {
    // Until the song is loaded again the engine holds the last song's
    // plugins: nothing of theirs goes into this one.
    if (loaded.current.fresh) return;
    for (const who of unsavedRef.current) saveOnce(who, songKeyRef.current);
  }, [saveOnce]);
  // Every `SAVE_MAX_MS` while something is unsaved (a knob turned on
  // between two status reads keeps the list as it was: still written).
  const hasUnsaved = unsaved.length > 0;
  useEffect(() => {
    if (!hasUnsaved) return;
    const timer = setInterval(saveUnsaved, SAVE_MAX_MS);
    return () => clearInterval(timer);
  }, [hasUnsaved, saveUnsaved, songKey]);
  // Plugins' faults (D7-3b): the desktop stops an insert that took the
  // engine down twice in a minute, or runs it without plugins after a death
  // while it was given everything back. Every chain is sent again when that
  // changes (the desktop answers those `crashed`, and runs them again after
  // 「エンジンを再起動」).
  // Kept as text, so a status read that changes nothing changes nothing.
  const faults = JSON.stringify([
    (status?.stopped ?? []).filter((s) => s.project === project),
    status?.withoutPlugins ?? false,
  ]);
  const faultsSeen = useRef(faults);
  useEffect(() => {
    if (faultsSeen.current === faults) return;
    faultsSeen.current = faults;
    insertsSent.current = new Map(
      [...insertsSent.current.keys()].map((key) => [key, '']),
    );
    if (running) void resendInserts().catch(() => {});
  }, [faults, running, resendInserts]);
  const shownStates = useMemo(() => {
    const [stopped, withoutPlugins] = JSON.parse(faults) as [
      InsertEditor[],
      boolean,
    ];
    if (!withoutPlugins && stopped.length === 0) return insertStates;
    const isStopped = (key: string, id: string) =>
      withoutPlugins ||
      stopped.some(
        (s) =>
          s.insert === id &&
          (s.kind === 'master' ? 'master' : chainKey(s.kind, s.id ?? '')) ===
            key,
      );
    const out: Record<string, readonly InsertState[]> = {};
    for (const [key, list] of Object.entries(insertStates)) {
      // What never reached the engine stays as it is said.
      out[key] = list.map((i) =>
        i.state !== 'missing' && i.state !== 'waiting' && isStopped(key, i.id)
          ? { ...i, state: 'crashed' }
          : i,
      );
    }
    return out;
  }, [insertStates, faults]);
  const crashedIn = status?.crashedIn ?? null;
  const restarting = status?.state === 'restarting' || status?.state === 'down';
  // The insert the engine is restarting from, as text (see `faults`).
  const crashedHere =
    restarting && crashedIn?.project === project ? crashedIn.insert : '';
  const faultNotice = useMemo(() => {
    const [stopped, withoutPlugins] = JSON.parse(faults) as [
      InsertEditor[],
      boolean,
    ];
    if (!withoutPlugins && stopped.length === 0 && !crashedHere) return '';
    const inserts = parseSong(songText?.get() ?? '').timeline?.inserts ?? [];
    const nameOf = (id: string) => {
      const insert = inserts.find((i) => i.id === id && !i.duplicate);
      return insert?.name || insert?.plugin || id;
    };
    const notes: string[] = [];
    if (withoutPlugins) notes.push(t('audio.withoutPlugins'));
    else if (stopped.length > 0)
      notes.push(
        t('audio.pluginStopped', {
          name: stopped.map((s) => nameOf(s.insert)).join('・'),
        }),
      );
    if (crashedHere)
      notes.push(t('audio.pluginCrashed', { name: nameOf(crashedHere) }));
    return notes.join(' · ');
  }, [faults, crashedHere, songText, t]);
  const unsavedNotice = useMemo(() => {
    if (unsaved.length === 0) return '';
    const inserts = parseSong(songText?.get() ?? '').timeline?.inserts ?? [];
    const names = unsaved.map((who) => {
      const insert = inserts.find((i) => i.id === who.insert && !i.duplicate);
      return insert?.name || insert?.plugin || who.insert;
    });
    return t('audio.pluginUnsaved', { name: [...new Set(names)].join('・') });
  }, [unsaved, songText, t]);
  const editorsNow = running ? status?.editors : undefined;
  useEffect(() => {
    // A stopped (crashed) engine closed every window and has no state to
    // give: nothing is saved.
    if (!running) {
      opened.current = new Map();
      return;
    }
    const open = new Set(
      (editorsNow ?? []).filter((e) => e.project === project).map(editorKey),
    );
    for (const [key, entry] of opened.current) {
      if (open.has(key)) {
        if (!entry.seen) opened.current.set(key, { ...entry, seen: true });
        continue;
      }
      if (!entry.seen) continue;
      opened.current.delete(key);
      saveOnce(entry.who, entry.song);
    }
  }, [editorsNow, running, saveOnce, project]);
  // Ctrl+S also stores the states of the windows still open and of every
  // plugin changed since (the editor's own handler saves the song first;
  // these lines go with the next save).
  useEffect(() => {
    if (!running) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isSaveShortcut(e)) return;
      for (const entry of opened.current.values()) {
        if (entry.seen) saveOnce(entry.who, entry.song);
      }
      saveUnsaved();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [running, saveOnce, saveUnsaved]);
  // Going on without a gap (#240), the song's plugins go with it: what they
  // changed is written shortly before its end.
  const nearEnd =
    ahead.reserved &&
    playing &&
    tickAt((status?.meters?.seconds ?? 0) + SAVE_BEFORE_END_S, bpm) >=
      (engineSong?.endTick ?? Infinity);
  useEffect(() => {
    if (nearEnd) saveUnsaved();
  }, [nearEnd, saveUnsaved]);
  const onWentOnRef = useRef(onWentOn);
  useEffect(() => {
    onWentOnRef.current = onWentOn;
  });
  const { wentOn } = ahead;
  useEffect(() => {
    if (wentOn) onWentOnRef.current?.();
  }, [wentOn]);
  const recordingMeters = status?.meters?.recording ?? null;
  // A take is started or stopped once at a time (`recordBusy` shows only
  // with the next render): a second stop would fail, and say so over the
  // first one's outcome.
  const taskRunning = useRef(false);
  // Counts the songs left: a take whose song went while it was starting.
  const songsLeft = useRef(0);
  // A take runs: from its start on, before the meters say so.
  const recordingRef = useRef(false);
  // Its count-in is over: there is something to store.
  const startedRef = useRef(false);
  // In the commit that shows it: 「録音を止める」 may be pressed right after.
  useLayoutEffect(() => {
    startedRef.current = Boolean(recordingMeters?.started);
  }, [recordingMeters]);
  const stopTake = useCallback(async () => {
    if (!engine || taskRunning.current) return;
    taskRunning.current = true;
    takeLife.current.asked = true;
    setRecordBusy(true);
    // Hashing and copying long takes can take a while (not after a count-in
    // that was stopped: nothing is kept then).
    if (startedRef.current) setMessage(t('workspace.record.saving'));
    try {
      const done = await engine.recordStop();
      recordingRef.current = false;
      const at = takePlace.current;
      const inSong = takeSong.current;
      const tracks = takeTracks.current;
      const played = takeMidi.current;
      const over = takeTargets.current;
      takePlace.current = null;
      takeSong.current = null;
      takeTracks.current = [];
      takeMidi.current = [];
      takeTargets.current = null;
      // The files are stored: a status that cannot be read loses no take.
      await showStatus(engine.status()).catch(() => {
        // What was asked for while it recorded would show the take again.
        reads.current.shown = reads.current.asked;
        setStatus((s) =>
          s?.meters ? { ...s, meters: { ...s.meters, recording: null } } : s,
        );
      });
      // Why it stopped by itself: said next to what became of the take.
      const stopped = done.error
        ? [t('workspace.record.stopped', { error: done.error })]
        : [];
      const say = (text: string, all = text) => {
        const [short, full] = [text, all].map((s) =>
          [...stopped, s].filter(Boolean).join(' '),
        ) as [string, string];
        setLongMessage({ short, full });
        setMessage(short);
      };
      if (isCancelled(done)) {
        say(done.error ? '' : t('workspace.record.cancelled'));
        return;
      }
      const to = done.takes.map((take, i) => ({
        take,
        track: tracks[i] ?? { id: null, name: '' },
      }));
      const lost = to.flatMap(({ take, track }) =>
        isStored(take) ? [] : [{ take, track }],
      );
      const placed = to.flatMap(({ take, track }) =>
        isStored(take) ? [{ blob: take.blob, track: track.id }] : [],
      );
      const audioLost = (list: typeof firstOf) =>
        lost.length === 0
          ? ''
          : t(
              lost.some(({ track }) => track.id !== null)
                ? 'workspace.record.notStoredTracks'
                : 'workspace.record.notStored',
              {
                tracks: list(
                  lost.map(({ track }) => trackNames([track.name], t)),
                  t,
                ),
                error: [...new Set(lost.map(({ take }) => take.error))].join(
                  ', ',
                ),
                path: list(
                  lost.map(({ take }) => take.path),
                  t,
                ),
              },
            );
      // The MIDI tracks: stored, silent (nothing was played) or lost.
      const midi = (done.midi?.tracks ?? []).map((made) => ({
        made,
        want: played.find((x) => x.track === made.track),
      }));
      const nameOf = ({ made, want }: (typeof midi)[number]) =>
        trackNames([want?.name ?? made.track], t);
      const midiClips = midi.flatMap(({ made, want }): PlacedMidi[] => {
        if (!('blob' in made || 'passes' in made)) return [];
        const files: { blob: string; pass?: number }[] =
          'passes' in made ? made.passes : [{ blob: made.blob }];
        return files.map((file) => ({
          ...file,
          track: made.track,
          name: want?.name ?? made.track,
          sound: want?.sound ?? 'chords',
          kit: made.kit ?? want?.kit,
        }));
      });
      const laid = midi.map(({ made }) =>
        'passes' in made
          ? made.passes.length
          : 'blob' in made
            ? (made.laid ?? 1)
            : 0,
      );
      const silent = midi.filter(({ made }) => 'empty' in made);
      const midiLost = midi.filter(({ made }) => 'error' in made);
      const notStored = (list: typeof firstOf) =>
        [
          audioLost(list),
          midiLost.length > 0 &&
            t('workspace.record.midiNotStored', {
              tracks: list(midiLost.map(nameOf), t),
              error: [
                ...new Set(
                  midiLost.flatMap(({ made }) =>
                    'error' in made ? [made.error] : [],
                  ),
                ),
              ].join(', '),
              path: done.midi?.path ?? '',
            }),
          silent.length > 0 &&
            t('workspace.record.midiEmpty', {
              tracks: list(silent.map(nameOf), t),
            }),
        ]
          .filter(Boolean)
          .join(' ');
      if (placed.length === 0 && midiClips.length === 0) {
        say(notStored(firstOf), notStored(allOf));
        return;
      }
      // Overdubbed: each into the clip it was played over. One that cannot be
      // merged stays a clip of its own, and nothing played is lost.
      const added = new Map<PlacedMidi, TakeWritten['added'][number]>();
      const alone: { name: string; why: string }[] = [];
      await Promise.all(
        midiClips.map(async (clip) => {
          const target = over?.get(clip.track);
          if (!target) return;
          const { range, line, id, at: from } = target;
          clip.into = { line, blob: range.blob, len: range.len };
          // Changed, or gone, since the recording began.
          if (!intoClip(parseSong(songText?.get() ?? ''), clip)) {
            clip.into = undefined;
            return;
          }
          try {
            const both = await engine.mergeMidi(range, clip.blob, from);
            if ('waiting' in both)
              throw new Error(t('workspace.record.notHere'));
            clip.into = { line, blob: both.blob, len: both.len };
            added.set(clip, { clip: id, notes: both.added });
          } catch (e) {
            clip.into = undefined;
            const why = e instanceof Error ? e.message : String(e);
            alone.push({ name: clip.name, why });
          }
        }),
      );
      const sameSong = inSong === songKeyRef.current;
      const wrote: { take?: TakeWritten } = {};
      const written =
        sameSong &&
        songText?.edit((text) => {
          const song = parseSong(text);
          const engineSong = songToEngine(song);
          const place = at ?? placeOfTick(engineSong, done.tick);
          // A clip changed while it was merged: what was played is a new one.
          const isIn = (c: PlacedMidi) => intoClip(song, c) !== undefined;
          const after = addTakes(
            text,
            song,
            engineSong,
            done,
            placed,
            place,
            t('workspace.record.trackName'),
            {
              len: done.midi?.len ?? 0,
              clips: midiClips,
              overdub: over !== null,
            },
          );
          wrote.take = {
            before: text,
            after,
            tracks: [
              ...placed.map(
                ({ track }) =>
                  song.timeline?.tracks.find((x) => x.id === track)?.name ||
                  t('workspace.record.trackName'),
              ),
              ...new Set(midiClips.filter((c) => !isIn(c)).map((c) => c.name)),
            ],
            muted: mutedBetween(song, parseSong(after)),
            added: midiClips.flatMap((c) => (isIn(c) && added.get(c)) || []),
            // One pass is a take like any.
            ...(Math.max(0, ...laid) > 1 && {
              loop: { passes: Math.max(...laid), overdub: over !== null },
            }),
          };
          return after;
        });
      const { take } = wrote;
      // The same notes again leave the text as it was: nothing to undo.
      if (written && take) setTaken(take.before === take.after ? null : take);
      const outcome = (list: typeof firstOf) =>
        !written
          ? t('workspace.record.notWritten', {
              blob: list(
                [...placed, ...midiClips].map((p) => p.blob),
                t,
              ),
            })
          : done.dropped > 0
            ? t('workspace.record.dropped', { frames: String(done.dropped) })
            : (placed.length > 0 && done.measured === false) ||
                (midiClips.length > 0 && done.midi?.measured === false)
              ? t('workspace.record.notMeasured')
              : '';
      const notMerged =
        written && alone.length > 0
          ? t('workspace.record.notMerged', {
              tracks: trackNames(
                alone.map((x) => x.name),
                t,
              ),
              error: [...new Set(alone.map((x) => x.why))].join(', '),
            })
          : '';
      const both = (list: typeof firstOf) =>
        [notStored(list), notMerged, outcome(list)].filter(Boolean).join(' ');
      say(both(firstOf), both(allOf));
    } catch (e) {
      // Where the takes go is kept: if it still records, ■ can try again.
      const now = await showStatus(engine.status()).catch(() => null);
      if (now) {
        recordingRef.current = Boolean(now.meters?.recording);
        // Nothing to try again: the engine lost it.
        if (!recordingRef.current) takePlace.current = null;
      }
      setMessage(t('workspace.record.stopFailed', { error: String(e) }));
    } finally {
      taskRunning.current = false;
      setRecordBusy(false);
    }
  }, [engine, songText, t, showStatus]);

  const startTake = useCallback(async () => {
    if (!engine || taskRunning.current) return;
    taskRunning.current = true;
    setRecordBusy(true);
    const left = songsLeft.current;
    const songGone = () => songsLeft.current !== left;
    let wanted: { id: string | null; name: string; channels: number[] }[] = [];
    let wantedMidi: (WantedMidi & { name: string })[] = [];
    try {
      await prepare();
      if (songGone()) return;
      const song = loaded.current.song;
      if (!song) throw new Error(t('workspace.record.noSong'));
      // The armed tracks the song still has, in its order, each with its
      // input; R on one it no longer has goes off.
      const armedNow = (song.trackIds ?? []).filter((id) =>
        armedRef.current.includes(id),
      );
      if (armedNow.length < armedRef.current.length) {
        armedRef.current = armedNow;
        setArmedState(armedNow);
      }
      if (armedNow.length > 0) {
        const settings = await engine.audioSettings();
        if (songGone()) return;
        const names = parseSong(songText?.get() ?? '').timeline?.tracks ?? [];
        const nameOf = (id: string) =>
          names.find((x) => x.id === id)?.name || id;
        const midi = (song.midi ?? []).filter((m) => armedNow.includes(m.id));
        const heard = midi.map(({ id, sound, kit }) => ({
          project: projectRef.current,
          track: id,
          device:
            trackMidiFor(settings.trackMidi, songKeyRef.current, id)?.device ??
            null,
          sound,
          ...(kit ? { kit } : {}),
          name: nameOf(id),
        }));
        const deaf = heard.filter((x) => x.device === null);
        if (deaf.length > 0) {
          setMessage(
            t('workspace.record.noInstrument', {
              tracks: trackNames(
                deaf.map((x) => x.name),
                t,
              ),
            }),
          );
          return;
        }
        wantedMidi = heard.flatMap(({ device, ...x }) =>
          device === null ? [] : [{ ...x, device }],
        );
        const audioIds = armedNow.filter(
          (id) => !midi.some((m) => m.id === id),
        );
        wanted = audioIds.map((id) => ({
          id,
          name: nameOf(id),
          channels: channelsOf(
            songKeyRef.current === null
              ? FIRST_INPUT
              : trackInputFor(settings, songKeyRef.current, id),
          ),
        }));
      } else {
        wanted = [{ id: null, name: '', channels: channelsOf(FIRST_INPUT) }];
      }
      // R may have been changed since ● was pressed.
      if (speedRef.current !== 100 && wanted.length > 0) {
        setMessage(t('workspace.record.speedOnly'));
        return;
      }
      const shared = sharedInput(wanted);
      if (shared.length > 0) {
        setMessage(
          t('workspace.record.sameInput', {
            tracks: trackNames(
              shared.map((x) => x.name),
              t,
            ),
          }),
        );
        return;
      }
      // A clip line keeps only a beat's start: the take starts on one.
      const now = (await engine.status()).meters;
      // Over the loop only MIDI alone: from its first beat.
      const loop =
        wantedMidi.length > 0 && wanted.length === 0 && now?.loop
          ? loopTicks(now.loop, beats)
          : null;
      if (songGone()) return;
      const settled = await editingRef.current?.settle();
      if (songGone()) return;
      if (settled === false) {
        // What is played over it would go onto the clip as it was.
        setMessage(t('workspace.record.clipNotSaved'));
        return;
      }
      const place = placeOfTick(
        song,
        loop ? loop.start : tickAt(now?.seconds ?? 0, bpm),
      );
      if (songGone()) return;
      await engine.call('transport.seek', {
        seconds: secondsAt(tickOf(song, place), bpm),
      });
      if (songGone()) return;
      const inSong = songKeyRef.current;
      let over: Map<string, OverdubTarget> | null = null;
      if (overdubRef.current) {
        const written = parseSong(songText?.get() ?? '');
        const targets = wantedMidi.map(
          ({ track }) =>
            [
              track,
              overdubTarget(written, songToEngine(written), track, place),
            ] as const,
        );
        over = new Map(targets.flatMap(([id, x]) => (x ? [[id, x]] : [])));
      }
      const started = await engine.recordStart(
        wanted.map(({ channels }) => ({ channels })),
        wantedMidi.map(({ project, track, device, sound, kit }) => ({
          project,
          track,
          device,
          sound,
          kit,
        })),
        loop && { overdub: overdubRef.current },
      );
      recordingRef.current = true;
      takeLife.current = { seen: false, asked: false };
      takePlace.current = place;
      takeSong.current = inSong;
      takeTracks.current = wanted;
      takeMidi.current = wantedMidi;
      takeTargets.current = over;
      await showStatus(engine.status()).catch(() => {});
      setMessage(
        started.channelFallback
          ? t('workspace.record.channelFallback', {
              channel: String(wanted[0].channels[0]),
              input: started.input ?? '',
            })
          : '',
      );
    } catch (e) {
      // The engine names the channels the input lacks: whose they are.
      const missing = missingChannels(e);
      const lacking = wanted.filter(
        (x) => x.id !== null && x.channels.some((c) => missing.includes(c)),
      );
      const away = awayInstrument(e);
      setMessage(
        inputFault(e) === 'cancelled'
          ? t('workspace.record.cancelled')
          : away !== null
            ? t('workspace.record.instrumentAway', {
                tracks: trackNames(
                  wantedMidi
                    .filter((x) => x.device === away)
                    .map((x) => x.name),
                  t,
                ),
                device: away,
              })
            : lacking.length > 0
              ? t('workspace.record.missingChannels', {
                  tracks: trackNames(
                    lacking.map((x) => x.name),
                    t,
                  ),
                  channels: missing.join(', '),
                })
              : t('workspace.record.failed', { error: engineErrorText(e, t) }),
      );
    } finally {
      taskRunning.current = false;
      setRecordBusy(false);
    }
    // The song was left before the take ran: nobody else stops it.
    if (recordingRef.current && songGone()) await stopTake();
  }, [engine, prepare, bpm, beats, t, stopTake, songText, showStatus]);

  // A take that stopped by itself (its 60 minutes, a file that cannot be
  // written on) is stored like any.
  const limitSeen = useRef(false);
  useEffect(() => {
    const ended = recordingMeters?.limited || recordingMeters?.failed;
    if (ended && !recordBusy && !limitSeen.current) {
      limitSeen.current = true;
      void stopTake();
    }
    if (!recordingMeters) limitSeen.current = false;
  }, [recordingMeters, recordBusy, stopTake]);

  // An engine that died took the recording with it: asked for all the same,
  // which says where what was recorded until then is.
  const engineDown = status !== null && status.state !== 'running';
  useEffect(() => {
    const life = takeLife.current;
    if (recordingMeters) life.seen = true;
    else if (
      takePlace.current &&
      !recordBusy &&
      !life.asked &&
      (life.seen || engineDown)
    )
      void stopTake();
  }, [recordingMeters, recordBusy, engineDown, stopTake]);

  // Leaving the workspace or switching songs stops a take (the mic
  // closes) and stores it; only the song it began in gets its line.
  useEffect(() => {
    recordingRef.current = Boolean(recordingMeters);
  }, [recordingMeters]);
  const stopTakeRef = useRef(stopTake);
  useEffect(() => {
    stopTakeRef.current = stopTake;
  }, [stopTake]);
  useEffect(
    () => () => {
      songsLeft.current += 1;
      if (recordingRef.current) void stopTakeRef.current();
    },
    [songKey],
  );
  // While a take runs the engine refuses the transport: so do we.
  const taking = Boolean(recordingMeters) || recordBusy;
  const onlyMidi =
    armed.length > 0 &&
    armed.every((id) => engineSong?.midi?.some((m) => m.id === id));
  const recordable = !altered && (speed === 100 || onlyMidi);
  // While a song fades out before the next one nothing starts in it.
  const leaving = useRef(false);

  const recording: WorkspaceEngine['recording'] = recordBusy
    ? 'busy'
    : recordingMeters
      ? recordingMeters.started
        ? 'running'
        : 'countingIn'
      : null;
  const loopNow = status?.meters?.loop;
  const loopStart = loopNow ? loopTicks(loopNow, beats).start : 0;
  const loopEnd = loopNow ? loopTicks(loopNow, beats).end : 0;
  const loop = useMemo(
    () => (loopEnd > 0 ? { start: loopStart, end: loopEnd } : null),
    [loopStart, loopEnd],
  );
  const recordingPass = recordingMeters?.pass ?? null;
  const recordedSeconds =
    recordingMeters?.started && status?.meters
      ? Math.max(
          0,
          status.meters.seconds -
            secondsAt(
              recordingMeters.tick -
                ((recordingPass ?? 1) - 1) * (loopEnd - loopStart),
              bpm,
            ),
        )
      : 0;

  /**
   * Sends the loaded song's mix again: the parts' (`part.mix`), and the
   * clips' when `clips` (a track's M / a solo). A stopped engine gets it
   * with the song when it runs: no song is loaded then. The queue decides
   * that, not the page's `running`, which comes later than the first load
   * (#318: a mute pressed in between was lost).
   */
  const remix = useCallback(
    (clips: boolean) => {
      if (!engine) return;
      const run = queue.current.then(async () => {
        const loadedSong = loaded.current.song;
        if (!loadedSong) return;
        const at = projectRef.current;
        await engine.call('part.mix', {
          project: at,
          parts: partMix(loadedSong),
        });
        // The next song went on meanwhile (#240): these are not its clips.
        // Nor when the engine stopped or another song was opened.
        if (
          clips &&
          projectRef.current === at &&
          loaded.current.song === loadedSong
        )
          await sendClips(loadedSong);
      });
      queue.current = run.catch(() => {});
      run.catch((e: unknown) =>
        setMessage(t('audio.callFailed', { error: String(e) })),
      );
    },
    [engine, t, partMix, sendClips],
  );
  const { remix: remixNext } = ahead;
  const setMutes = useCallback(
    (next: PartMutes) => {
      mutesRef.current = next;
      setMutesState(next);
      remix(false);
      remixNext();
    },
    [remix, remixNext],
  );
  const setTrackMutes = useCallback(
    (next: PartMutes) => {
      trackMutesRef.current = next;
      setTrackMutesState(next);
      remix(true);
    },
    [remix],
  );
  /**
   * Runs `job` in the queue; a failure is said. A job checks itself that
   * a song is loaded (as in `remix`).
   */
  const enqueue = useCallback(
    (job: () => Promise<void>) => {
      if (!engine) return;
      const run = queue.current.then(job);
      queue.current = run.catch(() => {});
      run.catch((e: unknown) =>
        setMessage(t('audio.callFailed', { error: String(e) })),
      );
    },
    [engine, t],
  );
  const setReturnMutes = useCallback(
    (next: PartMutes) => {
      returnMutesRef.current = next;
      setReturnMutesState(next);
      enqueue(async () => {
        const loadedSong = loaded.current.song;
        if (!engine || !loadedSong) return;
        const at = projectRef.current;
        const result = await loadChannels(
          engine,
          projectRef.current,
          loadedSong.mix?.channels ?? [],
          channelsSent.current,
          mutedReturns(),
        );
        if (projectRef.current !== at || loaded.current.song !== loadedSong)
          return;
        channelsSent.current = result.sent;
        channelFailure.current = result.failed
          ? t('audio.callFailed', { error: result.failed })
          : '';
        if (result.failed) setMessage(channelFailure.current);
      });
    },
    [enqueue, engine, mutedReturns, t],
  );
  const setMasterMute = useCallback(
    (on: boolean) => {
      masterMuteRef.current = on;
      setMasterMuteState(on);
      const at = projectRef.current;
      enqueue(async () => {
        // A load gives it with the song.
        if (!loaded.current.song) return;
        // The next song went on meanwhile (#240): `at` is no longer the open
        // song's, and `project.set` would make it again once it is removed.
        if (projectRef.current !== at) return;
        await engine?.call('project.set', {
          id: at,
          mute: on || silencedRef.current,
        });
      });
    },
    [enqueue, engine],
  );
  const silence = useCallback(
    (on: boolean) => {
      silencedRef.current = on;
      const run = queue.current.then(async () => {
        // A load gives it with the song.
        if (!engine || !loaded.current.song) return;
        await engine.call('project.set', {
          id: projectRef.current,
          mute: masterMuteRef.current || silencedRef.current,
        });
      });
      queue.current = run.catch(() => {});
      return run;
    },
    [engine],
  );
  // What `preview` still has to send (the latest of each), and whether a
  // job sending it is in the queue.
  const previews = useRef(new Map<string, Record<string, unknown>>());
  const previewing = useRef(false);
  const preview = useCallback(
    (target: EngineChannel | { kind: 'master'; gain: number }) => {
      if (!engine || !running) return;
      if (target.kind === 'master') {
        previews.current.set('master', {
          id: projectRef.current,
          gain: masterGain(target.gain),
        });
      } else {
        previews.current.set(
          channelKey(target),
          channelParams(
            projectRef.current,
            target,
            Object.hasOwn(returnMutesRef.current, target.id) &&
              Boolean(returnMutesRef.current[target.id]),
          ),
        );
      }
      if (previewing.current) return;
      previewing.current = true;
      enqueue(async () => {
        try {
          while (previews.current.size > 0) {
            const batch = [...previews.current];
            previews.current.clear();
            for (const [key, params] of batch) {
              // A load gives it with the song.
              if (!loaded.current.song) continue;
              const master = key === 'master';
              // Not into the project of a song that ended (#240).
              const at = master ? params.id : params.project;
              if (at !== projectRef.current) continue;
              await engine.call(master ? 'project.set' : 'channel.set', params);
            }
          }
        } finally {
          previewing.current = false;
        }
      });
    },
    [engine, running, enqueue],
  );
  // A stopped engine or another song forgets what was still to preview.
  useEffect(() => {
    previews.current.clear();
  }, [running, songKey]);
  const takingRef = useRef(false);
  useLayoutEffect(() => {
    takingRef.current = taking;
  }, [taking]);
  const setArmed = useCallback((ids: readonly string[]) => {
    if (takingRef.current) return;
    armedRef.current = ids;
    setArmedState(ids);
  }, []);
  const setOverdub = useCallback((on: boolean) => {
    if (!takingRef.current) setOverdubState(on);
  }, []);
  const setSolo = useCallback(
    (next: readonly RowKey[]) => {
      if (next.length === 0 && soloRef.current.length === 0) return;
      soloRef.current = next;
      setSoloState(next);
      remix(true);
    },
    [remix],
  );

  return {
    project,
    next: ahead.state,
    nextReserved: ahead.reserved,
    status,
    refresh,
    playing,
    bpm,
    beats,
    song: engineSong,
    message: [faultNotice, unsavedNotice, message].filter(Boolean).join(' · '),
    messageDetail: [
      faultNotice,
      unsavedNotice,
      message && longMessage.short === message ? longMessage.full : message,
    ]
      .filter(Boolean)
      .join(' · '),
    play: async (countIn = 0, wanted) =>
      !taking &&
      !leaving.current &&
      send('transport.play', countIn > 0 ? { countIn } : undefined, wanted),
    counting,
    // ■ also ends a take, like ● again.
    stop: () => {
      if (recordBusy) return;
      if (recordingMeters) void stopTake();
      else void send('transport.stop');
    },
    toStart: () => {
      if (!taking && !leaving.current)
        void send('transport.seek', { seconds: 0 });
    },
    setClick: (on) => {
      if (!taking) void send('transport.click', { on });
    },
    setLoop: (range) => {
      if (taking || leaving.current) return;
      if (!range) {
        void send('transport.loop', { on: false });
        return;
      }
      const r = loopRange(range.first, range.last);
      if (r) void send('transport.loop', { on: true, ...r });
    },
    seek: (seconds) => {
      if (!taking && !leaving.current)
        void send('transport.seek', { seconds: Math.max(0, seconds) });
    },
    mutes,
    setMutes,
    trackMutes,
    setTrackMutes,
    solo,
    setSolo,
    speed,
    setSpeed: (pct) => {
      if (!taking) setSpeedState(clampSessionSpeed(pct));
    },
    recording,
    recordedSeconds,
    loop,
    recordingPass,
    record: () => {
      if (recordBusy || leaving.current) return;
      if (recordingMeters) void stopTake();
      else if (recordable && !playing && !counting) void startTake();
    },
    altered,
    recordable,
    leaveSong: async (fadeMs = LEAVE_FADE_MS) => {
      if (taking || leaving.current) return false;
      if (!engine || !running) return true;
      leaving.current = true;
      try {
        let now = await engine.status();
        if (now.meters?.recording) return false;
        // Where it goes is decided here, not at the song's end.
        await ahead.drop();
        if (now.meters?.playing) {
          await engine.call('transport.stop', { fadeMs });
          await new Promise((r) => setTimeout(r, fadeMs + 50));
          now = await engine.status();
          // Late callbacks: at once then.
          if (now.meters?.playing) await engine.call('transport.stop');
        } else if (now.meters?.countIn) await engine.call('transport.stop');
        if (now.meters?.loop)
          await engine.call('transport.loop', { on: false });
        await engine.call('transport.seek', { seconds: 0 });
        await showStatus(engine.status());
      } catch (e) {
        // The next song opens anyway (the engine may be restarting).
        setMessage(t('audio.callFailed', { error: String(e) }));
      } finally {
        leaving.current = false;
      }
      return true;
    },
    armed,
    setArmed,
    overdub,
    setOverdub,
    taken,
    returnMutes,
    setReturnMutes,
    masterMute,
    setMasterMute,
    silence,
    preview,
    // A stopped engine runs no insert (a restarted one answers again).
    insertStates: running ? shownStates : NO_STATES,
    waitingClips: running ? waitingClips : NO_IDS,
    failedClips: running ? [...failedClips.keys()] : NO_IDS,
    unsavedInserts: unsaved,
    prepare,
    measureLoudness: async () => {
      if (!engine) throw new Error('no engine');
      await prepare();
      const song = loaded.current.song;
      if (!song) throw new Error('no song');
      return (await engine.call('loudness.measure', {
        project: projectRef.current,
        // As `loadSong` sends it (the engine takes 20–400).
        bpm: Math.max(20, Math.min(400, song.tempo)),
        clips: (song.clips ?? []).filter((c) => !c.mute).map((c) => c.id),
      })) as LoudnessMeasured;
    },
    openEditor: async (kind, id, insert, title) => {
      if (!engine || !running) return;
      const who: InsertEditor = {
        project: projectRef.current,
        kind,
        ...(kind === 'master' ? {} : { id }),
        insert,
      };
      const key = editorKey(who);
      if (!opened.current.has(key))
        opened.current.set(key, { who, song: songKeyRef.current, seen: false });
      try {
        await engine.call('insert.editor', {
          project: projectRef.current,
          kind,
          ...(kind === 'master' ? {} : { id }),
          insert,
          open: true,
          title,
        });
      } catch (e) {
        if (opened.current.get(key)?.seen === false) opened.current.delete(key);
        throw e;
      }
      // The status lists the window at once, so closing it (or Ctrl+S)
      // right after still stores its state.
      await showStatus(engine.status());
    },
  };
}
