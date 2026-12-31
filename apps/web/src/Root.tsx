/**
 * The outermost component (docs/m7-plan.md, decision 5 / T16): hash routing
 * (`#/` list, `#/edit/<id>`, `#/view/<id>`, `#/new` → a new id, the M6
 * `#view` bookmark → list), the first screen (sign-in vs. list), the PC vs.
 * tablet list, and the one-time `migrateLegacyLocal` at startup.
 *
 * `auth` / `client` / `storage` are injected: `main.tsx` passes the real
 * GIS auth and (by default) the fetch Drive client; tests and stories pass
 * `createFakeAuth` / `createFakeDriveClient` / `createMemoryStorage`.
 */

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import styles from './Root.module.css';
import { AccountMenu } from './components/AccountMenu/AccountMenu';
import { Button } from './components/Button/Button';
import { ConnectionBanner } from './components/ConnectionBanner/ConnectionBanner';
import { SignInScreen } from './components/SignInScreen/SignInScreen';
import { SongList, type SketchKind } from './components/SongList/SongList';
import type { AppStart } from './App';
import type { MicSession } from './audio/micSession';
import { useOverlayHistoryEntry } from './hooks/useOverlayHistoryEntry';
import type { TimeSig } from './lib/melody';
import { parseSong } from './lib/parseSong';
import { serializeSong } from './lib/serializeSong';
import type { Song } from './lib/song';
import {
  TabletSongList,
  type TabletMode,
} from './components/TabletSongList/TabletSongList';
import type { ViewerClock } from './components/Viewer/viewerClock';
import { useDriveSession, type FailReason } from './hooks/useDriveSession';
import {
  addLocalSong,
  entryFor,
  findEntry,
  notifyIndexChanged,
  upsertEntry,
  useSongLibrary,
  type ActionResult,
  type SongLibrary,
} from './hooks/useSongLibrary';
import type { AnalysisClient } from './analysis/types';
import type { AuthErrorKind, DriveAuth } from './lib/auth/gis';
import type { DriveClient } from './lib/drive/driveClient';
import { parseBandset } from './lib/bandset';
import { isDirty } from './lib/draftState';
import { parseRoute, routeHash, type Route } from './lib/route';
import { setPlayContext } from './lib/setPlay';
import { saintsSampleText } from './lib/saintsSample';
import { isSetId, newSetId, newSetText } from './lib/setlist';
import {
  deviceSyncEnabled,
  loadBase,
  loadDeviceSettings,
  loadDraftRecord,
  loadListOrder,
  firstRunDone,
  loadLastSong,
  markFirstRunDone,
  loadListTab,
  loadTabletMode,
  migrateLegacyLocal,
  saveLastSong,
  saveListOrder,
  saveListTab,
  saveTabletMode,
  setSketchPending,
  type ListTab,
  type KeyValueStorage,
} from './lib/storage';
import {
  decideFromInbox,
  promoteSketch,
  StaleProposal,
  type PromoteSketchDeps,
} from './lib/sync/promoteSketch';
import { appCore } from './hooks/useDeviceSync';
import noticeStyles from './screens/StaleNotice.module.css';
import type { SongEntry, SortOrder } from './lib/syncTypes';
import { EditorScreen } from './screens/EditorScreen';
import type { SyncCore } from './lib/sync/syncTypes';
import {
  desktopCommands,
  tauriInvoke,
  type DesktopCommands,
  type DesktopDevice,
  type DesktopDevices,
  type DesktopSettings,
} from './lib/sync/desktopSync';
import { folderRow } from './lib/sync/desktopFolder';
import { DeviceBand } from './components/SyncSettings/DeviceBand';
import { DesktopLinkDialog } from './components/SyncSettings/DesktopLinkDialog';
import { MidiSettingsPage } from './components/MidiSettings/MidiSettingsPage';
import { DesktopSettingsDialog } from './components/DesktopSettings/DesktopSettingsDialog';
import { MidiProvider } from './components/MidiProvider/MidiProvider';
import { desktopMidi, type MidiCommands } from './lib/midi/midi';
import { AiSettingsPage } from './components/AiSettings/AiSettingsPage';
import { desktopMcp, type McpCommands } from './lib/mcp/mcp';
import { desktopAiImport, type AiImportCommands } from './lib/mcp/aiImport';
import { useAiImport } from './hooks/useAiImport';
import { AiImportCard, AiImportChip } from './components/AiImport/AiImportCard';
import aiStyles from './components/AiImport/AiImport.module.css';
import { PluginSettingsPage } from './components/PluginSettings/PluginSettingsPage';
import { desktopPlugins, type PluginCommands } from './lib/plugins/plugins';
import {
  desktopExports,
  type ExportCommands,
} from './lib/songExport/songExport';
import {
  desktopImports,
  type ImportCommands,
} from './lib/audioImport/audioImport';
import type { DesktopSettingsPage } from './lib/desktopSettingsPages';
import { AudioSettingsPage } from './components/AudioSettings/AudioSettingsPage';
import { desktopEngine, type EngineCommands } from './lib/engine/engine';
import { createVersionPlayer } from './lib/engine/audition';
import { createSongTextStore } from './lib/engine/songText';
import { desktopPopout, type PopoutCommands } from './lib/popout/popout';
import {
  desktopOpenVisualizer,
  isVisualizerKey,
  type OpenVisualizer,
} from './lib/visualizer/visualizer';
import { SettingsDialog } from './components/SettingsDialog/SettingsDialog';
import { useDesktopLinks } from './hooks/useDesktopLinks';
import { useInboxScan } from './hooks/useInboxScan';
import { inboxCounts } from './lib/sync/inboxScan';
import { InboxScreen, type InboxDecision } from './screens/InboxScreen';
import { applyDesktopList } from './lib/sync/desktopLibrary';
import { DesktopSyncPage } from './screens/DesktopSyncPage';
import { ViewerScreen } from './screens/ViewerScreen';
import { useT } from './hooks/useT';
import { FirstRun } from './components/FirstRun/FirstRun';
import { ConfirmDialog } from './components/ConfirmDialog/ConfirmDialog';
import { formatWhen } from './components/Dialog/formatWhen';
import { ProjectSideView } from './components/Workspace/ProjectSideView';
import {
  WorkspaceFrame,
  type WorkspaceMode,
} from './components/Workspace/WorkspaceFrame';
import {
  lastSongOffer,
  type TransportInfo,
  type WorkspaceView,
} from './lib/workspace';
import { SetPlayScreen, SetViewScreen } from './screens/SetScreens';

export type RootProps = {
  auth: DriveAuth;
  storage: KeyValueStorage | null;
  /** Default: the fetch Drive client (real Google). Tests pass a fake. */
  client?: DriveClient;
  /** Touch-only device → the tablet list. Default: matchMedia. */
  tablet?: boolean;
  /** Mac → 「⌘S」 in the save button. Default: navigator. */
  mac?: boolean;
  detectDevice?: () => string;
  newId?: () => string;
  now?: () => Date;
  /** Viewer auto-scroll clock (tests). */
  clock?: ViewerClock;
  /** Audio analysis for humming input (tests). Default: the real one, loaded lazily. */
  analysisClient?: AnalysisClient;
  /** 「鼻歌で残す」's mic (tests). Default: the real one, made when the screen opens. */
  micSession?: MicSession;
  /** 「鼻歌で残す」's file length check (tests). Default: probeDuration. */
  humProbe?: (file: Blob) => Promise<number | null>;
  /** The device sync core (tests). Default: the Worker, loaded on first use. */
  loadCore?: () => Promise<SyncCore>;
  /**
   * The desktop app's sync commands (#156). Default: Tauri's when running in
   * the desktop app, else none. Used only once a sync folder is set.
   */
  desktop?: DesktopCommands | null;
  /** The desktop app's MIDI commands (#217). Default: Tauri's in the desktop app, else none. */
  midi?: MidiCommands | null;
  /** The desktop app's MCP server (#218). Default: Tauri's in the desktop app, else none. */
  mcp?: McpCommands | null;
  /** Audio files AIs want in a song (D12). Default: Tauri's in the desktop app, else none. */
  aiImport?: AiImportCommands | null;
  /** The desktop app's plugin search (D7-2). Default: Tauri's in the desktop app, else none. */
  plugins?: PluginCommands | null;
  /** Importing audio files (D12). Default: Tauri's in the desktop app, else none. */
  imports?: ImportCommands | null;
  /** Writing the song to a file (#328). Default: Tauri's in the desktop app, else none. */
  exports?: ExportCommands | null;
  /** The desktop app's audio engine (#226 D4, #231 D5-1). Default: Tauri's in the desktop app, else none. */
  engine?: EngineCommands | null;
  /** The pop-out performance panel's window (D5-3c). Default: Tauri's in the desktop app, else none. */
  popout?: PopoutCommands | null;
  /** Tests: opens the MIDI visualizer's window (desktop app). */
  visualizer?: OpenVisualizer | null;
};

