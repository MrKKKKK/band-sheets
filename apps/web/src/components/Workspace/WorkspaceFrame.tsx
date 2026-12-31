/**
 * The desktop app's workspace frame (#216, D1; canvas 「ICE デスクトップUI案」
 * → 改訂A and 画面一覧と遷移, docs/ice-decisions.md §6): one song open at a
 * time.
 *
 * - Top: the transport band on the audio engine (D5-1b, #231: ▶ / ■, ⏮,
 *   ⟲ loop with its bars, クリック; ● records a take (D6-2): stopped and
 *   at 100 % only, the loop / seek / ⏮ wait while it records), the mode switch
 *   (セッション comes with D5-3) and the save place.
 * - Left: the activity bar switching the views (アレンジ / MIX / ブラウザ are
 *   disabled until their stage), then the project list as a side view.
 * - Bottom: the engine's status line (its state, rate and method).
 * - Session mode (D5-3a, #231; canvas SessionStudio): the activity bar and
 *   the side view give way to the section strip above the view (the
 *   viewer = the performance panel) and the parts-and-scenes panel on the
 *   right; the number keys 1–9 mute / unmute the parts (the click last),
 *   and mapped MIDI controls run the session actions (D5-3b).
 * - The pop-out (D5-3c): 「⧉ ポップアウト」 at the end of the section strip
 *   puts the performance panel in its own window (`screens/PopoutScreen`);
 *   this frame keeps the engine and sends it the song and the transport
 *   (`usePopoutHost`), forwards the viewer's MIDI actions, and shows a note
 *   with 「この窓に戻す」 where the viewer was.
 *
 * - The アレンジ view (D6-3a): `components/Arrange/ArrangeView` over the
 *   view (the editor stays mounted, hidden, as `children`), on this
 *   frame's engine: its playhead, seeks and the rows' M / S.
 *
 * - The MIX view (D7-1): `components/Mix/MixView` the same way, with the
 *   same M / S; its faders go to the engine while they move
 *   (`audio.preview`). The arrange inspector's 「MIX で開く」 opens it on that
 *   channel. The status line adds the engine's CPU there.
 *
 * - Playing with SYNCROOM (D8-4, #283): 「SYNCROOM と併用」 in the top band
 *   (in 制作 only while on), and while it is on 「自分の送出」 in place of
 *   パートとシーン. The sending is not the song's: another song or 制作 keeps
 *   it (push to talk is let go of).
 *
 * The view itself is `children`; it gets `--app-height` (the room left
 * between the bands), which the screens use instead of the window height.
 */

import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ArrangeView } from '../Arrange/ArrangeView';
import { MixView } from '../Mix/MixView';
import { NextSongLine } from '../Session/NextSongLine';
import { SetSongs } from '../Session/SetSongs';
import { SessionPanel } from '../Session/SessionPanel';
import { SessionStrip } from '../Session/SessionStrip';
import { SendPanel } from '../Syncroom/SendPanel';
import { SyncroomSwitch } from '../Syncroom/SyncroomSwitch';
import { useSyncroom } from '../../hooks/useSyncroom';
import { useT } from '../../hooks/useT';
import { useWorkspaceEngine } from '../../hooks/useWorkspaceEngine';
import {
  AUDIO_STATE_LABELS,
  barBeatTick,
  sampleRateLabel,
} from '../../lib/engine/audioSettings';
import type { EngineCommands } from '../../lib/engine/engine';
import { SYNCROOM_FOOTER } from '../../lib/engine/syncroom';
import type { DesktopSettingsPage } from '../../lib/desktopSettingsPages';
import type { EnginePart } from '../../lib/engine/songParts';
import type { SongTextSource } from '../../lib/engine/songText';
import {
  carriedMutes,
  type PartMutes,
  type SessionScene,
  numberKeyIndex,
  secondsAt,
  sectionIndexAt,
  songProgress,
  tickAt,
  runSessionAction,
  togglePart,
} from '../../lib/engine/session';
import { useMidi, useMidiActions } from '../../hooks/useMidiActions';
import { useMidiEditor } from '../../hooks/useMidiEditor';
import { useLiveMidi } from '../../hooks/useLiveMidi';
import { useMidiMonitor } from '../../hooks/useMidiMonitor';
import { useMidiMappings } from '../../hooks/useMidiMappings';
import {
  MIDI_ACTIONS,
  isSessionAction,
  isSetAction,
  isViewerAction,
  triggerLabel,
  type MidiAction,
} from '../../lib/midi/midi';
import type { SetPlayContext } from '../../lib/setPlay';
import { displayKey, transposeKey } from '../../lib/transpose';
import { useSetAdvance } from '../../hooks/useSetAdvance';
import { usePopoutHost } from '../../hooks/usePopoutHost';
import { useSendSongKey } from '../../hooks/useSongKey';
import { isSetId } from '../../lib/setlist';
import type { ChannelFactory, PopoutCommands } from '../../lib/popout/popout';
import {
  loadSessionPart,
  saveSessionPart,
  type KeyValueStorage,
} from '../../lib/storage';
import {
  ACTIVITIES,
  activityNote,
  type TransportInfo,
  type WorkspaceView,
} from '../../lib/workspace';
import { useAudioImport } from '../../hooks/useAudioImport';
import { useSongExport } from '../../hooks/useSongExport';
import type { ExportCommands } from '../../lib/songExport/songExport';
import { ExportChip } from '../SongExport/ExportChip';
import { ExportDialog } from '../SongExport/ExportDialog';
import { SetExportDialog, type SongOf } from '../SongExport/SetExportDialog';
import type { AuditionHost, VersionPlayer } from '../../lib/engine/audition';
import type { ImportCommands } from '../../lib/audioImport/audioImport';
import type { PluginCommands } from '../../lib/plugins/plugins';
import styles from './WorkspaceFrame.module.css';

