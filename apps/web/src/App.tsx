import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useId,
  useMemo,
  useState,
} from 'react';
import styles from './App.module.css';
import { Button } from './components/Button/Button';
import { DrumEditor } from './components/DrumEditor/DrumEditor';
import { EditorErrorBoundary } from './components/EditorErrorBoundary/EditorErrorBoundary';
import { EasyEditor, type Step } from './components/EasyEditor/EasyEditor';
import {
  MelodyEditor,
  type HumImportRequest,
} from './components/MelodyEditor/MelodyEditor';
import { SegmentedControl } from './components/SegmentedControl/SegmentedControl';
import { SongInfoPopover } from './components/SongInfoPopover/SongInfoPopover';
import { Tabs } from './components/Tabs/Tabs';
import { TextEditor } from './components/TextEditor/TextEditor';
import { Viewer } from './components/Viewer/Viewer';
import { useOverlayHistoryEntry } from './hooks/useOverlayHistoryEntry';
import { useAutosave } from './hooks/useAutosave';
import { isHardwareKey } from './lib/hardwareKeyboard';
import { lyricsText } from './lib/lyrics';
import { clearStaleMetaLines, type MetaField } from './lib/meta';
import { parseSong } from './lib/parseSong';
import { newSongText, serializeSong, UNTITLED } from './lib/serializeSong';
import { sectionLabels } from './lib/sections';
import type { AnalysisClient } from './analysis/types';
import type { MicSession } from './audio/micSession.types';
import type { ViewerSet } from './lib/setPlay';
import type { Song, SongMeta } from './lib/song';
import {
  LOCAL_SONG_ID,
  getLocalStorage,
  hasHardwareKeyboard,
  loadDraftRecord,
  loadEditorMode,
  rememberHardwareKeyboard,
  saveEditorMode,
  type EditorMode,
  type KeyValueStorage,
} from './lib/storage';

// 「鼻歌から下書き」 (S2 → S4) is its own chunk with the analysis client: the editor loads it on first use only.
const HumImportScreen = lazy(() =>
  import('./screens/HumImportScreen').then((m) => ({
    default: m.HumImportScreen,
  })),
);

export type AppProps = {
  /** Defaults to `window.localStorage`; stories / tests pass their own. */
  storage?: KeyValueStorage | null;
  /**
   * All of App's state is initialized once per mount from `songId`,
   * `initialText` and `baseVersion`; a caller switching songs must remount
   * App (`<App key={songId} />`, m3-review.md N7).
   */
  songId?: string;
  /**
   * The text the editor opens with. When omitted App reads the stored draft
   * of `songId` (or starts a new song) — kept so a bare `<App />` still works.
   */
  initialText?: string;
  /** Drive version editing started from (null: not on Drive). Saved with drafts. */
  baseVersion?: string | null;
  /** Touch-only device (Root computes it once): no humming import entry (plan §4: PC only). */
  touchOnly?: boolean;
  /** The humming import's analysis client. Default: the real one, made on the first run. */
  analysisClient?: AnalysisClient;
  /** The humming import's mic (「マイクで録る」). Default: the real one, made when the screen opens. */
  micSession?: MicSession;
  /** Header slots: left of the song info (e.g. 「‹ 曲の一覧」) / right (save UI). */
  headerStart?: ReactNode;
  headerEnd?: ReactNode;
  /** Called with the new text on every edit (not for the initial text). */
  onTextChange?: (text: string) => void;
  /**
   * Text from outside the editor (another device's change, issue #144):
   * each new object replaces the text without remounting (tabs, selections
   * and drafts of the editors stay). Not reported through `onTextChange`.
   */
  incoming?: { text: string };
  /**
   * Chart section labels another device changed at the same time (案A/案B,
   * issue #149): marked in the chart editors.
   */
  otherVersions?: readonly string[];
  /**
   * Viewer mode, controlled by the caller (which owns the URL hash). When
   * `viewing` is undefined App keeps it in local state (no URL involved).
   * The editors stay mounted (hidden) while viewing.
   */
  viewing?: boolean;
  onEnterView?: () => void;
  onExitView?: () => void;
  /** Label of the viewer's back button (default 「← 編集に戻る」). */
  viewBackLabel?: string;
  /**
   * The viewer comes first (#190): no 「閲覧モード」 in the header (the
   * caller's `headerStart` goes back to the viewer); the viewer's back button
   * is 「‹ 曲の一覧」 (`onViewerBack`) and its 「✎ 編集」 calls `onExitView`.
   */
  viewFirst?: boolean;
  onViewerBack?: () => void;
  /** The song plays as one of a setlist (D8-5): the viewer's `set`. */
  viewerSet?: ViewerSet;
  /**
   * Where a new sketch opens (#205), read once at mount: 'lyrics' = かんたん
   * 入力 step 1 with the lyrics field focused, 'chords' = テキスト入力 focused,
   * 'melody' = the メロディ tab on the first section (a 鼻歌 sketch). The
   * editor mode saved for this device does not change.
   */
  start?: AppStart;
};