// 「鼻歌で残す」 (#205) opens the humming screens before the sketch exists. Loaded only when opened (the
// screens and the analysis client are their own chunk, as from App).
const HumImportScreen = lazy(() =>
  import('./screens/HumImportScreen').then((m) => ({
    default: m.HumImportScreen,
  })),
);
/** The section a 鼻歌 sketch's draft goes into (the sketch has none yet). */
const HUM_SKETCH_LABEL = 'A';
const HUM_SKETCH_TS: TimeSig = { num: 4, den: 4 };

/** Edit/view routes only: 'new' is resolved to an id before it is stored. */
type Screen = Exclude<Route, { screen: 'new' }>;

/**
 * The desktop app's sync commands and settings (#156): `commands` in the
 * desktop app (null in a browser), `active` only while a sync folder is set
 * (a new object per folder, so the song list reads the new folder).
 */
function useDesktop(injected: DesktopCommands | null | undefined): {
  commands: DesktopCommands | null;
  settings: DesktopSettings | null;
  setSettings: (s: DesktopSettings) => void;
  active: DesktopCommands | null;
} {
  const [commands] = useState(() => {
    if (injected !== undefined) return injected;
    const invoke = tauriInvoke();
    return invoke ? desktopCommands(invoke) : null;
  });
  const [settings, setSettings] = useState<DesktopSettings | null>(null);
  useEffect(() => {
    if (!commands) return;
    let cancelled = false;
    commands
      .settings()
      .then((s) => {
        console.info('[device-sync] desktop', s);
        if (!cancelled) setSettings(s);
      })
      .catch((e: unknown) => console.warn('[device-sync]', e));
    return () => {
      cancelled = true;
    };
  }, [commands]);
  const root = settings?.root ?? null;
  const active = useMemo(
    () => (commands && root ? { ...commands } : null),
    [commands, root],
  );
  return { commands, settings, setSettings, active };
}

/**
 * The devices of the desktop's sync folder (#156 C2), read while the list
 * shows (at start, on focus, after the settings close); null otherwise.
 */
function useDesktopDevices(
  desktop: DesktopCommands | null,
  listing: boolean,
): DesktopDevices | null {
  const [devices, setDevices] = useState<DesktopDevices | null>(null);
  useEffect(() => {
    if (!desktop || !listing) return;
    let cancelled = false;
    const read = () =>
      desktop
        .devices()
        .then((d) => {
          if (!cancelled) setDevices(d);
        })
        .catch((e: unknown) => console.warn('[device-sync]', e));
    void Promise.resolve().then(read);
    window.addEventListener('focus', read);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', read);
    };
  }, [desktop, listing]);
  return desktop ? devices : null;
}

function defaultNewId(): string {
  return crypto.randomUUID();
}

function isTouchOnly(): boolean {
  try {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: none) and (pointer: coarse)').matches
    );
  } catch {
    return false;
  }
}

function isMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

const SIGN_IN_ERROR: Record<AuthErrorKind, string> = {
  popupBlocked:
    'ログインの画面がブロックされました。ポップアップを許可して、もう一度押してください。',
  popupClosed: 'ログインの画面が閉じられました。もう一度お試しください。',
  denied:
    'Drive へのアクセスが許可されませんでした。「band-sheets に許可する」を選んでください。',
  scriptLoad: 'Google に接続できません。通信を確認してください。',
  needsSignIn: 'ログインしてください。',
  unconfigured: 'Drive は設定されていません。',
  unknown: 'ログインできませんでした。もう一度お試しください。',
};

const FAIL: Record<FailReason, string> = {
  network: '通信できませんでした。',
  auth: 'ログインの期限が切れました。もう一度お試しください。',
  other: '操作できませんでした。',
};

/** A new rough sketch's text (#175). */
const SKETCH_TEXT = '{title: 無題のスケッチ}\n';

function actionError(
  r: ActionResult,
  what: '名前の変更' | '複製' | '削除' | '見送り',
): string | null {
  if (r.ok) return null;
  if (r.reason === 'notAllowed')
    return '未保存の変更があるときは、編集画面で曲名を変えてください。';
  if (r.reason === 'conflict')
    return 'Drive のバージョンが新しくなっていたため、名前を変えられませんでした。もう一度お試しください。';
  return `${what}ができませんでした。${FAIL[r.reason]}`;
}

/** The songs a setlist can play. */
function playableSongs(songs: readonly SongEntry[]): SongEntry[] {
  return songs.filter((s) => !s.sketch && !isSetId(s.songId));
}

/** A song's (or setlist's) text on this device: unsaved changes first. */
function localSongText(
  storage: KeyValueStorage | null,
  songId: string,
): string | null {
  const draft = loadDraftRecord(storage, songId);
  const base = loadBase(storage, songId);
  return isDirty(draft, base) ? draft!.text : (base?.text ?? null);
}

