/**
 * One song in the editor (docs/m7-plan.md, T16): `App` + the header's
 * 「‹ 曲の一覧」 and `SaveStatus`, the open dialog (B/C), the conflict
 * dialog, Ctrl+S / ⌘S, the 「保存せずに一覧に戻りますか？」 confirm, the
 * 「前回読み込んだバージョンです」 notice (m7-review.md R2) and the 「Drive にこの曲の
 * ファイルが見つかりません」 confirm (R14).
 *
 * Viewing (「閲覧モード」) stays inside `App` (the editor tree is kept,
 * hidden); the caller owns the URL and passes `viewing`.
 *
 * Device sync (issue #144, signed in): the song is saved into this device's
 * file (`useDeviceSync`) instead of the M7 `.bandsheet` flow — no open
 * dialog (a draft is merged as an edit), no conflict dialog, no leave
 * confirm; other devices' changes arrive as App's `incoming`, and 案A/案B
 * blocks show `SyncConflictNotice`, whose 「見比べて選ぶ」 opens
 * `VersionPickerDialog` (#149). 「提案・受信箱」 (#173) opens
 * `ProposalsDialog` from the header; `ProposalsNotice` tells when proposals
 * wait or verdicts arrived.
 *
 * In the desktop workspace (#216) the 受信箱 view is this screen with
 * `panel="inbox"`: the same contents inline, the editor tree kept hidden;
 * `onSongInfo` / `onInboxCount` feed the frame's transport band and badge.
 */

import { isSaveShortcut } from '../lib/saveShortcut';
import { useEffect, useMemo, useRef, useState } from 'react';
import App, { type AppStart } from '../App';
import type { AnalysisClient } from '../analysis/types';
import { Button } from '../components/Button/Button';
import { ConfirmDialog } from '../components/ConfirmDialog/ConfirmDialog';
import { ConflictDialog } from '../components/ConflictDialog/ConflictDialog';
import { OpenDraftDialog } from '../components/OpenDraftDialog/OpenDraftDialog';
import { SaveStatus } from '../components/SaveStatus/SaveStatus';
import { SetlistEditor } from '../components/SetlistEditor/SetlistEditor';
import {
  ProposalsDialog,
  type ProposalsTab,
} from '../components/Proposals/ProposalsDialog';
import { VersionPickerDialog } from '../components/VersionPicker/VersionPickerDialog';
import type { DriveSession, FailReason } from '../hooks/useDriveSession';
import { useDeviceSync } from '../hooks/useDeviceSync';
import { useSongDocument } from '../hooks/useSongDocument';
import { useT } from '../hooks/useT';
import { findEntry, textFields, upsertEntry } from '../hooks/useSongLibrary';
import { isSetId } from '../lib/setlist';
import { transportInfo, type TransportInfo } from '../lib/workspace';
import {
  deviceSyncEnabled,
  loadDraftRecord,
  loadIndex,
  saveDraftRecord,
} from '../lib/storage';
import type { SyncCore } from '../lib/sync/syncTypes';
import type { DesktopCommands } from '../lib/sync/desktopSync';
import styles from './EditorScreen.module.css';
import { StaleNotice } from './StaleNotice';
import { ProposalsNotice } from './ProposalsNotice';
import { SketchNotice } from './SketchNotice';
import { SyncConflictNotice } from './SyncConflictNotice';
import type { VersionPlayer } from '../lib/engine/audition';
import type { EngineCommands } from '../lib/engine/engine';
import type { SongEditor } from '../lib/engine/songText';
import type { ViewerSet } from '../lib/setPlay';