export type AppStart = 'lyrics' | 'chords' | 'melody';

const MODE_HINT =
  'どちらも同じ ChordPro テキストを編集するので、いつ切り替えても内容はそのままです。';

type Instrument = 'chart' | 'melody' | 'drums';

const MODES: { value: EditorMode; label: string }[] = [
  { value: 'easy', label: 'かんたん入力' },
  { value: 'text', label: 'テキスト入力' },
];

const META_FIELDS: MetaField[] = ['title', 'key', 'tempo', 'time'];

/**
 * Scalar meta fields that went from set to empty between `prev` and `next`
 * (m3-review.md F1/N5): exactly the fields SongInfoPopover's 適用 actually
 * cleared, used to call `clearStaleMetaLines` for those fields only — never
 * inferred from "the field happens to be undefined" (that also covers a
 * field that was already unset, or a line relocated there by some unrelated
 * transformation such as applyLyrics merging sections, neither of which the
 * user cleared).
 */
function clearedMetaFields(prev: SongMeta, next: SongMeta): MetaField[] {
  return META_FIELDS.filter((field) => {
    const was =
      field === 'title' ? prev.title !== '' : prev[field] !== undefined;
    const now =
      field === 'title' ? next.title === '' : next[field] === undefined;
    return was && now;
  });
}