export function Root({
  auth,
  storage,
  client,
  tablet: tabletProp,
  mac: macProp,
  detectDevice,
  newId = defaultNewId,
  now,
  clock,
  analysisClient,
  micSession,
  humProbe,
  loadCore,
  desktop: desktopProp,
  midi: midiProp,
  mcp: mcpProp,
  aiImport: aiImportProp,
  plugins: pluginsProp,
  imports: importsProp,
  exports: exportsProp,
  engine: engineProp,
  popout: popoutProp,
  visualizer: visualizerProp,
}: RootProps) {
  const t = useT();
  // Once, before the library first reads the index (a second call — e.g.
  // StrictMode — finds nothing left to move).
  useState(() => migrateLegacyLocal(storage, newId, now?.() ?? new Date()));
  const [tablet] = useState(() => tabletProp ?? isTouchOnly());
  const [shortcutLabel] = useState(() =>
    (macProp ?? isMac()) ? '⌘S' : 'Ctrl+S',
  );

  const session = useDriveSession({ auth, storage, client, detectDevice });
  const desktopApp = useDesktop(desktopProp);
  const desktop = desktopApp.active;
  const library = useSongLibrary(session, { now, newId, desktop });
  // Linking desktops to this Drive (#162): the web app's side.
  const links = useDesktopLinks(session, {
    loadCore,
    onReceived: () => void library.refresh(),
  });
  const [linkOpen, setLinkOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Read once per mount; the dialog saves it, and it decides only the screen
  // shown when the app opens.
  const [startScreen] = useState(() => loadDeviceSettings(storage).startScreen);
  // The cross-song inbox (#198): Web with device sync, PC only.
  const inbox = useInboxScan(session, { loadCore });
  const inboxOn = inbox.available && !desktopApp.commands && !tablet;
  // The desktop app's workspace (#216): a song opens inside the frame.
  const workspace = desktopApp.commands !== null && !tablet;
  const inboxCount = inboxCounts(
    inbox.scan,
    (id) => library.songs.some((s) => s.songId === id),
    inbox.seen,
  );

  // Ids made by `#/new` in this tab: the only unknown ids that may open as
  // an empty new song (m7-review.md R6).
  const [created] = useState(() => new Set<string>());
  const resolve = useCallback(
    (r: Route): Screen => {
      if (r.screen !== 'new') return r;
      const songId = newId();
      created.add(songId);
      return { screen: 'edit', songId };
    },
    [newId, created],
  );
  const [route, setRoute] = useState<Screen>(() =>
    resolve(parseRoute(window.location.hash)),
  );
  // Whether the current view entry was pushed by the editor's 「閲覧モード」.
  const pushedView = useRef(false);
  // Whether the current edit entry was pushed by the viewer's 「編集」 (#190).
  const pushedEdit = useRef(false);

  // The editor stays mounted (hidden) while viewing the song it was editing.
  const [editorSong, setEditorSong] = useState<string | null>(() =>
    route.screen === 'edit' ? route.songId : null,
  );
  // In the workspace the viewer is the editor's too, so the frame always
  // has the song's sync (受信箱) and its tempo / key.
  const wantEditor =
    route.screen === 'edit'
      ? route.songId
      : route.screen === 'view' && (route.songId === editorSong || workspace)
        ? route.songId
        : null;
  if (wantEditor !== editorSong) setEditorSong(wantEditor);

  // Keep the URL canonical ('' / '#view' → '#/', '#/new' → '#/edit/<id>').
  useEffect(() => {
    const hash = routeHash(route);
    if (window.location.hash !== hash) {
      window.history.replaceState(window.history.state, '', hash);
    }
  }, [route]);

  useEffect(() => {
    const onNav = () => {
      const parsed = parseRoute(window.location.hash);
      const next = resolve(parsed);
      // Replace '#/new' at once: popstate and hashchange both arrive for
      // one navigation, and must not create two new songs.
      if (parsed.screen === 'new')
        window.history.replaceState(null, '', routeHash(next));
      pushedView.current = false;
      pushedEdit.current = false;
      setRoute((cur) => (routeHash(cur) === routeHash(next) ? cur : next));
    };
    window.addEventListener('hashchange', onNav);
    window.addEventListener('popstate', onNav);
    return () => {
      window.removeEventListener('hashchange', onNav);
      window.removeEventListener('popstate', onNav);
    };
  }, [resolve]);

  const navigate = useCallback(
    (next: Route, opts: { replace?: boolean } = {}) => {
      const r = resolve(next);
      const hash = routeHash(r);
      if (opts.replace) window.history.replaceState(null, '', hash);
      else window.history.pushState(null, '', hash);
      setRoute(r);
    },
    [resolve],
  );

  const [engine] = useState(() => {
    if (engineProp !== undefined) return engineProp;
    const invoke = tauriInvoke();
    return invoke ? desktopEngine(invoke) : null;
  });
  // The desktop workspace (#216): the open song's view, what the frame
  // shows of it, and the song to offer at start.
  const [versionPlayer] = useState(() =>
    engine ? createVersionPlayer(engine) : null,
  );
  // The open song's text for the engine (D5-2), outside React state.
  const [songText] = useState(createSongTextStore);
  // A setlist's song plays in the session mode (D8-5, #240).
  const songs = library.songs;
  const wsSetId =
    workspace && engine && route.screen === 'set' && route.at !== undefined
      ? route.setId
      : null;
  // The setlist's text as its editor had it when セッション was pressed: its
  // last keys may not be in the draft yet. Until the list is read again.
  const [handedSet, setHandedSet] = useState<{
    setId: string;
    text: string;
    songs: readonly SongEntry[];
  } | null>(null);
  if (handedSet && handedSet.setId !== wsSetId) setHandedSet(null);
  const wsSetText = useMemo(
    () =>
      wsSetId === null
        ? null
        : handedSet?.setId === wsSetId && handedSet.songs === songs
          ? handedSet.text
          : localSongText(storage, wsSetId),
    [wsSetId, handedSet, songs, storage],
  );
  // A setlist's songs as files (#328).
  const openExport = useRef<(() => void) | null>(null);
  const songOf = useCallback(
    (id: string) => {
      const entry = songs.find((s) => s.songId === id);
      return entry
        ? { title: entry.title, text: localSongText(storage, id) }
        : null;
    },
    [songs, storage],
  );
  const wsSetAt = route.screen === 'set' ? (route.at ?? null) : null;
  // null = shown as elsewhere (`SetPlayScreen`): the text is not on this
  // device yet, or the song is missing.
  const wsSet = useMemo(() => {
    if (wsSetId === null || wsSetText === null || wsSetAt === null) return null;
    const set = parseBandset(wsSetText);
    const listed = playableSongs(songs);
    const songId = set.songs[wsSetAt - 1]?.song;
    const context = setPlayContext(set, listed, wsSetAt);
    if (!context || !listed.some((s) => s.songId === songId)) return null;
    // 「すぐ続ける」 (#240): the next song is loaded while this one plays.
    const { next, after } = context;
    const entry =
      next && after.kind === 'go' && after.countIn === 0
        ? set.songs[next.at - 1]
        : null;
    const following = entry
      ? {
          songId: entry.song,
          text: localSongText(storage, entry.song),
          transpose: entry.transpose,
          tempo: entry.tempo,
        }
      : null;
    return { setId: wsSetId, songId, context, following };
  }, [wsSetId, wsSetText, wsSetAt, songs, storage]);
  const wsSong = wsSet
    ? wsSet.songId
    : workspace && (route.screen === 'edit' || route.screen === 'view')
      ? route.songId
      : null;
  const [chosenView, setWsView] = useState<WorkspaceView>('score');
  const wsView = wsSet ? 'score' : chosenView;
  // 制作 / セッション (D5-3a): the session shows the song in the viewer, so
  // editing it (the viewer's 「✎ 編集」) goes back to 制作.
  const [chosenMode, setWsMode] = useState<WorkspaceMode>('production');
  const wsMode = wsSet ? 'session' : chosenMode;
  if (wsMode === 'session' && route.screen === 'edit') {
    setWsMode('production');
  }
  // The performance panel in its own window (D5-3c): only in the session
  // mode, which the frame closes the window on leaving.
  const [poppedOut, setPoppedOut] = useState(false);
  if (poppedOut && (wsMode !== 'session' || !wsSong)) setPoppedOut(false);
  const [songInfo, setSongInfo] = useState<TransportInfo>({});
  const [inboxWaiting, setInboxWaiting] = useState(0);
  const [mineCount, setMineCount] = useState<number | null>(null);
  const [wsFor, setWsFor] = useState<string | null>(null);
  /** The song being opened to show its inbox (an AI's import). */
  const [inboxOf, setInboxOf] = useState<string | null>(null);
  if (wsSong !== wsFor) {
    setWsFor(wsSong);
    setWsView(inboxOf === wsSong && wsSong ? 'inbox' : 'score');
    setInboxOf(null);
    setSongInfo({});
    setInboxWaiting(0);
    setMineCount(null);
    // Only schedules the hook's next read: no state set here.
    songText.set(null);
  }
  useEffect(() => {
    if (wsSong)
      saveLastSong(storage, {
        songId: wsSong,
        at: (now?.() ?? new Date()).toISOString(),
      });
  }, [wsSong, storage, now]);
  // To another song of the setlist (D8-5): the frame fades the song out
  // and stops it first; one move at a time.
  const leaveSong = useRef<((fadeMs?: number) => Promise<boolean>) | null>(
    null,
  );
  const movingSong = useRef(false);
  const goToSetSong = async (at: number, fadeMs?: number) => {
    if (!wsSet || movingSong.current) return false;
    const { setId, context } = wsSet;
    if (!context.list.some((s) => s.at === at && !s.missing)) return false;
    movingSong.current = true;
    try {
      if (leaveSong.current && !(await leaveSong.current(fadeMs))) return false;
      // Left meanwhile (the browser's back, the list): stay there.
      const now = parseRoute(window.location.hash);
      if (now.screen !== 'set' || now.setId !== setId || now.at !== context.at)
        return false;
      navigate({ screen: 'set', setId, at }, { replace: true });
      return true;
    } finally {
      movingSong.current = false;
    }
  };
  // The engine started the next song at this one's end (#240): it is
  // opened as it plays, nothing fades or stops.
  const setSongWentOn = () => {
    const next = wsSet?.context.next;
    if (!wsSet || !next || movingSong.current) return;
    navigate(
      { screen: 'set', setId: wsSet.setId, at: next.at },
      { replace: true },
    );
  };
  /** A song opens in the viewer; sketches and setlists in their editor. */
  const openSong = (songId: string) => {
    const sketch = library.songs.some((s) => s.songId === songId && s.sketch);
    navigate({
      screen: sketch || isSetId(songId) ? 'edit' : 'view',
      songId,
    });
  };
  /** 「受信箱を開く」 of an AI's import; the song left is saved by its editor. */
  const openInbox = (songId: string) => {
    setWsMode('production');
    if (wsSong === songId) setWsView('inbox');
    else setInboxOf(songId);
    // One that came into the folder since the list was read.
    if (!library.songs.some((s) => s.songId === songId)) void library.refresh();
    // A setlist's song leaves the setlist too.
    if (wsSong !== songId || wsSet) openSong(songId);
  };
  // 「前回のプロジェクトを開きますか？」: only at start on the list, once.
  const [lastSong] = useState(() => loadLastSong(storage));
  const [offerDone, setOfferDone] = useState(() => route.screen !== 'list');
  if (!offerDone && route.screen !== 'list') setOfferDone(true);
  // First-run setup (D1-3): decided once, when the desktop settings are
  // read: only on an installation that never finished it and has no
  // folder yet (one set up before this screen existed skips it).
  const [firstRun, setFirstRun] = useState<boolean | null>(null);
  if (firstRun === null && workspace && desktopApp.settings) {
    setFirstRun(!firstRunDone(storage) && !desktopApp.settings.root);
  }
  const firstRunShown = firstRun === true;
  const [firstRunCode, setFirstRunCode] = useState<string | null>(null);
  const firstRunCommands = firstRunShown ? desktopApp.commands : null;
  useEffect(() => {
    if (!firstRunCommands) return;
    let cancelled = false;
    void firstRunCommands
      .devices()
      .then((d) => {
        if (!cancelled) setFirstRunCode(d.me.code);
      })
      .catch((e: unknown) => console.warn('[first-run]', e));
    return () => {
      cancelled = true;
    };
  }, [firstRunCommands]);
  const offer =
    // Only once the first run is decided (`sync_settings` came) and not shown.
    workspace && !offerDone && firstRun === false
      ? lastSongOffer(lastSong, library.songs)
      : null;

  // 「サンプル曲を追加」: a new song (new id, like `#/new`) that starts as a
  // device-only draft of the sample text, then opens in the viewer (#190).
  // Saved to Drive like any new song once edited; pressing twice makes two
  // copies.
  const addSample = () => {
    const songId = newId();
    created.add(songId);
    addLocalSong(storage, songId, saintsSampleText, now?.() ?? new Date());
    navigate({ screen: 'view', songId });
  };

  // A new sketch (#175): a new song like the sample, marked as a sketch in
  // the list at once; its project gets the sketch note when the editor first
  // starts sync for it. #205: it opens where its entry says (`start`).
  const makeSketch = (text: string, start: AppStart) => {
    const songId = newId();
    created.add(songId);
    addLocalSong(storage, songId, text, now?.() ?? new Date());
    const entry = findEntry(storage, songId);
    if (entry) upsertEntry(storage, { ...entry, sketch: true });
    setSketchPending(storage, songId, true);
    setSketchStart({ songId, start });
    return songId;
  };
  /** Where the sketch made last opens (read once by its editor). */
  const [sketchStart, setSketchStart] = useState<{
    songId: string;
    start: AppStart;
  } | null>(null);
  // Only for the first open: leaving the sketch's editor forgets it.
  const editingId = route.screen === 'edit' ? route.songId : null;
  if (sketchStart && editingId !== null && editingId !== sketchStart.songId)
    setSketchStart(null);
  if (sketchStart && route.screen === 'list') setSketchStart(null);
  // 「鼻歌で残す」: the humming screens over the list, with their own history
  // entry (browser back = 「やめて戻る」); nothing is made until 「このスケッチにする」.
  const humOverlay = useOverlayHistoryEntry();
  const [humSketch, setHumSketch] = useState(false);
  const humBase = useMemo(() => parseSong(SKETCH_TEXT), []);
  const addSketch = (kind: SketchKind) => {
    if (kind === 'hum') {
      humOverlay.enter();
      setHumSketch(true);
      return;
    }
    navigate({ screen: 'edit', songId: makeSketch(SKETCH_TEXT, kind) });
  };
  const leaveHumSketch = () => {
    humOverlay.leave();
    setHumSketch(false);
  };
  const insertHumSketch = (
    song: Song,
    _label: string,
    setup: { tempo: number; key?: string },
  ) => {
    const text = serializeSong({
      ...song,
      meta: {
        ...song.meta,
        tempo: setup.tempo,
        ...(setup.key ? { key: setup.key } : {}),
      },
    });
    const songId = makeSketch(text, 'melody');
    // The screens' history entry becomes the editor's (no back + push race).
    humOverlay.release();
    setHumSketch(false);
    navigate({ screen: 'edit', songId }, { replace: true });
  };

  /** 「セットリストを作る」 (#178): a new device-only setlist, opened at once. */
  const addSet = () => {
    const setId = newSetId(newId());
    created.add(setId);
    addLocalSong(storage, setId, newSetText(), now?.() ?? new Date());
    navigate({ screen: 'edit', songId: setId });
  };

  // 「曲にする」 from the list (#175).
  const [promoting, setPromoting] = useState<string | null>(null);
  const [promoted, setPromoted] = useState<string | null>(null);
  /** 「見送る」 in the editor: the list opens with its confirm. */
  const [askDecline, setAskDecline] = useState<string | null>(null);
  /** The PC list's tab (#180), per device. */
  const [listTab, setListTab] = useState<ListTab>(() => loadListTab(storage));
  const changeListTab = (tab: ListTab) => {
    setListTab(tab);
    saveListTab(storage, tab);
  };
  /** The tablet list's 「セットリスト / 曲」 (#178), per device. */
  const [chosenTabletMode, setTabletMode] = useState<TabletMode | null>(() =>
    loadTabletMode(storage),
  );
  // Not chosen yet: the setlists first when there is one.
  const tabletMode: TabletMode =
    chosenTabletMode ??
    (library.songs.some((s) => isSetId(s.songId)) ? 'sets' : 'songs');
  const changeTabletMode = (mode: TabletMode) => {
    setTabletMode(mode);
    saveTabletMode(storage, mode);
  };
  /** The deps of acting on a song not open in the editor (`promoteSketch.ts`). */
  const songSyncDeps = (): PromoteSketchDeps => ({
    storage,
    findEntry: (id) => findEntry(storage, id),
    upsertEntry: (e) => upsertEntry(storage, e),
    entryFor,
    desktop,
    client: session.client,
    loadCore: loadCore ?? appCore,
    device: session.device,
  });
  /** 「曲にする」 from the list or the inbox: resolves false when it failed. */
  const promoteFromList = (songId: string): Promise<boolean> => {
    if (promoting) return Promise.resolve(false);
    const title = findEntry(storage, songId)?.title ?? '';
    // In the click, before any await (GIS popups).
    const token = desktop ? null : session.ensureToken();
    setPromoting(songId);
    setPromoted(null);
    return (async () => {
      try {
        if (token) await token;
        await promoteSketch(songSyncDeps(), songId);
        setPromoted(title);
        return true;
      } catch (e) {
        console.warn('[band-sheets] promote sketch', e);
        setMessage(
          '曲にできませんでした。通信を確かめて、もう一度お試しください。',
        );
        return false;
      } finally {
        setPromoting(null);
        library.reload();
      }
    })();
  };
  /** 取り込む / 見送る from the cross-song inbox (#200). */
  const decideFromList = async (d: InboxDecision) => {
    // In the click, before any await (GIS popups).
    const token = session.ensureToken();
    await token;
    try {
      await decideFromInbox(songSyncDeps(), d.songId, {
        ...d,
        at: Date.now(),
      });
      return 'done' as const;
    } catch (e) {
      if (e instanceof StaleProposal) return 'stale' as const;
      throw e;
    } finally {
      library.reload();
    }
  };

  // Drafts written by the editor (flushed when it unmounts) don't notify
  // the library: re-read when the list is shown.
  const { reload } = library;
  useEffect(() => {
    if (route.screen === 'list') reload();
  }, [route.screen, reload]);

  const [message, setMessage] = useState<string | null>(null);
  const [midi] = useState(() => {
    if (midiProp !== undefined) return midiProp;
    const invoke = tauriInvoke();
    return invoke ? desktopMidi(invoke) : null;
  });
  const [mcp] = useState(() => {
    if (mcpProp !== undefined) return mcpProp;
    const invoke = tauriInvoke();
    return invoke ? desktopMcp(invoke) : null;
  });
  const [aiCommands] = useState(() => {
    if (aiImportProp !== undefined) return aiImportProp;
    const invoke = tauriInvoke();
    return invoke ? desktopAiImport(invoke) : null;
  });
  // The files go into the sync folder: without one AIs are not offered it.
  const ai = useAiImport(desktop ? aiCommands : null);
  const [taking, setTaking] = useState(false);
  const aiQuiet = !wsSong
    ? null
    : taking
      ? 'recording'
      : wsMode === 'session'
        ? 'session'
        : null;
  // The card opened by its label, for this question only.
  const [aiOpened, setAiOpened] = useState<number | null>(null);
  if (aiOpened !== null && (!aiQuiet || !ai)) setAiOpened(null);
  const aiOpen = ai !== null && aiOpened === ai.state.ask.id;
  const aiChip = ai ? (
    <AiImportChip
      ai={ai}
      quiet={aiQuiet}
      open={aiOpen}
      onToggle={() => setAiOpened(aiOpen ? null : ai.state.ask.id)}
    />
  ) : null;
  const [imports] = useState(() => {
    if (importsProp !== undefined) return importsProp;
    const invoke = tauriInvoke();
    return invoke ? desktopImports(invoke) : null;
  });
  const [exports] = useState(() => {
    if (exportsProp !== undefined) return exportsProp;
    const invoke = tauriInvoke();
    return invoke ? desktopExports(invoke) : null;
  });
  const [plugins] = useState(() => {
    if (pluginsProp !== undefined) return pluginsProp;
    const invoke = tauriInvoke();
    return invoke ? desktopPlugins(invoke) : null;
  });
  const [popout] = useState<PopoutCommands | null>(() => {
    if (popoutProp !== undefined) return popoutProp;
    const invoke = tauriInvoke();
    return invoke ? desktopPopout(invoke) : null;
  });
  const [visualizer] = useState<OpenVisualizer | null>(() => {
    if (visualizerProp !== undefined) return visualizerProp;
    const invoke = tauriInvoke();
    return invoke ? desktopOpenVisualizer(invoke) : null;
  });
  const openVisualizer = useMemo(
    () =>
      visualizer
        ? () =>
            void visualizer().catch((e: unknown) =>
              setMessage(t('visualizer.failed', { message: String(e) })),
            )
        : undefined,
    [visualizer, t],
  );
  useEffect(() => {
    if (!openVisualizer) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isVisualizerKey(e)) return;
      e.preventDefault();
      openVisualizer();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openVisualizer]);
  const [desktopSettingsOpen, setDesktopSettingsOpen] = useState<
    false | { register: DesktopDevice | null; page?: DesktopSettingsPage }
  >(false);
  const desktopDevices = useDesktopDevices(
    desktop,
    route.screen === 'list' && !desktopSettingsOpen,
  );
  // Back on the desktop list (after editing): read the folder again, so a
  // song just saved shows its standing and writers.
  const linked = links.links.filter((l) => l.state === 'linked');
  const linkSummary =
    linked.length === 1
      ? `「${linked[0].name?.trim() || linked[0].code}」とつながっています。`
      : linked.length > 1
        ? `${linked.length} 台のデスクトップとつながっています。`
        : links.links.some((l) => l.state === 'answered')
          ? 'デスクトップから返事が届いています。確かめてつないでください。'
          : links.links.length > 0
            ? 'デスクトップ版の返事を待っています。'
            : 'つないでいるデスクトップはありません。';
  const receivedBand =
    links.received > 0 ? (
      <DeviceBand
        kind="received"
        count={links.received}
        from={linked.length === 1 ? linked[0].name?.trim() : undefined}
        onClose={links.dismissReceived}
      />
    ) : null;
  const listShownNow = route.screen === 'list';
  const refreshLibrary = library.refresh;
  const wasListShown = useRef(listShownNow);
  useEffect(() => {
    // The library reads the folder itself at start: only a return counts.
    const back = listShownNow && !wasListShown.current;
    wasListShown.current = listShownNow;
    if (!desktop || !back) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshLibrary();
    });
    return () => {
      cancelled = true;
    };
  }, [desktop, listShownNow, refreshLibrary]);
  // The web list: serve the linked desktops and receive their songs when
  // the list shows (at start, on return) and on focus.
  const refreshLinks = links.refresh;
  useEffect(() => {
    if (!links.available || !listShownNow || linkOpen) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void refreshLinks();
    });
    const onFocus = () => void refreshLinks();
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
    };
  }, [links.available, listShownNow, linkOpen, refreshLinks]);
  /** The unregistered devices the user said 「あとで」 to. */
  const [laterFor, setLaterFor] = useState('');
  const changeDesktopSettings = (next: DesktopSettings) => {
    // Sync stopped: the folder's songs leave the list (their files stay).
    if (desktopApp.settings?.root && !next.root) {
      if (applyDesktopList(storage, [], now?.() ?? new Date()))
        notifyIndexChanged(storage);
    }
    desktopApp.setSettings(next);
  };
  const [query, setQuery] = useState('');
  const [order, setOrderState] = useState<SortOrder>(() =>
    loadListOrder(storage),
  );
  const setOrder = (next: SortOrder) => {
    setOrderState(next);
    saveListOrder(storage, next);
  };

  const signIn = () => {
    // In the click handler: signIn() opens the GIS popup synchronously.
    void session.signIn();
  };
  const signInError =
    session.signInError === null
      ? undefined
      : SIGN_IN_ERROR[session.signInError];

  // A song URL this device knows nothing about (made on another device
  // since the last listing, deleted, a typo…) must never open as an empty
  // new song — saving it would make a second file for the same id (R6).
  // Signed in: wait for the running / first listing, then list once more;
  // still unknown → explain, with a way back.
  const songIdOf =
    route.screen === 'list' || route.screen === 'inbox'
      ? null
      : route.screen === 'set'
        ? route.setId
        : route.songId;
  const unknown =
    songIdOf !== null &&
    !created.has(songIdOf) &&
    !library.songs.some((s) => s.songId === songIdOf) &&
    loadBase(storage, songIdOf) === null &&
    loadDraftRecord(storage, songIdOf) === null;
  const signedIn = session.status === 'signedIn';
  /** The unknown id the last extra listing was done for. */
  const [lookedUp, setLookedUp] = useState<string | null>(null);
  const requested = useRef<string | null>(null);
  const { refresh } = library;
  const listPending =
    library.refreshing || (!library.listedAt && library.refreshError === null);
  const lookUp = unknown && signedIn && !listPending && lookedUp !== songIdOf;
  useEffect(() => {
    if (!lookUp || songIdOf === null || requested.current === songIdOf) return;
    requested.current = songIdOf;
    // Signed in: the token is there, no popup.
    void refresh().finally(() => setLookedUp(songIdOf));
  }, [lookUp, songIdOf, refresh]);
  const lookingUp =
    unknown && signedIn && (listPending || lookedUp !== songIdOf);

  const [refreshFailed, setRefreshFailed] = useState(false);
  const refreshList = () => {
    // In the click handler (may open the GIS popup).
    void refresh().then((ok) => setRefreshFailed(!ok));
  };
  if (refreshFailed && library.refreshError === null && !library.refreshing)
    setRefreshFailed(false);

  let screen;
  if (lookingUp) {
    screen = (
      <main className={styles.loading} data-testid="root-loading">
        <p role="status">Drive の曲の一覧を読み込んでいます…</p>
      </main>
    );
  } else if (unknown) {
    screen = (
      <main className={styles.unknown} data-testid="unknown-song">
        <Button variant="ghost" onClick={() => navigate({ screen: 'list' })}>
          ‹ 曲の一覧
        </Button>
        <p role="alert" className={styles.unknownText}>
          この曲は見つかりません。Drive
          で削除されたか、まだこの端末の曲の一覧に無い曲です。
          {session.configured && !signedIn
            ? ' Drive に接続すると探せます。'
            : ''}
        </p>
        {session.configured && !signedIn && (
          <Button
            onClick={() =>
              session.connected
                ? void session.ensureToken().catch(() => undefined)
                : signIn()
            }
          >
            {session.connected ? 'Drive に再接続' : 'ログイン'}
          </Button>
        )}
        {signedIn && (
          <Button disabled={library.refreshing} onClick={refreshList}>
            もう一度探す
          </Button>
        )}
      </main>
    );
  } else if (
    wsSet ||
    route.screen === 'edit' ||
    (route.screen === 'view' && (wantEditor || isSetId(route.songId)))
  ) {
    const songId = wsSet ? wsSet.songId : (route as { songId: string }).songId;
    // A setlist has no viewer of its own (yet): #/view opens its editor.
    const viewing =
      wsSet !== null || (route.screen === 'view' && !isSetId(songId));
    // #190: a song is shown first and edited from the viewer (the tablet
    // too since #192); sketches and setlists are written, so they keep the
    // editor first.
    const viewFirst =
      !isSetId(songId) &&
      !library.songs.some((s) => s.songId === songId && s.sketch);
    screen = (
      <EditorScreen
        key={songId}
        session={session}
        songId={songId}
        // The 受信箱, アレンジ and MIX views unmount the viewer (its keys
        // are on document).
        viewing={
          viewing &&
          !(
            workspace &&
            (wsView === 'inbox' ||
              wsView === 'arrange' ||
              wsView === 'mix' ||
              poppedOut)
          )
        }
        viewFirst={viewFirst}
        viewerSet={
          wsSet
            ? {
                ...wsSet.context,
                // The viewer's own auto-scroll never cuts the music: its
                // end waits.
                after: { kind: 'card', seconds: null },
                onGo: (at) => void goToSetSong(at),
                noBar: true,
                ownFullscreen: true,
              }
            : undefined
        }
        start={sketchStart?.songId === songId ? sketchStart.start : undefined}
        {...(workspace
          ? {
              panel: poppedOut
                ? ('popout' as const)
                : wsView === 'inbox'
                  ? ('inbox' as const)
                  : wsView === 'arrange'
                    ? ('arrange' as const)
                    : wsView === 'mix'
                      ? ('mix' as const)
                      : undefined,
              onSongInfo: setSongInfo,
              onSongText: songText.set,
              onExport:
                engine && exports ? () => openExport.current?.() : undefined,
              onSongEditor: songText.setEditor,
              engine,
              versionPlayer,
              onInboxCount: setInboxWaiting,
              newDraft:
                ai?.state.phase === 'done' && ai.state.ask.song === songId
                  ? ai.state.ask.id
                  : null,
              onMineCount: setMineCount,
            }
          : {})}
        onEnterView={() => {
          if (!viewFirst) {
            pushedView.current = true;
            navigate({ screen: 'view', songId });
          } else if (pushedEdit.current) {
            // 「‹ 表示に戻る」 to the viewer this editor was opened from.
            pushedEdit.current = false;
            window.history.back();
          } else {
            navigate({ screen: 'view', songId }, { replace: true });
          }
        }}
        onExitView={() => {
          if (viewFirst) {
            // The viewer's 「✎ 編集」.
            pushedEdit.current = true;
            navigate({ screen: 'edit', songId });
          } else if (pushedView.current) {
            pushedView.current = false;
            window.history.back();
          } else {
            navigate({ screen: 'edit', songId }, { replace: true });
          }
        }}
        onBackToList={() =>
          navigate(
            wsSet ? { screen: 'set', setId: wsSet.setId } : { screen: 'list' },
          )
        }
        shortcutLabel={shortcutLabel}
        touchOnly={tablet}
        analysisClient={analysisClient}
        now={now}
        newId={newId}
        loadCore={loadCore}
        desktop={desktop}
        desktopApp={desktopApp.commands !== null}
        onDeclineSketch={
          desktop
            ? undefined
            : () => {
                setAskDecline(songId);
                changeListTab('sketches');
                navigate({ screen: 'list' });
              }
        }
      />
    );
  } else if (route.screen === 'set') {
    const { setId, at } = route;
    const listed = playableSongs(library.songs);
    screen =
      at === undefined ? (
        <SetViewScreen
          key={setId}
          session={session}
          setId={setId}
          songs={listed}
          onBack={() => navigate({ screen: 'list' })}
          onPlay={(n) => navigate({ screen: 'set', setId, at: n })}
        />
      ) : (
        <SetPlayScreen
          key={setId}
          session={session}
          setId={setId}
          songs={listed}
          at={at}
          onBackToSet={() => navigate({ screen: 'set', setId })}
          onGo={(n) =>
            navigate({ screen: 'set', setId, at: n }, { replace: true })
          }
          clock={clock}
        />
      );
  } else if (route.screen === 'view') {
    screen = (
      <ViewerScreen
        key={route.songId}
        session={session}
        songId={route.songId}
        onBack={() => navigate({ screen: 'list' })}
        onEdit={() => {
          pushedEdit.current = true;
          navigate({ screen: 'edit', songId: route.songId });
        }}
        clock={clock}
      />
    );
  } else if (route.screen === 'inbox' && inboxOn) {
    screen = (
      <InboxScreen
        songs={library.songs.filter((s) => !isSetId(s.songId))}
        state={inbox}
        onBack={() => navigate({ screen: 'list' })}
        onOpenSong={(id) => {
          links.opened(id);
          navigate({ screen: 'edit', songId: id });
        }}
        onDecide={decideFromList}
        onPromote={promoteFromList}
        onDecline={(id) =>
          library.remove(id).then((r) => {
            if (r.ok) setSketchPending(storage, id, false);
            return r.ok;
          })
        }
      />
    );
  } else if (
    library.songs.length === 0 &&
    // The desktop app has no Drive sign-in: its list tells about the folder.
    !desktopApp.commands &&
    session.status !== 'signedIn' &&
    session.status !== 'expired' &&
    // #102 「すぐ曲一覧」: start on the list with this device's songs only.
    startScreen !== 'list'
  ) {
    screen = (
      <SignInScreen
        configured={session.configured}
        signingIn={session.signingIn}
        error={signInError}
        onSignIn={signIn}
        onStartWithoutSignIn={() => navigate({ screen: 'new' })}
        onAddSample={addSample}
      />
    );
  } else if (tablet) {
    screen = (
      <TabletList
        library={library}
        refreshFailed={refreshFailed}
        onRefresh={refreshList}
        signedOut={session.configured && !session.connected}
        signingIn={session.signingIn}
        onSignIn={signIn}
        onSignOut={() => void session.signOut()}
        query={query}
        onQueryChange={setQuery}
        order={order}
        onOrderChange={setOrder}
        onOpenView={(id) => {
          links.opened(id);
          navigate({ screen: 'view', songId: id });
        }}
        mode={tabletMode}
        onModeChange={changeTabletMode}
        onOpenSet={(setId) => navigate({ screen: 'set', setId })}
        onOpenSettings={() => setSettingsOpen(true)}
        now={now}
        notice={receivedBand}
      />
    );
  } else {
    const report =
      (what: '名前の変更' | '複製' | '削除' | '見送り') => (r: ActionResult) =>
        setMessage(actionError(r, what));
    const summaries = Object.values(library.folderSummaries);
    const waiting =
      summaries.length > 0 && summaries.every((x) => !x.isMainline);
    const unregistered = desktopDevices?.unregistered ?? [];
    const unregisteredKey = unregistered.map((d) => d.device).join(' ');
    const desktopBand =
      desktop && desktopDevices && waiting ? (
        <DeviceBand
          kind="waiting"
          code={desktopDevices.me.code}
          onOpenSettings={() => setDesktopSettingsOpen({ register: null })}
        />
      ) : desktop && unregistered.length > 0 && laterFor !== unregisteredKey ? (
        <DeviceBand
          kind="unregistered"
          devices={unregistered}
          onRegister={(d) => setDesktopSettingsOpen({ register: d })}
          onLater={() => setLaterFor(unregisteredKey)}
        />
      ) : null;
    screen = (
      <SongList
        songs={library.songs}
        statuses={library.statuses}
        signedIn={session.connected}
        configured={session.configured}
        onSignIn={signIn}
        onSignOut={() => void session.signOut()}
        signingIn={session.signingIn}
        onRefresh={refreshList}
        refreshing={library.refreshing}
        connection={
          library.banner
            ? {
                kind: library.banner,
                listedAt: library.listedAt,
                onRetry: () => void library.refresh(),
                retrying: library.refreshing,
              }
            : undefined
        }
        onNew={() => navigate({ screen: 'new' })}
        onAddSample={addSample}
        onOpen={(id) => {
          links.opened(id);
          navigate({ screen: 'edit', songId: id });
        }}
        onOpenView={(id) => {
          links.opened(id);
          navigate({ screen: 'view', songId: id });
        }}
        accountDesktop={links.available ? { summary: linkSummary } : undefined}
        onOpenSettings={
          desktopApp.commands ? undefined : () => setSettingsOpen(true)
        }
        notice={
          <>
            {receivedBand}
            {promoted !== null ? (
              <div
                className={noticeStyles.info}
                role="status"
                data-testid="sketch-promoted"
              >
                <p className={noticeStyles.text}>
                  「{promoted}」を曲にしました。「曲」のタブに並んでいます。
                </p>
                <Button onClick={() => setPromoted(null)}>閉じる</Button>
              </div>
            ) : null}
          </>
        }
        sketches={
          desktop ||
          (session.status === 'signedIn' && deviceSyncEnabled(storage))
            ? {
                onNew: addSketch,
                onPromote: promoteFromList,
                promoting,
                ask: askDecline,
                onAsked: () => setAskDecline(null),
                ...(desktop
                  ? {}
                  : {
                      onDecline: (id: string) =>
                        void library.remove(id).then((r) => {
                          if (r.ok) setSketchPending(storage, id, false);
                          report('見送り')(r);
                        }),
                    }),
              }
            : undefined
        }
        fromDesktop={links.fromDesktop}
        inbox={
          inboxOn
            ? {
                count: inboxCount.proposals + inboxCount.newResults,
                onOpen: () => navigate({ screen: 'inbox' }),
              }
            : undefined
        }
        aiAsksFor={ai?.state.phase === 'asking' ? ai.state.ask.song : null}
        canRename={library.canRename}
        onRename={(id, title) =>
          void library.rename(id, title).then(report('名前の変更'))
        }
        onDuplicate={(id) => void library.duplicate(id).then(report('複製'))}
        onDelete={(id) => void library.remove(id).then(report('削除'))}
        busy={library.busyId !== null}
        order={order}
        onOrderChange={setOrder}
        tab={listTab}
        onTabChange={changeListTab}
        sets={
          desktop ||
          (session.status === 'signedIn' && deviceSyncEnabled(storage))
            ? {
                onNew: addSet,
                onPlay: (setId) => navigate({ screen: 'set', setId }),
                // The desktop's folder has no trash yet (like 見送る).
                ...(desktop
                  ? {}
                  : {
                      onDelete: (id: string) =>
                        void library.remove(id).then(report('削除')),
                    }),
              }
            : undefined
        }
        now={now?.()}
        desktopFolder={
          desktopApp.commands && desktopApp.settings
            ? {
                root: desktopApp.settings.root,
                onOpenVisualizer: openVisualizer,
                onOpenSettings: () =>
                  setDesktopSettingsOpen({ register: null }),
                rowOf: desktop
                  ? (id, st) =>
                      folderRow(
                        library.folderSummaries[id],
                        st,
                        desktopApp.settings!,
                        desktopDevices,
                      )
                  : undefined,
                band: desktopBand,
              }
            : undefined
        }
      />
    );
  }

  if (firstRunShown && desktopApp.commands && desktopApp.settings) {
    const commands = desktopApp.commands;
    screen = (
      <FirstRun
        root={desktopApp.settings.root}
        name={desktopApp.settings.name}
        owner={desktopApp.settings.owner}
        code={firstRunCode}
        onPickFolder={async () => {
          const path = await commands.pickFolder();
          if (!path) return null;
          changeDesktopSettings(await commands.setRoot(path));
          const songs = await commands.list();
          return { path, songs: songs.length };
        }}
        onClearFolder={async () => {
          changeDesktopSettings(await commands.setRoot(null));
        }}
        onSaveProfile={async (name, owner) => {
          changeDesktopSettings(await commands.setProfile(name, owner));
        }}
        onDone={() => {
          markFirstRunDone(storage);
          setFirstRun(false);
          if (route.screen !== 'list') navigate({ screen: 'list' });
        }}
      />
    );
  } else if (wsSong) {
    const title =
      library.songs.find((s) => s.songId === wsSong)?.title ??
      t('workspace.untitledSong');
    screen = (
      <WorkspaceFrame
        title={title}
        transport={songInfo}
        songText={songText}
        place={
          desktop ? t('workspace.place.folder') : t('workspace.place.thisPc')
        }
        view={wsView}
        onView={setWsView}
        songId={wsSong}
        storage={storage}
        mode={wsMode}
        set={wsSet?.context}
        onGoSong={goToSetSong}
        following={wsSet?.following}
        onWentOn={setSongWentOn}
        leaveSongRef={leaveSong}
        onMode={(next) => {
          if (wsSet) {
            // 制作: this song by itself.
            if (next === 'production') {
              setWsMode(next);
              navigate({ screen: 'view', songId: wsSet.songId });
            }
            return;
          }
          if (next === 'session' && isSetId(wsSong)) {
            // A setlist plays from its first song.
            const text = songText.get() ?? localSongText(storage, wsSong) ?? '';
            const listed = playableSongs(library.songs);
            const first = parseBandset(text).songs.findIndex((s) =>
              listed.some((l) => l.songId === s.song),
            );
            if (first >= 0) {
              setHandedSet({ setId: wsSong, text, songs: library.songs });
              navigate({ screen: 'set', setId: wsSong, at: first + 1 });
              return;
            }
          }
          if (next === 'session') {
            setWsView('score');
            if (route.screen === 'edit') {
              navigate({ screen: 'view', songId: wsSong });
            }
          }
          setWsMode(next);
        }}
        inboxCount={inboxWaiting}
        plugins={plugins}
        onRecording={setTaking}
        notice={aiChip}
        imports={imports}
        exports={exports}
        songOf={songOf}
        openExportRef={openExport}
        versionPlayer={versionPlayer}
        mineCount={mineCount}
        onOpenSettings={(page) =>
          setDesktopSettingsOpen({ register: null, page })
        }
        settingsOpen={desktopSettingsOpen !== false}
        engine={engine}
        popout={popout}
        onOpenVisualizer={openVisualizer}
        poppedOut={poppedOut}
        onPoppedOut={setPoppedOut}
        side={
          <ProjectSideView
            songs={library.songs}
            currentId={wsSong}
            order={order}
            onOpen={openSong}
            onExpand={() => navigate({ screen: 'list' })}
          />
        }
      >
        {screen}
      </WorkspaceFrame>
    );
  }

  const listShown = route.screen === 'list';
  return (
    <MidiProvider commands={midi}>
      {humSketch && listShown ? (
        <Suspense
          fallback={
            <p role="status" className={styles.loading}>
              読み込んでいます…
            </p>
          }
        >
          <HumImportScreen
            song={humBase}
            partIndex={-1}
            initialLabel={HUM_SKETCH_LABEL}
            ts={HUM_SKETCH_TS}
            storage={storage}
            client={analysisClient}
            micSession={micSession}
            {...(humProbe ? { probe: humProbe } : {})}
            sketch
            onInsert={insertHumSketch}
            onBack={leaveHumSketch}
            backRequest={humOverlay.backRequest}
            onStay={humOverlay.stay}
          />
        </Suspense>
      ) : (
        screen
      )}
      <AiImportCard
        ai={ai}
        shown={!aiQuiet || aiOpen}
        focus={aiOpen}
        openSong={wsSong}
        locked={taking}
        onOpenInbox={openInbox}
      />
      {wsSong ? null : <div className={aiStyles.loose}>{aiChip}</div>}
      {(listShown || wsSong) &&
      desktopSettingsOpen &&
      desktopApp.commands &&
      desktopApp.settings ? (
        <DesktopSettingsDialog
          open
          initialPage={desktopSettingsOpen.page}
          onClose={() => {
            setDesktopSettingsOpen(false);
            // Registering changes the songs' writers: read the folder again.
            if (desktop) void library.refresh();
          }}
          storage={storage}
          sync={
            <DesktopSyncPage
              register={desktopSettingsOpen.register}
              onRegisterEnd={() => setDesktopSettingsOpen({ register: null })}
              commands={desktopApp.commands}
              settings={desktopApp.settings}
              onSettings={changeDesktopSettings}
              folderLocked={
                wsSong
                  ? '曲を開いているあいだは、同期フォルダを変えられません。一覧に戻ってから変えてください。'
                  : undefined
              }
            />
          }
          midi={midi ? <MidiSettingsPage midi={midi} /> : null}
          ai={mcp ? <AiSettingsPage mcp={mcp} /> : null}
          audio={engine ? <AudioSettingsPage engine={engine} /> : null}
          plugins={plugins ? <PluginSettingsPage plugins={plugins} /> : null}
        />
      ) : null}
      {listShown && settingsOpen && !desktopApp.commands ? (
        <SettingsDialog
          open
          onClose={() => setSettingsOpen(false)}
          storage={storage}
          account={{
            configured: session.configured,
            signedIn: session.connected,
            signingIn: session.signingIn,
            onSignIn: signIn,
            onSignOut: () => void session.signOut(),
          }}
          desktopLink={
            links.available && !tablet
              ? {
                  summary: linkSummary,
                  label:
                    links.links.length > 0
                      ? 'つないだデスクトップ…'
                      : 'デスクトップ版とつなぐ…',
                  onOpen: () => {
                    links.clearError();
                    setSettingsOpen(false);
                    setLinkOpen(true);
                  },
                }
              : undefined
          }
        />
      ) : null}
      {listShown && linkOpen && links.available && !tablet ? (
        <DesktopLinkDialog
          links={links.links}
          songCount={library.songs.length}
          checkedAt={links.checkedAt}
          busy={links.busy}
          progress={links.progress}
          error={links.error}
          onCreate={links.create}
          onConfirm={(link) =>
            links.confirm(
              link,
              library.songs.flatMap((s) =>
                s.fileId ? [{ songId: s.songId, fileId: s.fileId }] : [],
              ),
            )
          }
          onRemove={links.remove}
          onPoll={links.poll}
          onClose={() => setLinkOpen(false)}
        />
      ) : null}
      {listShown && offer && lastSong ? (
        <ConfirmDialog
          open
          title={t('startOffer.title')}
          message={t('startOffer.message', {
            title: offer.title,
            when: formatWhen(lastSong.at, now?.()),
          })}
          confirmLabel={t('startOffer.open')}
          cancelLabel={t('startOffer.stay')}
          onConfirm={() => {
            setOfferDone(true);
            openSong(offer.songId);
          }}
          onCancel={() => setOfferDone(true)}
        />
      ) : null}
      {listShown && (message || (signInError && library.songs.length > 0)) && (
        <div className={styles.toast} role="alert" data-testid="root-message">
          <span>{message ?? signInError}</span>
          {message && (
            <button
              type="button"
              className={styles.close}
              onClick={() => setMessage(null)}
            >
              閉じる
            </button>
          )}
        </div>
      )}
    </MidiProvider>
  );
}