export type WorkspaceFrameProps = {
  /** The open song's title. */
  title: string;
  transport: TransportInfo;
  /** Where the song is saved (「同期フォルダ」 / 「このパソコンだけ」). */
  place: string;
  view: WorkspaceView;
  onView(view: WorkspaceView): void;
  /** Proposals waiting in this song's inbox (badge on 受信箱). */
  inboxCount: number;
  /** The plugins found on this PC (the MIX view's insert picker). */
  plugins?: PluginCommands | null;
  /** Importing audio files (D12, the desktop app). */
  imports?: ImportCommands | null;
  /** Writing the song to a file (#328, the desktop app). */
  exports?: ExportCommands | null;
  /** A setlist's songs on this device, for writing them to files; stable. */
  songOf?: SongOf | null;
  /** Filled by the frame: opens the export's dialog (Ctrl+E). */
  openExportRef?: RefObject<(() => void) | null>;
  /** Plays a version of a MIDI clip for the picker (D11); stable. */
  versionPlayer?: VersionPlayer | null;
  /** My changes not in the mainline; null = the song is not synced. */
  mineCount?: number | null;
  /** The project list as a side view. */
  side: ReactNode;
  /**
   * 「アプリの設定」 at the foot of the activity bar (#216 D1-2; not 「設定」:
   * the viewer's toolbar has its own).
   */
  onOpenSettings?: (page?: DesktopSettingsPage) => void;
  /** The settings are open over the frame (read again when they close). */
  settingsOpen?: boolean;
  /** The audio engine (desktop app); none = the transport stays off. */
  engine?: EngineCommands | null;
  /** The open song's text, which the engine plays (D5-2). */
  songText?: SongTextSource | null;
  /** The open song (its mutes and 自分のパート are its own). */
  songId?: string | null;
  /** 制作 / セッション (D5-3a). */
  mode?: WorkspaceMode;
  onMode?(mode: WorkspaceMode): void;
  /** The setlist the song plays in (D8-5, session mode); stable. */
  set?: SetPlayContext | null;
  /**
   * To the setlist's `at`-th song (the caller waits for `leaveSong`, with
   * `fadeMs`); answers whether it moved.
   */
  onGoSong?(at: number, fadeMs?: number): void | Promise<boolean>;
  /** The setlist's next song when it follows at once (「すぐ続ける」, #240). */
  following?: FollowingSong | null;
  /** The engine went on to it by itself: open it, it plays already. */
  onWentOn?(): void;
  /**
   * Filled by the frame: fades the song out and stops it before the
   * setlist's next song; false = not now (a take is being recorded).
   */
  leaveSongRef?: RefObject<((fadeMs?: number) => Promise<boolean>) | null>;
  /** Where 自分のパート is kept (per song). */
  storage?: KeyValueStorage | null;
  /** The pop-out window's commands (desktop app); none = no 「⧉ ポップアウト」. */
  popout?: PopoutCommands | null;
  /** Opens the MIDI visualizer's window (#315, desktop app). */
  onOpenVisualizer?(): void;
  /** The performance panel is in its own window (Root's state). */
  poppedOut?: boolean;
  onPoppedOut?(open: boolean): void;
  /** Whether a take is being recorded; stable. */
  onRecording?(recording: boolean): void;
  /** In the top band: a label of the app's, not of the song. */
  notice?: ReactNode;
  /** Tests: the channels between the windows. */
  popoutChannels?: ChannelFactory;
  children: ReactNode;
};

/** The setlist's next song as this device has it, and as the set plays it. */
export interface FollowingSong {
  songId: string;
  /** null = never opened on this device. */
  text: string | null;
  transpose?: number;
  tempo?: number;
}

/** What the line under the chart says a control does (D8-5). */
const PEDAL_ACTIONS: readonly MidiAction[] = [
  'session.nextSection',
  'session.prevSection',
  'session.nextSong',
  'session.prevSong',
];

/** Ctrl+E (#328). */
const isExportShortcut = (e: KeyboardEvent) =>
  e.ctrlKey &&
  !e.altKey &&
  !e.shiftKey &&
  !e.metaKey &&
  !e.repeat &&
  !e.isComposing &&
  e.code === 'KeyE';

export type WorkspaceMode = 'production' | 'session';