function App({
  storage,
  songId = LOCAL_SONG_ID,
  initialText,
  baseVersion,
  touchOnly = false,
  analysisClient,
  micSession,
  headerStart,
  headerEnd,
  onTextChange,
  incoming,
  otherVersions,
  viewing: viewingProp,
  onEnterView,
  onExitView,
  viewBackLabel,
  viewFirst = false,
  onViewerBack,
  viewerSet,
  start,
}: AppProps) {
  const store = useMemo(
    () => (storage === undefined ? getLocalStorage() : storage),
    [storage],
  );
  // The ChordPro text is the single source of truth (docs/m3-plan.md, 1).
  const [initialDraft] = useState(() =>
    initialText === undefined ? loadDraftRecord(store, songId) : null,
  );
  const [text, setTextState] = useState(
    () => initialText ?? initialDraft?.text ?? newSongText(),
  );
  const [openedText] = useState(text);
  const openedBase = baseVersion ?? initialDraft?.baseVersion ?? null;
  const onTextChangeRef = useRef(onTextChange);
  useEffect(() => {
    onTextChangeRef.current = onTextChange;
  });
  // Once the text has diverged from the opened text, report every later
  // change too — including an edit back to the opened text, or the parent
  // would keep (and save) the last diverged text. Reported synchronously
  // from the change itself (not from an effect), so a Ctrl+S right after
  // typing saves the new text.
  const changedRef = useRef(false);
  const lastTextRef = useRef(text);
  const setText = useCallback(
    (next: string) => {
      setTextState(next);
      if (next === lastTextRef.current) return;
      lastTextRef.current = next;
      if (next !== openedText) changedRef.current = true;
      if (changedRef.current) onTextChangeRef.current?.(next);
    },
    [openedText],
  );
  const [prevIncoming, setPrevIncoming] = useState(incoming);
  if (incoming !== prevIncoming) {
    setPrevIncoming(incoming);
    if (incoming) setTextState(incoming.text);
  }
  useEffect(() => {
    // After an incoming text: an edit back to the previous text is reported.
    lastTextRef.current = text;
    if (text !== openedText) changedRef.current = true;
  }, [text, openedText]);
  const song = useMemo(() => parseSong(text), [text]);
  const [startAt] = useState(start);
  const [mode, setMode] = useState<EditorMode>(() =>
    startAt === 'lyrics'
      ? 'easy'
      : startAt === 'chords'
        ? 'text'
        : loadEditorMode(store),
  );
  const [instrument, setInstrument] = useState<Instrument>(() =>
    startAt === 'melody' && !touchOnly ? 'melody' : 'chart',
  );
  // Editor A's step-1 draft, lifted out of EasyEditor so it survives
  // switching to editor B and back without applying (m3-review.md R3).
  // `easyBase` is the lyrics text the draft was created from; comparing the
  // draft against it tells an untouched draft (safe to refresh whenever the
  // song's lyrics change) from one the user actually edited (m3-review.md
  // N1 — without this, a step-1 draft went stale when editor B changed the
  // lyrics, and re-applying it deleted the new lines).
  const currentLyrics = lyricsText(song);
  const [easyStep, setEasyStep] = useState<Step>(() =>
    currentLyrics === '' ? 'lyrics' : 'chords',
  );
  const [easyDraft, setEasyDraft] = useState(() => currentLyrics);
  const [easyBase, setEasyBase] = useState(() => currentLyrics);
  // Previous currentLyrics, tracked during render rather than in an effect
  // (React's "adjusting state when a prop changes" pattern) so a lyrics
  // change is handled in the same commit instead of an extra effect round
  // trip. An untouched draft (never diverged from its base) just follows
  // the song's lyrics, including the step: no lyrics → step 1, lyrics and
  // no edited draft → step 2 (m3-review.md N1). An edited draft is left in
  // place; `lyricsChangedNotice` below offers to reset or knowingly keep it.
  const [prevLyrics, setPrevLyrics] = useState(currentLyrics);
  if (currentLyrics !== prevLyrics) {
    setPrevLyrics(currentLyrics);
    if (easyDraft === easyBase) {
      setEasyDraft(currentLyrics);
      setEasyBase(currentLyrics);
      setEasyStep(currentLyrics === '' ? 'lyrics' : 'chords');
    }
  }

  // Shown in step 1 when the draft diverged from its base AND the base
  // itself changed since (m3-review.md N1).
  const lyricsChangedNotice =
    easyDraft !== easyBase && currentLyrics !== easyBase;
  const resetEasyDraft = () => {
    setEasyDraft(currentLyrics);
    setEasyBase(currentLyrics);
  };
  const keepEasyDraft = () => setEasyBase(currentLyrics);

  const modeHintId = useId();

  // Viewer mode is controlled by the caller (it owns the URL hash). Without
  // a `viewing` prop App keeps the flag itself.
  const [localViewing, setLocalViewing] = useState(false);
  const viewing = viewingProp ?? localViewing;
  const enterView = () => {
    if (viewingProp === undefined) setLocalViewing(true);
    onEnterView?.();
  };
  const exitView = () => {
    if (viewingProp === undefined) setLocalViewing(false);
    onExitView?.();
  };

  useAutosave(text, songId, store, openedBase);

  // The humming import screens replace the editor (which stays mounted, hidden) until inserted / cancelled.
  // Opening them pushes ONE history entry (same URL, so Root's hash routing does not see it): browser back acts
  // like 「やめて戻る」, and leaving by a button consumes the entry, so back from the editor still goes to the list
  // (`useOverlayHistoryEntry`).
  const [hum, setHum] = useState<HumImportRequest | null>(null);
  const humEntry = !touchOnly;

  // #192: a touch-only device edits the chord chart only, until a character
  // key pressed outside a text field shows it has a hardware keyboard (then
  // the melody and drum tabs stay, per device).
  const [keyboard, setKeyboard] = useState(
    () => !touchOnly || hasHardwareKeyboard(store),
  );
  useEffect(() => {
    if (keyboard) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isHardwareKey(e)) return;
      rememberHardwareKeyboard(store);
      setKeyboard(true);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [keyboard, store]);
  const [shownSection, setShownSection] = useState<{
    label: string;
    seq: number;
  } | null>(() => {
    const first = sectionLabels(song)[0]?.label;
    return startAt === 'melody' && first ? { label: first, seq: 0 } : null;
  });
  /** A new value = focus the 「鼻歌から下書き」 button again (after 「やめて戻る」). */
  const [entryFocus, setEntryFocus] = useState(0);
  const overlay = useOverlayHistoryEntry();

  const openHum = (req: HumImportRequest) => {
    overlay.enter();
    setHum(req);
  };
  const closeHum = () => {
    overlay.leave();
    setHum(null);
  };
  const leaveHum = () => {
    closeHum();
    setEntryFocus((n) => n + 1);
  };
  const insertHum = (next: Song, label: string) => {
    setText(serializeSong(next));
    closeHum();
    setShownSection((s) => ({ label, seq: (s?.seq ?? 0) + 1 }));
  };

  const title = song.meta.title.trim() || UNTITLED;
  useEffect(() => {
    document.title = viewing
      ? `${title} - 閲覧 - band-sheets`
      : `${title} - band-sheets`;
  }, [title, viewing]);

  const changeMode = (next: EditorMode) => {
    setMode(next);
    saveEditorMode(store, next);
  };

  const requestTextEdit = () => {
    exitView();
    setInstrument('chart');
    changeMode('text');
  };

  const chartPanel = (
    <div className={styles.chartPanel}>
      {/* Keeps the heading order h1 → h2 → h3 (editor section headings). */}
      <h2 className={styles.srOnly}>コード譜</h2>
      <div className={styles.modeBar}>
        <SegmentedControl
          label="入力方法"
          options={MODES}
          value={mode}
          onChange={changeMode}
          aria-describedby={modeHintId}
        />
        <p id={modeHintId} className={styles.hint}>
          {MODE_HINT}
        </p>
      </div>
      {mode === 'easy' ? (
        <EasyEditor
          song={song}
          onChange={(next) => setText(serializeSong(next))}
          step={easyStep}
          onStepChange={setEasyStep}
          draft={easyDraft}
          onDraftChange={(next) => {
            setEasyDraft(next);
            // Starting fresh from the song (editLyrics) sets the draft to
            // exactly the current lyrics: treat that as a new base too.
            if (next === currentLyrics) setEasyBase(currentLyrics);
          }}
          lyricsChangedNotice={lyricsChangedNotice}
          onResetDraft={resetEasyDraft}
          onKeepDraft={keepEasyDraft}
          otherVersions={otherVersions}
          focusOnMount={startAt === 'lyrics'}
        />
      ) : (
        <div className={styles.textEditor}>
          <TextEditor
            text={text}
            onTextChange={setText}
            otherVersions={otherVersions}
            focusOnMount={startAt === 'chords'}
          />
        </div>
      )}
    </div>
  );

  // The melody and drum editors (#192: only with a keyboard).
  const keyboardTabs: { id: Instrument; label: string; content: ReactNode }[] =
    [
      {
        id: 'melody',
        label: 'メロディ',
        // Each editor tab has its own error boundary (m5-review.md R1):
        // every panel stays mounted, so an exception in one would
        // otherwise blank the whole app. It resets when the text changes.
        content: (
          <EditorErrorBoundary
            resetKey={text}
            onRequestTextEdit={requestTextEdit}
          >
            <MelodyEditor
              song={song}
              onChange={(next) => setText(serializeSong(next))}
              onRequestTextEdit={requestTextEdit}
              onHumImport={humEntry ? openHum : undefined}
              focusHumEntry={entryFocus}
              showSection={shownSection}
              active={instrument === 'melody' && !viewing && hum === null}
            />
          </EditorErrorBoundary>
        ),
      },
      {
        id: 'drums',
        label: 'ドラム',
        content: (
          <EditorErrorBoundary
            resetKey={text}
            onRequestTextEdit={requestTextEdit}
          >
            <DrumEditor
              song={song}
              onChange={(next) => setText(serializeSong(next))}
              onRequestTextEdit={requestTextEdit}
            />
          </EditorErrorBoundary>
        ),
      },
    ];

  return (
    <>
      {viewing && (
        <div className={styles.viewer}>
          <EditorErrorBoundary
            resetKey={text}
            onRequestTextEdit={requestTextEdit}
          >
            <Viewer
              // A setlist may have one song twice.
              key={viewerSet ? `${songId}:${viewerSet.at}` : songId}
              song={song}
              songId={songId}
              storage={store}
              set={viewerSet}
              onExit={viewFirst && onViewerBack ? onViewerBack : exitView}
              backLabel={
                viewerSet
                  ? '‹ セットリスト'
                  : viewFirst
                    ? '‹ 曲の一覧'
                    : viewBackLabel
              }
              onEdit={viewFirst ? exitView : undefined}
            />
          </EditorErrorBoundary>
        </div>
      )}
      {hum && !viewing && (
        <Suspense
          fallback={
            <p role="status" className={styles.hint}>
              読み込んでいます…
            </p>
          }
        >
          <HumImportScreen
            song={song}
            partIndex={hum.partIndex}
            partName={hum.partName}
            initialLabel={hum.label}
            ts={hum.ts}
            keySig={hum.keySig}
            client={analysisClient}
            micSession={micSession}
            storage={store}
            onInsert={insertHum}
            onBack={leaveHum}
            backRequest={overlay.backRequest}
            onStay={overlay.stay}
          />
        </Suspense>
      )}
      <div className={styles.app} hidden={viewing || hum !== null}>
        <header className={styles.header}>
          <div className={styles.headerInner}>
            <div className={styles.headerLead}>
              {headerStart}
              <div className={styles.songInfo}>
                <span className={styles.brand}>band-sheets</span>
                <h1 className={styles.title}>{title}</h1>
                <SongInfoPopover
                  meta={song.meta}
                  onChange={(meta) => {
                    const cleared = clearStaleMetaLines(
                      song,
                      clearedMetaFields(song.meta, meta),
                    );
                    setText(serializeSong({ ...cleared, meta }));
                  }}
                />
              </div>
            </div>
            <div className={styles.headerActions}>
              {!viewFirst && (
                <Button variant="secondary" onClick={enterView}>
                  閲覧モード
                </Button>
              )}
              {headerEnd}
            </div>
          </div>
        </header>
        <Tabs
          label="楽器"
          selected={keyboard ? instrument : 'chart'}
          onSelect={setInstrument}
          barClassName={styles.tabBar}
          listClassName={keyboard ? styles.tabList : undefined}
          rowClassName={styles.tabList}
          panelClassName={styles.main}
          barEnd={
            keyboard ? undefined : (
              <p className={styles.tabNote} data-testid="keyboard-note">
                メロディとドラムの編集はキーボードが要ります。キーボードをつないで文字のキーを
                1 つ押すと出てきます。
              </p>
            )
          }
          tabs={[
            { id: 'chart', label: 'コード譜', content: chartPanel },
            ...(keyboard ? keyboardTabs : []),
          ]}
        />
      </div>
    </>
  );
}

export default App;