function TabletList({
  library,
  refreshFailed,
  onRefresh,
  signedOut,
  signingIn,
  onSignIn,
  onSignOut,
  query,
  onQueryChange,
  order,
  onOrderChange,
  onOpenView,
  now,
  notice,
  mode,
  onModeChange,
  onOpenSet,
  onOpenSettings,
}: {
  onOpenSettings?: () => void;
  mode: TabletMode;
  onModeChange: (mode: TabletMode) => void;
  onOpenSet: (setId: string) => void;
  library: SongLibrary;
  refreshFailed: boolean;
  onRefresh: () => void;
  signedOut: boolean;
  signingIn: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
  query: string;
  onQueryChange: (q: string) => void;
  order: SortOrder;
  onOrderChange: (o: SortOrder) => void;
  onOpenView: (songId: string) => void;
  now?: () => Date;
  notice?: ReactNode;
}) {
  const offline = library.banner === 'offline';
  return (
    <div className={styles.tablet}>
      {signedOut && (
        <div className={styles.tabletBar}>
          <span>ログインすると Drive の曲が出ます。</span>
          <AccountMenu
            signedIn={false}
            onSignIn={onSignIn}
            onSignOut={onSignOut}
            busy={signingIn}
          />
        </div>
      )}
      {library.banner && library.banner !== 'offline' && (
        <ConnectionBanner
          kind={library.banner}
          onRetry={() => void library.refresh()}
          retrying={library.refreshing}
        />
      )}
      {notice}
      <TabletSongList
        songs={library.songs.filter((s) => !s.sketch && !isSetId(s.songId))}
        sets={library.songs.filter((s) => isSetId(s.songId))}
        onOpenSettings={onOpenSettings}
        mode={mode}
        onModeChange={onModeChange}
        onOpenSet={onOpenSet}
        cachedIds={library.cachedIds}
        query={query}
        onQueryChange={onQueryChange}
        order={order}
        onOrderChange={onOrderChange}
        offline={offline}
        listedAt={library.listedAt}
        refreshing={library.refreshing}
        refreshFailed={refreshFailed}
        onRefresh={onRefresh}
        onOpenView={onOpenView}
        now={now?.()}
      />
    </div>
  );
}