export function WorkspaceFrame({
  title,
  transport: written,
  place,
  view,
  onView,
  inboxCount,
  plugins = null,
  imports: importCommands = null,
  exports: exportCommands = null,
  songOf = null,
  openExportRef,
  versionPlayer = null,
  mineCount = null,
  side,
  onOpenSettings,
  settingsOpen = false,
  engine = null,
  songText = null,
  songId = null,
  mode = 'production',
  onMode,
  set = null,
  onGoSong,
  following = null,
  onWentOn,
  leaveSongRef,
  storage = null,
  popout = null,
  onOpenVisualizer,
  poppedOut = false,
  onPoppedOut,
  popoutChannels,
  onRecording,
  notice = null,
  children,
}: WorkspaceFrameProps) {
  const t = useT();
  const session = mode === 'session';
  // A setlist may play the song in another key and tempo (D8-5).
  const setTranspose = set?.transpose ?? 0;
  const setTempo = set?.tempo;
  const as = useMemo(
    () => ({ transpose: setTranspose, tempo: setTempo }),
    [setTranspose, setTempo],
  );
  // The scene chosen last while a setlist plays (#240): each song opens
  // with it. Parts turned on or off by hand forget it, so does leaving.
  const scene = useRef<SessionScene | null>(null);
  const sceneSet = session && set ? set.name : null;
  useEffect(() => {
    scene.current = null;
  }, [sceneSet]);
  const nextId = session ? (following?.songId ?? null) : null;
  const nextText = following?.text ?? null;
  const nextTranspose = following?.transpose ?? 0;
  const nextTempo = following?.tempo;
  const nextSong = useMemo(
    () =>
      nextId === null
        ? null
        : {
            songId: nextId,
            text: nextText,
            as: { transpose: nextTranspose, tempo: nextTempo },
            mutes: (parts: readonly EnginePart[]) =>
              carriedMutes(
                scene.current,
                parts,
                loadSessionPart(storage, nextId),
              ),
          },
    [nextId, nextText, nextTranspose, nextTempo, storage],
  );
  const { midiEditor, played, setRecording } = useMidiEditor(
    engine && !(songId && isSetId(songId)) ? engine.midiEdit : null,
    songText,
    songId,
  );
  const audio = useWorkspaceEngine(
    engine,
    written,
    songText,
    songId,
    as,
    (parts) =>
      carriedMutes(
        scene.current,
        parts,
        songId ? loadSessionPart(storage, songId) : null,
      ),
    nextSong,
    onWentOn,
    {
      played,
      settle: async () => {
        await midiEditor?.editor.settle();
      },
    },
  );
  const changeMutes = (next: PartMutes, chosen: SessionScene | null = null) => {
    scene.current = sceneSet !== null ? chosen : null;
    audio.setMutes(next);
  };
  const transport = useMemo(
    () => ({
      ...written,
      tempo: setTempo ?? written.tempo,
      key:
        written.key !== undefined && setTranspose !== 0
          ? displayKey(transposeKey(written.key, setTranspose) ?? written.key)
          : written.key,
    }),
    [written, setTempo, setTranspose],
  );
  // The visualizer spells the chords played for it (#342).
  useSendSongKey(
    (setTranspose !== 0 ? transposeKey(written.key, setTranspose) : null) ??
      written.key ??
      null,
    onOpenVisualizer !== undefined,
    popoutChannels,
  );
  const syncroom = useSyncroom(
    engine,
    audio.status,
    audio.refresh,
    session,
    settingsOpen,
  );
  const sending = syncroom.state !== 'off';
  const stopSending = () => {
    advance.cancel();
    if (audio.playing || audio.counting !== null) audio.stop();
    void syncroom.stop();
  };
  // 「▶ これを聞く」 of the version picker (D11).
  const auditionHost = useRef<AuditionHost | null>(null);
  useLayoutEffect(() => {
    auditionHost.current = {
      prepare: audio.prepare,
      silence: audio.silence,
      refresh: audio.refresh,
      song: () => ({
        text: songText?.get() ?? null,
        song: audio.song,
        bpm: audio.bpm,
      }),
    };
  });
  const auditionReady = !session && audio.recording === null;
  useEffect(() => {
    if (!versionPlayer) return;
    const now = () => auditionHost.current!;
    versionPlayer.attach({
      prepare: () => now().prepare(),
      silence: (on) => now().silence(on),
      refresh: () => now().refresh(),
      song: () => now().song(),
    });
    // Another song stops the version that plays.
    return () => versionPlayer.attach(null);
  }, [versionPlayer, songId]);
  useEffect(() => {
    versionPlayer?.setReady(auditionReady);
  }, [versionPlayer, songId, auditionReady]);
  // Goes on while another view shows (D12); another song gives it up.
  const imports = useAudioImport({
    commands: engine && !(songId && isSetId(songId)) ? importCommands : null,
    songText,
    songId,
    title,
    recording: audio.recording !== null,
    prepare: audio.prepare,
    unnamed: t('arrange.kind.audio'),
  });
  const taking = audio.recording !== null;
  useEffect(() => setRecording(taking), [taking, setRecording]);
  useEffect(() => {
    if (!taking || !onRecording) return;
    onRecording(true);
    return () => onRecording(false);
  }, [taking, onRecording]);
  // Writing the song to a file (#328): followed in every mode, begun only
  // from 制作: the open song, or the songs of the open setlist.
  const exporting = useSongExport(engine ? exportCommands : null);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportChecking, setExportChecking] = useState(0);
  const exportable =
    exporting !== null &&
    !session &&
    songText !== null &&
    songId !== null &&
    !isSetId(songId);
  const exportableSet =
    exporting !== null &&
    !session &&
    songText !== null &&
    songOf !== null &&
    songId !== null &&
    isSetId(songId);
  const openExport = () => {
    setExportOpen(true);
    if (!exportable || audio.recording !== null) return;
    // The engine knows which plugins and recordings are there.
    setExportChecking((n) => n + 1);
    void audio
      .prepare()
      .catch(() => {})
      .finally(() => setExportChecking((n) => n - 1));
  };
  const openingExport = useRef(openExport);
  useLayoutEffect(() => {
    openingExport.current = openExport;
  });
  useEffect(() => {
    if (!openExportRef) return;
    openExportRef.current = () => openingExport.current();
    return () => {
      openExportRef.current = null;
    };
  }, [openExportRef]);
  const exportKey = useRef<(e: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    exportKey.current = (e) => {
      if (!(exportable || exportableSet) || !isExportShortcut(e)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      openExport();
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => exportKey.current(e);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  const [loopBars, setLoopBars] = useState({ first: 1, last: 4 });
  // The MIX view's chosen strip (the arrange view opens one).
  const [mixStrip, setMixStrip] = useState<string | null>(null);
  // The arrange view's chosen track, for the export of 「MIDI」.
  const [arrangeTrack, setArrangeTrack] = useState<string | null>(null);
  const [mixStripFor, setMixStripFor] = useState(songId);
  if (mixStripFor !== songId) {
    setMixStripFor(songId);
    setMixStrip(null);
    setArrangeTrack(null);
  }
  const meters = audio.status?.meters ?? null;
  const loopOn = Boolean(meters?.loop);
  const clickOn = Boolean(meters?.click);
  const off = engine === null;
  // Session mode: 自分のパート (per song), the panel's live text, the
  // section the playhead is in.
  const [mine, setMine] = useState(() =>
    songId ? loadSessionPart(storage, songId) : null,
  );
  const [mineFor, setMineFor] = useState(songId);
  if (mineFor !== songId) {
    setMineFor(songId);
    setMine(songId ? loadSessionPart(storage, songId) : null);
  }
  const [live, setLive] = useState('');
  const say = (message: string) =>
    setLive((cur) => (cur === message ? `${message}\u00a0` : message));
  const engineSong = audio.song;
  const tick = tickAt(meters?.seconds ?? 0, audio.bpm);
  // Always there while the frame is: a move may start in an effect.
  const leave = useRef(audio.leaveSong);
  useEffect(() => {
    leave.current = audio.leaveSong;
  });
  useEffect(() => {
    if (!leaveSongRef) return;
    leaveSongRef.current = (fadeMs) => leave.current(fadeMs);
    return () => {
      leaveSongRef.current = null;
    };
  }, [leaveSongRef]);
  // Moving through a setlist (D8-5), also by itself at a song's end (#240).
  const advance = useSetAdvance({
    set: session && !off ? set : null,
    audio,
    tick,
    endTick: engineSong?.endTick ?? 0,
    looping: loopOn,
    reserved: audio.nextReserved,
    hasText: () => typeof songText?.get() === 'string',
    onGo: async (at, fadeMs) => (await onGoSong?.(at, fadeMs)) ?? false,
    onStopped: (next) =>
      say(
        next
          ? t('session.live.ended', { title, next: next.title })
          : t('session.live.setEnded', { title }),
      ),
  });
  const { waiting } = advance;
  const waitingLine =
    audio.counting !== null && set
      ? t('session.set.counting', { beats: String(audio.counting) })
      : !waiting
        ? ''
        : waiting.seconds > 0
          ? t('session.set.waiting', {
              title: waiting.title,
              seconds: String(waiting.seconds),
            })
          : t('session.set.starting', { title: waiting.title });
  // ■ while the next song is about to start: it stays stopped.
  const active = audio.playing || audio.counting !== null || waiting !== null;
  const stopAll = () => {
    advance.cancel();
    // The next song's gap, its loading or its count.
    if (set && (waiting || audio.counting !== null))
      say(t('session.live.stoppedHere'));
    if (!waiting || waiting.started || audio.playing || audio.counting !== null)
      audio.stop();
  };
  const setAt = set?.at ?? null;
  const [songSaid, setSongSaid] = useState(setAt);
  if (songSaid !== setAt) {
    setSongSaid(setAt);
    if (songSaid !== null && setAt !== null)
      setLive(waitingLine || t('session.live.song', { title }));
  }
  const goSong = (at: number) => {
    if (audio.recording !== null) say(t('session.live.songRecording'));
    else void onGoSong?.(at);
  };
  const mappings = useMidiMappings(session && set !== null && !settingsOpen);
  const nextLine = !set
    ? ''
    : !set.next
      ? t('session.set.lastLine')
      : set.nextKey
        ? t('session.set.nextLineKey', {
            title: set.next.title,
            key: set.nextKey,
          })
        : t('session.set.nextLine', { title: set.next.title });
  // 「すぐ続ける」 that cannot follow at once is said as soon as it is known.
  const nextNote =
    audio.next === 'cannot' ? t('session.set.notGapless') : undefined;
  const pedalItems = set
    ? PEDAL_ACTIONS.flatMap((id) => {
        const m = mappings.find((x) => x.action === id);
        const a = MIDI_ACTIONS.find((x) => x.id === id);
        return m && a
          ? [
              t('session.set.pedalItem', {
                control: triggerLabel(m.trigger),
                action: t(a.label),
              }),
            ]
          : [];
      })
    : [];
  const pedalLine =
    pedalItems.length > 0
      ? t('session.set.pedal', { list: pedalItems.join(' · ') })
      : '';
  const popoutSet = useMemo(
    () => (set ? { context: set, next: nextLine, pedal: pedalLine } : null),
    [set, nextLine, pedalLine],
  );
  const sections = engineSong?.sections ?? [];
  const currentSection = sectionIndexAt(sections, tick);
  // The number keys, while the session mode is on (read through a ref so the
  // listener stays put).
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  // In the commit that draws them: a key pressed right after counts too.
  useLayoutEffect(() => {
    keys.current = (e: KeyboardEvent) => {
      const i = numberKeyIndex(e);
      if (i === null || off) return;
      const parts = engineSong?.parts ?? [];
      if (i < parts.length) {
        const r = togglePart(parts[i], audio.mutes, t);
        changeMutes(r.next);
        say(r.message);
      } else if (i === parts.length) {
        audio.setClick(!clickOn);
      } else return;
      e.preventDefault();
    };
  });
  // MIDI controls and the pedal (D5-3b): the session actions, only while
  // the session mode is on (the viewer under it keeps taking its own).
  useMidiActions(
    (action) => {
      if (!isSessionAction(action)) return;
      if (isSetAction(action)) {
        const forward = action === 'session.nextSong';
        const to = forward ? set?.next : set?.prev;
        if (to) goSong(to.at);
        else
          say(
            t(
              !set
                ? 'session.live.noSet'
                : forward
                  ? 'session.live.lastSong'
                  : 'session.live.firstSong',
            ),
          );
        return;
      }
      const parts = engineSong?.parts ?? [];
      const r = runSessionAction(
        action,
        {
          parts,
          mutes: audio.mutes,
          mine: mine && parts.some((p) => p.id === mine) ? mine : null,
          click: clickOn,
          sections,
          current: currentSection,
        },
        t,
      );
      if (r.mutes) changeMutes(r.mutes, r.scene);
      if (r.click !== undefined) audio.setClick(r.click);
      if (r.seekTick !== undefined)
        audio.seek(secondsAt(r.seekTick, audio.bpm));
      say(r.message);
    },
    (action) => session && !off && isSessionAction(action),
  );
  // The pop-out (D5-3c): only from the session mode.
  const popped = session && poppedOut && popout !== null;
  const [popoutError, setPopoutError] = useState('');
  const [opening, setOpening] = useState(false);
  if (!session && popoutError) setPopoutError('');
  const host = usePopoutHost({
    popout,
    open: popped,
    onClosed: () => onPoppedOut?.(false),
    songText,
    songId,
    title,
    set: popoutSet,
    transport: {
      seconds: meters?.seconds ?? 0,
      bpm: audio.bpm,
      beats: audio.beats,
      playing: audio.playing,
      waiting: waitingLine,
      nextNote,
      sections: [...sections],
      current: currentSection,
      progress: songProgress(tick, engineSong?.endTick ?? 0),
      key: transport.key,
      timeSig: transport.timeSig,
    },
    onSeek: (seekTick) => {
      if (!off) audio.seek(secondsAt(seekTick, audio.bpm));
    },
    onGo: goSong,
    channels: popoutChannels,
  });
  // The viewer is in the other window: its MIDI actions go there.
  useMidiActions(
    (action) => host.post({ type: 'viewer', action }),
    (action) => popped && isViewerAction(action),
  );
  const openPopout = async () => {
    if (!popout || opening) return;
    setPopoutError('');
    setOpening(true);
    try {
      await popout.open();
      onPoppedOut?.(true);
    } catch (e) {
      setPopoutError(t('popout.failed', { message: String(e) }));
    } finally {
      setOpening(false);
    }
  };
  // The session mode has no S: entering it takes the solos off.
  const { setSolo } = audio;
  useEffect(() => {
    if (session) setSolo([]);
  }, [session, setSolo]);
  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [session]);
  const changeLoopBars = (next: { first: number; last: number }) => {
    setLoopBars(next);
    if (loopOn) audio.setLoop(next);
  };
  const running = audio.status?.state === 'running';
  const midi = useMidi();
  const heard = useMidiMonitor({
    engine,
    midi,
    songId,
    project: audio.project,
    tracks: audio.song?.midi,
    armed: audio.armed,
    running,
    prepare: audio.prepare,
  });
  const take = meters?.recording;
  const loopTake =
    audio.recordingPass !== null && audio.loop
      ? {
          pass: audio.recordingPass,
          lap: audio.loop.end - audio.loop.start,
          overdub: audio.overdub,
        }
      : null;
  const liveMidi = useLiveMidi(
    engine,
    take?.started && audio.song?.midi?.some((m) => audio.armed.includes(m.id))
      ? take.tick
      : null,
    tick,
    audio.bpm,
    loopTake,
  );
  const hello = audio.status?.hello ?? null;
  const recording = audio.recording;
  const elapsed = Math.floor(audio.recordedSeconds);
  const recordLine =
    recording === 'countingIn'
      ? t('workspace.record.countingIn')
      : recording === 'running'
        ? t('workspace.record.running', {
            time: `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`,
          })
        : '';
  const recordOff =
    off ||
    recording === 'busy' ||
    (!recording && (active || !audio.recordable));
  // A take's own line, with what its start had to say (another channel).
  const statusLine =
    [recordLine, audio.message].filter(Boolean).join(' · ') ||
    (audio.status && audio.status.state !== 'stopped'
      ? [
          t('workspace.engine', {
            state: t(AUDIO_STATE_LABELS[audio.status.state]),
          }),
          running && hello && !hello.error
            ? t('workspace.engine.detail', {
                rate: sampleRateLabel(hello.sampleRate),
              })
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : t('workspace.engine.scoreOnly'));
  const inMix = view === 'mix' && !session && running;
  const latency =
    inMix && hello && !hello.error && (meters?.latency ?? 0) > 0
      ? t('workspace.latency', {
          ms: (((meters?.latency ?? 0) / hello.sampleRate) * 1000).toFixed(1),
        })
      : '';
  const cpu = [
    inMix && meters?.cpu !== undefined
      ? t('workspace.cpu', { pct: String(Math.round(meters.cpu * 100)) })
      : '',
    latency,
  ]
    .filter(Boolean)
    .join(' · ');
  const heading = set
    ? t('session.set.title', { name: set.name, kind: set.kindLabel })
    : title;
  return (
    <div
      className={[
        styles.frame,
        session ? styles.session : '',
        session && set ? styles.inSet : '',
      ].join(' ')}
      data-testid="workspace"
      data-mode={mode}
    >
      <header className={styles.top}>
        <span className={styles.brand}>{t('workspace.brand')}</span>
        <span className={styles.title} title={heading}>
          {heading}
        </span>
        <div
          className={styles.transport}
          role="group"
          aria-label={t('workspace.transport.group')}
        >
          {set ? (
            <button
              type="button"
              disabled={off || recording !== null || !set.prev}
              aria-label={t('session.set.prevSong')}
              title={set.prev?.title}
              onClick={() => set.prev && goSong(set.prev.at)}
              data-testid="transport-prev-song"
            >
              ⏮
            </button>
          ) : (
            <button
              type="button"
              disabled={off || recording !== null}
              aria-label={t('workspace.transport.toStart')}
              onClick={audio.toStart}
            >
              ⏮
            </button>
          )}
          <button
            type="button"
            disabled={off || recording === 'busy'}
            aria-label={t(
              active || recording
                ? 'workspace.transport.stop'
                : 'workspace.transport.play',
            )}
            className={active ? styles.on : undefined}
            onClick={() => {
              if (recording) audio.stop();
              else if (active) stopAll();
              else void audio.play();
            }}
            data-testid="transport-play"
          >
            {active || recording ? '■' : '▶'}
          </button>
          {set ? (
            <button
              type="button"
              disabled={off || recording !== null || !set.next}
              aria-label={t('session.set.nextSong')}
              title={set.next?.title}
              onClick={() => set.next && goSong(set.next.at)}
              data-testid="transport-next-song"
            >
              ⏭
            </button>
          ) : null}
          <button
            type="button"
            disabled={recordOff}
            aria-label={t(
              recording
                ? 'workspace.transport.recordStop'
                : 'workspace.transport.record',
            )}
            aria-pressed={recording !== null}
            title={
              recording || audio.recordable
                ? undefined
                : audio.speed !== 100
                  ? t('workspace.record.speedOnly')
                  : t('session.set.altered')
            }
            className={recording ? styles.rec : undefined}
            onClick={audio.record}
            data-testid="transport-record"
          >
            ●
          </button>
          <button
            type="button"
            disabled={off || recording !== null}
            aria-label={t('workspace.transport.loop')}
            aria-pressed={loopOn}
            className={loopOn ? styles.on : undefined}
            onClick={() => audio.setLoop(loopOn ? null : loopBars)}
            data-testid="transport-loop"
          >
            ⟲
          </button>
          {loopOn ? (
            <span className={styles.loopBars}>
              <input
                type="number"
                min={1}
                disabled={recording !== null}
                value={loopBars.first}
                aria-label={t('workspace.transport.loopFrom')}
                onChange={(e) =>
                  changeLoopBars({
                    first: Number(e.target.value),
                    last: Math.max(loopBars.last, Number(e.target.value)),
                  })
                }
              />
              <span aria-hidden="true">–</span>
              <input
                type="number"
                min={loopBars.first}
                disabled={recording !== null}
                value={loopBars.last}
                aria-label={t('workspace.transport.loopTo')}
                onChange={(e) =>
                  changeLoopBars({
                    first: loopBars.first,
                    last: Number(e.target.value),
                  })
                }
              />
            </span>
          ) : null}
          <button
            type="button"
            disabled={off || recording !== null}
            aria-pressed={clickOn}
            className={`${styles.textButton} ${clickOn ? styles.on : ''}`}
            onClick={() => audio.setClick(!clickOn)}
            data-testid="transport-click"
          >
            {t('workspace.transport.click')}
          </button>
          <span
            className={styles.readout}
            aria-label={t('workspace.transport.position')}
            data-testid="transport-position"
          >
            {barBeatTick(meters?.seconds ?? 0, audio.bpm, audio.beats)}
          </span>
          <span className={styles.readout} data-testid="transport-tempo">
            {transport.tempo !== undefined ? `♩${transport.tempo}` : '♩—'}
          </span>
          <span
            className={`${styles.readout} ${styles.readoutExtra}`}
            data-testid="transport-time"
          >
            {transport.timeSig ?? '—/—'}
          </span>
          <span
            className={`${styles.readout} ${styles.readoutExtra}`}
            data-testid="transport-key"
          >
            {t('workspace.transport.key', { key: transport.key ?? '—' })}
          </span>
        </div>
        <div
          className={styles.modes}
          role="group"
          aria-label={t('workspace.modes')}
        >
          <button
            type="button"
            aria-pressed={!session}
            className={styles.mode}
            onClick={() => onMode?.('production')}
            data-testid="mode-production"
          >
            {t('workspace.mode.production')}
          </button>
          <button
            type="button"
            aria-pressed={session}
            disabled={off || !onMode}
            className={styles.mode}
            onClick={() => onMode?.('session')}
            data-testid="mode-session"
          >
            {t('workspace.mode.session')}
          </button>
        </div>
        {!off && (session || sending) ? (
          <SyncroomSwitch
            syncroom={syncroom}
            recording={recording !== null}
            onStop={stopSending}
            onOpenAudio={
              onOpenSettings ? () => onOpenSettings('audio') : undefined
            }
            storage={storage}
          />
        ) : null}
        {exporting ? (
          <ExportChip
            exports={exporting}
            hidden={exportOpen}
            onOpen={openExport}
          />
        ) : null}
        {notice}
        {session ? null : <span className={styles.place}>{place}</span>}
      </header>
      {session && set ? (
        <>
          <div className={styles.setSongs}>
            <SetSongs
              set={set}
              disabled={off || recording !== null}
              onGo={goSong}
            />
          </div>
          <div className={styles.nextSong}>
            <NextSongLine
              next={nextLine}
              note={nextNote}
              pedal={pedalLine}
              waiting={waitingLine}
              onStart={
                waiting && waiting.seconds > 0 ? advance.startNow : undefined
              }
              onStop={stopAll}
            />
          </div>
        </>
      ) : null}
      {session ? (
        <>
          <div className={styles.strip}>
            <SessionStrip
              sections={sections}
              current={currentSection}
              progress={songProgress(tick, engineSong?.endTick ?? 0)}
              disabled={off || recording !== null}
              onSeek={(s) => audio.seek(secondsAt(s.startTick, audio.bpm))}
              end={
                <>
                  {popout ? (
                    <button
                      type="button"
                      className={styles.popoutButton}
                      aria-label={t('popout.open.label')}
                      aria-pressed={popped}
                      disabled={opening}
                      onClick={() => void openPopout()}
                      data-testid="popout-open"
                    >
                      {t('popout.open')}
                    </button>
                  ) : null}
                  {onOpenVisualizer ? (
                    <button
                      type="button"
                      className={styles.popoutButton}
                      title={t('visualizer.open.title')}
                      onClick={onOpenVisualizer}
                    >
                      {t('visualizer.open')}
                    </button>
                  ) : null}
                </>
              }
            />
          </div>
          <div className={styles.sessionPanel}>
            {sending ? (
              <SendPanel
                syncroom={syncroom}
                meters={running ? meters : null}
                sampleRate={hello && !hello.error ? hello.sampleRate : null}
                recording={recording !== null}
                onStop={stopSending}
                onOpenSettings={onOpenSettings}
                live={live}
              />
            ) : (
              <SessionPanel
                parts={engineSong?.parts ?? null}
                skipped={engineSong?.skipped.length ?? 0}
                mutes={audio.mutes}
                onMutes={changeMutes}
                click={clickOn}
                onClick={audio.setClick}
                mine={mine}
                onMine={(part) => {
                  setMine(part);
                  if (songId) saveSessionPart(storage, songId, part);
                }}
                speed={audio.speed}
                onSpeed={audio.setSpeed}
                disabled={off}
                transportLocked={recording !== null}
                live={live}
                onSay={say}
              />
            )}
          </div>
        </>
      ) : null}
      <div className={styles.activity} hidden={session}>
        <nav className={styles.activityList} aria-label={t('workspace.views')}>
          {ACTIVITIES.map((a) => {
            const note = activityNote(a, t);
            const current = a.view === view;
            return (
              <button
                key={a.view}
                type="button"
                className={styles.activityButton}
                aria-pressed={current}
                disabled={note !== undefined}
                title={note}
                onClick={() => onView(a.view)}
                data-testid={`activity-${a.view}`}
              >
                {t(a.label)}
                {a.view === 'inbox' && inboxCount > 0 ? (
                  <span className={styles.badge}>
                    <span aria-hidden="true">{inboxCount}</span>
                    <span className={styles.srOnly}>
                      {t('workspace.inboxBadge', { count: inboxCount })}
                    </span>
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
        <div className={styles.settings}>
          {onOpenVisualizer ? (
            <button
              type="button"
              className={styles.activityButton}
              title={t('visualizer.open.title')}
              onClick={onOpenVisualizer}
            >
              {t('visualizer.open.plain')}
            </button>
          ) : null}
          {onOpenSettings ? (
            <button
              type="button"
              className={styles.activityButton}
              onClick={() => onOpenSettings()}
            >
              {t('workspace.appSettings')}
            </button>
          ) : null}
        </div>
      </div>
      <aside
        className={styles.side}
        aria-label={t('workspace.songList')}
        hidden={session}
      >
        {side}
      </aside>
      <div className={styles.view}>
        {popped ? (
          <section
            className={styles.poppedOut}
            aria-labelledby="popped-out-title"
            data-testid="popped-out"
          >
            <h2 id="popped-out-title">{t('popout.placeholder.title')}</h2>
            <p>{t('popout.placeholder.note')}</p>
            <button type="button" onClick={() => onPoppedOut?.(false)}>
              {t('popout.back')}
            </button>
          </section>
        ) : null}
        {view === 'arrange' && !session ? (
          <ArrangeView
            songText={songText}
            engine={engine}
            running={running}
            tick={tick}
            playing={audio.playing}
            locked={off || recording !== null}
            recording={recording !== null}
            armed={audio.armed}
            onArm={audio.setArmed}
            overdub={audio.overdub}
            onOverdub={off ? undefined : audio.setOverdub}
            taken={audio.taken}
            songId={songId}
            onSeek={(at) => {
              if (!off) audio.seek(secondsAt(at, audio.bpm));
            }}
            mutes={audio.mutes}
            onMutes={audio.setMutes}
            trackMutes={audio.trackMutes}
            onTrackMutes={audio.setTrackMutes}
            solo={audio.solo}
            onSolo={audio.setSolo}
            isSet={songId !== null && isSetId(songId)}
            imports={imports}
            midi={midi}
            midiEditor={midiEditor}
            liveMidi={liveMidi}
            loop={audio.loop}
            loopPass={audio.recordingPass}
            onInstrument={() => void heard.read()}
            onSelectTrack={setArrangeTrack}
            onOpenMix={(key) => {
              setMixStrip(key);
              onView('mix');
            }}
          />
        ) : null}
        {view === 'mix' && !session ? (
          <MixView
            songText={songText}
            meters={running ? meters : null}
            project={audio.project}
            recording={recording !== null}
            onPreview={audio.preview}
            mutes={audio.mutes}
            onMutes={audio.setMutes}
            trackMutes={audio.trackMutes}
            onTrackMutes={audio.setTrackMutes}
            solo={audio.solo}
            onSolo={audio.setSolo}
            returnMutes={audio.returnMutes}
            onReturnMutes={audio.setReturnMutes}
            masterMute={audio.masterMute}
            onMasterMute={audio.setMasterMute}
            selected={mixStrip}
            onSelect={setMixStrip}
            isSet={songId !== null && isSetId(songId)}
            plugins={plugins}
            insertStates={audio.insertStates}
            onOpenEditor={running ? audio.openEditor : undefined}
            onMeasure={engine ? audio.measureLoudness : null}
            onExport={exportable ? openExport : undefined}
            storage={storage}
            songKey={songId}
          />
        ) : null}
        {children}
      </div>
      <footer className={styles.status} data-testid="workspace-status">
        <span
          className={styles.statusText}
          title={
            popoutError ||
            syncroom.error ||
            [recordLine, audio.messageDetail].filter(Boolean).join(' · ') ||
            statusLine
          }
          aria-live="polite"
        >
          {popoutError || syncroom.error || statusLine}
        </span>
        {syncroom.state !== 'off' ? (
          <span className={styles.sending} data-testid="workspace-syncroom">
            {t(SYNCROOM_FOOTER[syncroom.state])}
          </span>
        ) : null}
        {cpu ? (
          <span className={styles.cpu} data-testid="workspace-cpu">
            {cpu}
          </span>
        ) : null}
      </footer>
      {exporting &&
      exportOpen &&
      (exporting.view ? exporting.view.songs.length > 0 : exportableSet) ? (
        <SetExportDialog
          key={songId}
          exports={exporting}
          source={
            exportableSet
              ? { setId: songId, title, songText, songOf, storage }
              : null
          }
          recording={recording !== null}
          onClose={() => setExportOpen(false)}
        />
      ) : exporting && exportOpen ? (
        <ExportDialog
          key={songId}
          exports={exporting}
          source={
            exportable
              ? {
                  songId,
                  title,
                  songText,
                  project: audio.project,
                  mix: audio,
                  insertStates: audio.insertStates,
                  liveInserts: running
                    ? meters?.inserts?.[audio.project]
                    : undefined,
                  waitingClips: audio.waitingClips,
                  failedClips: audio.failedClips,
                  checking: exportChecking > 0,
                  mine: mineCount,
                  selectedTracks: [
                    view === 'mix' && mixStrip?.startsWith('track:')
                      ? mixStrip.slice('track:'.length)
                      : null,
                    arrangeTrack,
                  ].filter((id) => id !== null),
                }
              : null
          }
          recording={recording !== null}
          onOpenMix={(master) => {
            if (master) setMixStrip('master');
            onView('mix');
          }}
          onClose={() => setExportOpen(false)}
        />
      ) : null}
    </div>
  );
}