export type EditorScreenProps = {
  session: DriveSession;
  songId: string;
  viewing: boolean;
  /**
   * The viewer comes first (#190): the header's back button is 「‹ 表示に戻る」
   * (`onEnterView`), the viewer's 「‹ 曲の一覧」 leaves (with the unsaved
   * confirm) and its 「✎ 編集」 calls `onExitView`. Not for setlists.
   */
  viewFirst?: boolean;
  /** The song plays as one of a setlist (D8-5): passed on to the viewer. */
  viewerSet?: ViewerSet;
  /** Where a new sketch opens (#205, App `start`). */
  start?: AppStart;
  onEnterView: () => void;
  onExitView: () => void;
  /** Navigate to the list (after the unsaved-changes confirm, if any). */
  onBackToList: () => void;
  /** 'Ctrl+S' or '⌘S'. */
  shortcutLabel: string;
  /** Touch-only device (Root's check): passed on to App. */
  touchOnly?: boolean;
  /** Passed on to App (the humming import's analysis client). */
  analysisClient?: AnalysisClient;
  /** Tests / stories. */
  now?: () => Date;
  newId?: () => string;
  /** Tests: the sync core (default: the Worker, loaded on first use). Stable. */
  loadCore?: () => Promise<SyncCore>;
  /** The desktop app with a sync folder (#156): sync through its commands. Stable. */
  desktop?: DesktopCommands | null;
  /** Running in the desktop app (with or without a sync folder): no Drive words. */
  desktopApp?: boolean;
  /**
   * 「見送る」 on a rough sketch (#175): back to the list, which asks before
   * the song goes to the trash. No button when omitted.
   */
  onDeclineSketch?: () => void;
  /**
   * The desktop workspace's 受信箱 view (#216): proposals instead of the
   * editor; `popout` (D5-3c): the performance panel is in its own window,
   * so nothing shows here (the frame says so) while the sync keeps running;
   * `arrange` (D6-3a): the frame shows the arrange view over the hidden
   * editor, whose text it reads and edits through `onSongText` /
   * `onSongEditor`; `mix` (D7-1): the same with the MIX view.
   */
  panel?: 'inbox' | 'popout' | 'arrange' | 'mix';
  /** The open song's tempo / time / key, whenever they change (#216). */
  onSongInfo?: (info: TransportInfo) => void;
  /**
   * The open song's whole text, on every change (D5-2: the engine plays it).
   * Called on each key: keep it cheap (no React state).
   */
  onSongText?: (text: string) => void;
  /** 「音声で書き出す…」 of a setlist (#328, the desktop's workspace). */
  onExport?: () => void;
  /**
   * Registers how the workspace changes the open song's text (D6-2: a
   * recorded take's lines), applied as one edit; null when it closes.
   */
  onSongEditor?: (editor: SongEditor | null) => void;
  /** Reads a MIDI clip's notes for 「見比べて選ぶ」 (D11). Stable. */
  engine?:
    | (Pick<EngineCommands, 'midiNotes'> &
        Partial<Pick<EngineCommands, 'peaks'>>)
    | null;
  /** Plays a version of a MIDI clip there. Stable. */
  versionPlayer?: VersionPlayer | null;
  /** Proposals waiting for this device to decide (#216: the 受信箱 badge). */
  onInboxCount?: (count: number) => void;
  /** An AI's import that just brought this song a draft (D12). */
  newDraft?: number | null;
  /** My changes not in the mainline (#328); null = the song is not synced. */
  onMineCount?: (count: number | null) => void;
};

const OPEN_ERROR: Record<FailReason, string> = {
  network: '通信できませんでした。もう一度お試しください。',
  auth: 'ログインできませんでした。もう一度お試しください。',
  other: '開けませんでした。もう一度お試しください。',
};

export function EditorScreen({
  session,
  songId,
  viewing,
  viewFirst = false,
  viewerSet,
  start,
  onEnterView,
  onExitView,
  onBackToList,
  shortcutLabel,
  touchOnly,
  analysisClient,
  now,
  newId,
  loadCore,
  desktop,
  desktopApp = false,
  onDeclineSketch,
  panel,
  onSongInfo,
  onSongText,
  onExport,
  onSongEditor,
  engine = null,
  versionPlayer = null,
  onInboxCount,
  newDraft = null,
  onMineCount,
}: EditorScreenProps) {
  const doc = useSongDocument(session, songId, { now, newId });
  const [incoming, setIncoming] = useState<{ text: string }>();
  const sync = useDeviceSync(session, songId, doc.syncOpen, {
    loadCore,
    now,
    desktop,
    onIncoming: (text) => {
      reportInfo(text);
      doc.onTextChange(text);
      setIncoming({ text });
    },
  });
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [picking, setPicking] = useState(false);
  /** The song as it was when the picker opened. */
  const [pickingText, setPickingText] = useState('');
  const [proposalsTab, setProposalsTab] = useState<ProposalsTab | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [promotedHere, setPromotedHere] = useState(false);
  const [promoteError, setPromoteError] = useState<string>();
  const sketchState = promoting
    ? 'promoting'
    : sync.sketch
      ? 'sketch'
      : promotedHere
        ? 'promoted'
        : null;
  // A setlist (#178) is edited by its own screen, without proposals or sketches.
  const isSet = isSetId(songId);
  const t = useT();
  const { storage } = session;
  /** The songs a setlist can take (read when it opens). */
  const songs = useMemo(
    () =>
      isSet
        ? loadIndex(storage).songs.filter(
            (s) => !s.sketch && !isSetId(s.songId),
          )
        : [],
    [isSet, storage],
  );
  const { readNew } = sync;
  useEffect(() => {
    if (newDraft !== null) readNew();
  }, [newDraft, readNew]);
  const proposals = sync.active && !isSet ? sync.proposals : null;
  const waiting = proposals?.isMainline
    ? proposals.inbox.reduce((n, e) => n + e.blocks.length, 0)
    : 0;
  useEffect(() => {
    onInboxCount?.(waiting);
  }, [waiting, onInboxCount]);
  const mineCount = proposals ? proposals.mine.length : null;
  useEffect(() => {
    onMineCount?.(mineCount);
  }, [mineCount, onMineCount]);
  /** My layer's changes not sent yet (#194); a device adopting its own has none to show. */
  const pending =
    proposals && !(proposals.isMainline && sync.autoAdopt)
      ? proposals.mine.filter((p) => p.state !== 'sent').length
      : 0;
  /** Verdicts new when the dialog opened (it marks them seen). */
  const [newResults, setNewResults] = useState(sync.unseenResults);
  const openProposals = (tab: ProposalsTab) => {
    setNewResults(sync.unseenResults);
    // What was typed just now is not imported yet: import it, so it shows.
    sync.catchUp();
    setProposalsTab(tab);
  };
  const otherVersions = sync.active
    ? sync.conflicts.flatMap((c) =>
        c.place === 'chart' && c.label ? [c.label] : [],
      )
    : undefined;
  const syncOn =
    Boolean(desktop) ||
    (deviceSyncEnabled(storage) && session.status === 'signedIn');

  // With device sync a draft is merged as an edit: no B/C question.
  const { ask, opening, answerOpen } = doc;
  useEffect(() => {
    if (syncOn && ask && !opening) void answerOpen('resumeDraft');
  }, [syncOn, ask, opening, answerOpen]);

  const infoKey = useRef<string | null>(null);
  /** The editor's text as last seen (opened, typed or incoming). */
  const latestText = useRef<string | null>(null);
  const reportInfo = (text: string) => {
    latestText.current = text;
    onSongText?.(text);
    if (!onSongInfo) return;
    const info = transportInfo(text);
    const key = JSON.stringify(info);
    if (key === infoKey.current) return;
    infoKey.current = key;
    onSongInfo(info);
  };
  const ready = doc.phase === 'ready';
  const openedText = ready ? doc.initialText : null;
  useEffect(() => {
    if (openedText !== null) reportInfo(openedText);
    // reportInfo only reads refs and the callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedText]);

  const onTextChange = (text: string) => {
    reportInfo(text);
    doc.onTextChange(text);
    sync.noteEdit(text);
    // A new song is listed (as device-only) from its first edit. Write the
    // draft first: a list re-read drops device-only entries without one
    // (the autosave's own write is debounced).
    if (!findEntry(storage, songId)) {
      const at = (now?.() ?? new Date()).toISOString();
      if (!loadDraftRecord(storage, songId)) {
        saveDraftRecord(storage, songId, {
          v: 1,
          text,
          baseVersion: doc.baseVersion,
          savedAt: at,
        });
      }
      upsertEntry(storage, { songId, ...textFields(text), modifiedTime: at });
    }
  };

  // The workspace's edits (a recorded take) go in as one edit: the editor
  // shows them like another device's change and they are saved and synced.
  const applyEdit = useRef<SongEditor>(() => false);
  useEffect(() => {
    applyEdit.current = (change) => {
      const current = latestText.current;
      if (current === null || doc.phase !== 'ready') return false;
      const next = change(current);
      if (next === current) return true;
      onTextChange(next);
      setIncoming({ text: next });
      return true;
    };
  });
  useEffect(() => {
    if (!onSongEditor || isSet) return;
    onSongEditor((change) => applyEdit.current(change));
    return () => onSongEditor(null);
  }, [onSongEditor, isSet]);

  const leave = () => {
    if (sync.active) {
      sync.flush(); // and once more when the editor unmounts
      onBackToList();
      return;
    }
    if (session.configured && doc.phase === 'ready' && doc.dirty) {
      setConfirmLeave(true);
      return;
    }
    onBackToList();
  };

  const saveAndLeave = () => {
    // In the click handler: save() may open the GIS popup.
    const p = doc.save();
    setConfirmLeave(false);
    void p.then((r) => {
      if (r === 'saved' || r === 'skipped') onBackToList();
    });
  };

  // Ctrl+S / ⌘S. Capture phase on window so editors that handle keys
  // themselves can't swallow it; save() runs synchronously in the handler
  // (user gesture for the GIS popup).
  const live = useRef({ doc, sync, viewing, confirmLeave });
  useEffect(() => {
    live.current = { doc, sync, viewing, confirmLeave };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSaveShortcut(e)) return;
      const s = live.current;
      if (s.viewing) return;
      e.preventDefault();
      const dialog =
        s.confirmLeave ||
        s.doc.conflict !== null ||
        s.doc.ask !== null ||
        s.doc.missing;
      if (dialog || s.doc.phase !== 'ready') return;
      if (s.sync.active) s.sync.flush();
      else void s.doc.save();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const back = (
    <Button variant="ghost" onClick={leave}>
      ‹ 曲の一覧
    </Button>
  );

  const backToView = (
    <Button variant="ghost" onClick={onEnterView}>
      ‹ 表示に戻る
    </Button>
  );

  if (doc.phase !== 'ready') {
    return (
      <main className={styles.placeholder} data-testid="editor-placeholder">
        {back}
        {doc.phase === 'loading' && (
          <p role="status" className={styles.message}>
            曲を読み込んでいます…
          </p>
        )}
        {doc.phase === 'unavailable' &&
          (doc.unavailable === 'notFound' ? (
            <p role="alert" className={styles.message}>
              Drive にこの曲のファイルが見つかりません。
              削除されたか、アプリの許可が外れた可能性があります。「‹
              曲の一覧」から戻ってください。
            </p>
          ) : doc.unconfirmed ? (
            <StaleNotice
              nothingCached
              onReconnect={() => void doc.reconnect()}
              busy={doc.reconnecting}
              error={doc.reconnectError}
            />
          ) : (
            <p role="alert" className={styles.message}>
              Drive
              につながらないため開けません。通信を確認して、もう一度開いてください。
            </p>
          ))}
        {doc.phase === 'ask' && doc.openError && (
          <p role="alert" className={styles.error}>
            {OPEN_ERROR[doc.openError]}
          </p>
        )}
        {doc.ask && (
          <OpenDraftDialog
            open
            kind={doc.ask.kind}
            songTitle={doc.ask.songTitle}
            draft={doc.ask.draft}
            drive={doc.ask.drive}
            busy={doc.opening}
            now={now?.()}
            onChoose={(c) => void doc.answerOpen(c)}
            onCancel={onBackToList}
          />
        )}
      </main>
    );
  }

  // The desktop app syncs without Drive (#156): its save state shows too.
  const saveUi =
    sync.active || (session.configured && !desktopApp) ? (
      <SaveStatus
        state={sync.active ? sync.saveState : doc.saveState}
        signedIn={session.connected}
        onSave={() => (sync.active ? sync.flush() : void doc.save())}
        shortcutLabel={shortcutLabel}
        place={desktop ? 'folder' : 'drive'}
      />
    ) : (
      <span className={styles.localOnly} data-testid="save-status-unconfigured">
        {desktopApp
          ? 'このパソコンだけに保存（同期フォルダ未設定）'
          : 'この端末だけに保存（Drive 未設定）'}
      </span>
    );

  const header = proposals ? (
    <>
      <Button
        onClick={() => openProposals(waiting > 0 ? 'inbox' : 'mine')}
        data-testid="open-proposals"
      >
        提案・受信箱{waiting > 0 ? `（${waiting}）` : ''}
      </Button>
      {saveUi}
    </>
  ) : isSet && onExport ? (
    <>
      <Button onClick={onExport} data-testid="set-export">
        {t('export.set.button')}
      </Button>
      {saveUi}
    </>
  ) : (
    saveUi
  );

  const inboxView =
    panel === 'inbox' ? (
      proposals ? (
        <ProposalsDialog
          inline
          state={proposals}
          actions={sync.proposalActions}
          autoAdopt={sync.autoAdopt}
          onAutoAdopt={sync.setAutoAdopt}
          unseen={sync.unseenResults}
          onShowMine={sync.markResultsSeen}
        />
      ) : (
        <section className={styles.inboxEmpty} aria-labelledby="inbox-empty">
          <h2 id="inbox-empty" className={styles.inboxTitle}>
            受信箱
          </h2>
          <p className={styles.message}>
            {isSet
              ? 'セットリストには受信箱がありません。'
              : desktop
                ? '同期を準備しています…'
                : '受信箱は、同期フォルダを選ぶと使えます（設定の「同期・端末」）。'}
          </p>
        </section>
      )
    ) : null;
  const editorHidden = panel !== undefined;

  return (
    <>
      {inboxView}
      <div hidden={editorHidden} className={styles.editorBox}>
        {session.configured && doc.unconfirmed && !viewing && (
          <StaleNotice
            onReconnect={() => void doc.reconnect()}
            busy={doc.reconnecting}
            error={doc.reconnectError}
          />
        )}
        {sync.active && !viewing && (
          <SyncConflictNotice
            conflicts={sync.conflicts}
            onPick={() => {
              setPickingText(latestText.current ?? '');
              setPicking(true);
            }}
          />
        )}
        {sync.active && !viewing && !isSet && sketchState !== null && (
          <SketchNotice
            state={sketchState}
            onPromote={() => {
              setPromoting(true);
              setPromoteError(undefined);
              void sync
                .promoteSketch()
                .then(() => setPromotedHere(true))
                .catch((e) => {
                  console.warn('[band-sheets] promote sketch', e);
                  setPromoteError(
                    '曲にできませんでした。通信を確かめて、もう一度お試しください。',
                  );
                })
                .finally(() => setPromoting(false));
            }}
            onDecline={onDeclineSketch}
            error={promoteError}
            onClose={() => setPromotedHere(false)}
          />
        )}
        {proposals && !viewing && proposalsTab === null && (
          <ProposalsNotice
            waiting={waiting}
            results={sync.unseenResults.length}
            pending={pending}
            mainline={proposals.isMainline}
            onOpen={openProposals}
          />
        )}
        {isSet ? (
          <SetlistEditor
            key={doc.editorKey}
            initialText={doc.initialText}
            incoming={incoming}
            onTextChange={onTextChange}
            songs={songs}
            headerStart={back}
            headerEnd={header}
            now={now?.()}
            storage={storage}
            songId={songId}
            baseVersion={doc.baseVersion}
          />
        ) : (
          <App
            key={doc.editorKey}
            storage={storage}
            songId={songId}
            initialText={doc.initialText}
            baseVersion={doc.baseVersion}
            onTextChange={onTextChange}
            incoming={incoming}
            otherVersions={otherVersions}
            viewing={viewing}
            touchOnly={touchOnly}
            analysisClient={analysisClient}
            onEnterView={onEnterView}
            onExitView={onExitView}
            headerStart={viewFirst ? backToView : back}
            headerEnd={header}
            viewFirst={viewFirst}
            onViewerBack={leave}
            viewerSet={viewerSet}
            start={start}
          />
        )}
      </div>
      {picking && sync.active && !viewing && (
        <VersionPickerDialog
          conflicts={sync.conflicts}
          onChoose={sync.choose}
          songText={pickingText}
          engine={engine}
          player={versionPlayer}
          onClose={() => setPicking(false)}
        />
      )}
      {proposals && proposalsTab !== null && !viewing && (
        <ProposalsDialog
          state={proposals}
          actions={sync.proposalActions}
          autoAdopt={sync.autoAdopt}
          onAutoAdopt={sync.setAutoAdopt}
          unseen={newResults}
          initialTab={proposalsTab}
          onShowMine={sync.markResultsSeen}
          onClose={() => setProposalsTab(null)}
        />
      )}
      {doc.conflict && (
        <ConflictDialog
          open
          songTitle={doc.conflict.songTitle}
          drive={doc.conflict.drive}
          local={doc.conflict.local}
          changedLines={doc.conflict.changedLines}
          busy={doc.resolving}
          now={now?.()}
          onChoose={(c) => void doc.resolveConflict(c)}
          onCancel={doc.cancelConflict}
        />
      )}
      <ConfirmDialog
        open={doc.missing}
        title="Drive にこの曲のファイルが見つかりません"
        message="削除されたか、アプリの許可が外れた可能性があります。新しく保存しますか？（下書きはこの端末に残ります）"
        confirmLabel="新しく保存する"
        onConfirm={() => void doc.recreate()}
        onCancel={doc.cancelMissing}
      />
      <ConfirmDialog
        open={confirmLeave}
        title="保存せずに一覧に戻りますか？"
        message="下書きはこの端末に残ります。"
        confirmLabel="保存して戻る"
        onConfirm={saveAndLeave}
        secondaryLabel="保存せずに戻る"
        onSecondary={() => {
          setConfirmLeave(false);
          onBackToList();
        }}
        onCancel={() => setConfirmLeave(false)}
      />
    </>
  );
}
