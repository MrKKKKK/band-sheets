import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { directCore } from './core/testing/directCore';
import { fakeCode, fakeDesktop, fakeFolder } from './core/testing/fakeDesktop';
import type { DesktopCommands } from './lib/sync/desktopSync';
import { DesktopSync } from './lib/sync/desktopSync';
import { DeviceSync, ensureSyncFolder } from './lib/sync/deviceSync';
import type { SyncCore } from './lib/sync/syncTypes';
import { Root, type RootProps } from './Root';
import { saintsSampleText } from './lib/saintsSample';
import type { AuthStatus } from './lib/auth/gis';
import { createFakeAuth } from './lib/auth/fakeAuth';
import { createFakeMidi } from './lib/midi/fakeMidi';
import type { MidiCommands } from './lib/midi/midi';
import { createFakeMcp } from './lib/mcp/fakeMcp';
import type { McpCommands } from './lib/mcp/mcp';
import { createFakePlugins, SAMPLE_FILES } from './lib/plugins/fakePlugins';
import type { PluginCommands } from './lib/plugins/plugins';
import type { AiImportCommands } from './lib/mcp/aiImport';
import { createFakeAiImport } from './lib/mcp/fakeAiImport';
import { createFakeAudioEngine } from './lib/engine/fakeAudioEngine';
import { createFakeExports } from './lib/songExport/fakeExports';
import type { ExportCommands } from './lib/songExport/songExport';
import type { EngineCommands } from './lib/engine/engine';
import {
  createFakeDriveClient,
  type FakeSeedFile,
} from './lib/drive/fakeDriveClient';
import {
  baseKey,
  createMemoryStorage,
  AUTO_ADOPT_KEY,
  DEVICE_SETTINGS_KEY,
  DEVICE_SYNC_KEY,
  draftKey,
  HW_KEYBOARD_KEY,
  INDEX_KEY,
  FIRST_RUN_KEY,
  LAST_SONG_KEY,
  loadDeviceSettings,
  loadDraftRecord,
  loadIndex,
  loadListTab,
  loadTabletMode,
  pendingSketches,
  EDITOR_MODE_KEY,
  SYNC_DEVICE_KEY,
} from './lib/storage';
import { createFakeAnalysisClient } from './analysis/fakeAnalysisClient';
import { createFakeMicSession } from './audio/fakeMicSession';
import { humSampleResult } from './lib/import/fixtures/humResults';
import { findEntry } from './hooks/useSongLibrary';

const FOLDER: FakeSeedFile = {
  meta: {
    id: 'folder',
    name: 'band-sheets',
    modifiedTime: '2026-10-01T00:00:00.000Z',
  },
  text: '',
  folder: true,
};

const SONG_TEXT = '{title: きらきら星}\n{key: C}\n';

const SONG: FakeSeedFile = {
  meta: {
    id: 'f1',
    name: 'きらきら星.bandsheet',
    version: '5',
    modifiedTime: '2026-10-05T10:00:00.000Z',
    appProperties: {
      app: 'band-sheets',
      songId: 's1',
      device: 'iPad',
      format: '1',
    },
  },
  text: SONG_TEXT,
  parents: ['folder'],
};

function setHash(hash: string) {
  window.history.replaceState(null, '', `/${hash}`);
}

function setup(
  o: {
    hash?: string;
    status?: AuthStatus;
    files?: FakeSeedFile[];
    init?: Record<string, string>;
    tablet?: boolean;
    before?: (drive: ReturnType<typeof createFakeDriveClient>) => void;
    /** Device sync on (issue #144); off by default: these tests are M7's flow. */
    sync?: boolean;
    /** The desktop app's commands (#156). */
    desktop?: DesktopCommands;
    /** 「鼻歌で残す」 (#205): analysis, length check and mic. */
    hum?: Pick<RootProps, 'analysisClient' | 'humProbe' | 'micSession'>;
    /** The desktop's MIDI commands (#217). */
    midi?: MidiCommands;
    mcp?: McpCommands;
    aiImport?: AiImportCommands;
    plugins?: PluginCommands;
    engine?: EngineCommands;
    /** Writing to files (#328). */
    exports?: ExportCommands;
    /** Show the desktop's first-run setup (D1-3); done by default. */
    firstRun?: boolean;
  } = {},
) {
  setHash(o.hash ?? '#/');
  const auth = createFakeAuth(o.status ?? 'signedIn');
  const drive = createFakeDriveClient({ files: [FOLDER, ...(o.files ?? [])] });
  o.before?.(drive);
  const storage = createMemoryStorage({
    ...(o.sync ? {} : { [DEVICE_SYNC_KEY]: '0' }),
    ...(o.firstRun ? {} : { [FIRST_RUN_KEY]: '1' }),
    ...o.init,
  });
  let n = 0;
  const user = userEvent.setup();
  render(
    <Root
      auth={auth}
      storage={storage}
      client={drive}
      tablet={o.tablet ?? false}
      mac={false}
      detectDevice={() => 'Windows PC'}
      newId={() => `new-${++n}`}
      now={() => new Date('2026-10-06T12:00:00.000Z')}
      loadCore={loadCore}
      desktop={o.desktop ?? null}
      midi={o.midi ?? null}
      mcp={o.mcp ?? null}
      aiImport={o.aiImport ?? null}
      plugins={o.plugins ?? null}
      engine={o.engine ?? null}
      exports={o.exports ?? null}
      {...o.hum}
    />,
  );
  return { auth, drive, storage, user };
}

const textarea = () => screen.getByLabelText('ChordPro テキスト');

async function openTextEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'テキスト入力' }));
}

/** #190: the editor goes back to the viewer, whose 「‹ 曲の一覧」 leaves. */
async function leaveEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '‹ 表示に戻る' }));
  await user.click(await screen.findByRole('button', { name: '‹ 曲の一覧' }));
}

const ctrlS = (target: Element | Document = document, extra = {}) =>
  fireEvent.keyDown(target, {
    key: 's',
    code: 'KeyS',
    ctrlKey: true,
    ...extra,
  });

afterEach(() => setHash(''));

let core: SyncCore;
const loadCore = () => Promise.resolve(core);
beforeAll(async () => {
  core = await directCore();
});

describe('Root routing', () => {
  it('replaces the M6 #view bookmark with the list', async () => {
    setup({ hash: '#view', files: [SONG] });
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe('#/');
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
  });

  it('#/new opens a new song and replaces the hash with its id', async () => {
    setup({ hash: '#/new' });
    expect(
      await screen.findByRole('heading', { level: 1, name: '無題の曲' }),
    ).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/edit/new-1'));
  });

  it('shows the sign-in screen first when signed out with no songs', async () => {
    const { user } = setup({ status: 'signedOut' });
    expect(
      screen.getByRole('button', { name: 'Google でログイン' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '新しい曲を作る →' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: '無題の曲' }),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe('#/edit/new-1');
  });

  it('「すぐ曲一覧」 starts on the list even signed out with no songs (#102)', async () => {
    setup({
      status: 'signedOut',
      init: { [DEVICE_SETTINGS_KEY]: JSON.stringify({ startScreen: 'list' }) },
    });
    expect(
      await screen.findByRole('button', { name: '設定' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Google でログイン' }),
    ).toBeNull();
  });

  it("the list's 「設定」 opens the settings, saved on this device (#102)", async () => {
    const { user, storage } = setup({ files: [SONG] });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = await screen.findByRole('dialog', { name: '設定' });
    await user.click(within(dialog).getByRole('button', { name: '大' }));
    expect(loadDeviceSettings(storage).fontSize).toBe('large');
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the tablet list has 「設定」 too (#102)', async () => {
    const { user } = setup({ files: [SONG], tablet: true });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = await screen.findByRole('dialog', { name: '設定' });
    expect(
      within(dialog).queryByRole('button', { name: 'デスクトップ版とつなぐ' }),
    ).toBeNull();
  });

  it('signing in from the sign-in screen shows the list', async () => {
    const { user } = setup({ status: 'signedOut', files: [SONG] });
    await user.click(screen.getByRole('button', { name: 'Google でログイン' }));
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
  });

  it('migrates the M3–M6 local draft at startup', async () => {
    const { storage } = setup({
      status: 'signedOut',
      init: { [draftKey('local')]: '{title: 古い曲}\n' },
    });
    expect(await screen.findByText('古い曲')).toBeInTheDocument();
    expect(storage.getItem(draftKey('local'))).toBeNull();
    expect(loadDraftRecord(storage, 'new-1')?.text).toBe('{title: 古い曲}\n');
  });

  it('lists a new song after its first edit (device only)', async () => {
    const { user, storage } = setup({ hash: '#/new', status: 'signedOut' });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    expect(loadIndex(storage).songs.map((s) => s.songId)).toEqual(['new-1']);
    await leaveEditor(user);
    await user.click(
      await screen.findByRole('button', { name: '保存せずに戻る' }),
    );
    const row = await screen.findByTestId('song-row-new-1');
    expect(row).toHaveAttribute('data-status', 'localOnly');
  });
});

describe('Root sample song', () => {
  it('sign-in screen 「サンプル曲を追加」 opens a new song with the sample (device only)', async () => {
    const { user, storage } = setup({ status: 'signedOut' });
    await user.click(
      screen.getByRole('button', { name: 'サンプル曲で試す（聖者の行進）' }),
    );
    // #190: it opens in the viewer; 「編集」 opens the editor.
    expect(
      await screen.findByRole('heading', { level: 1, name: '聖者の行進' }),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe('#/view/new-1');
    await user.click(screen.getByRole('button', { name: '編集' }));
    expect(window.location.hash).toBe('#/edit/new-1');
    await openTextEditor(user);
    expect(textarea()).toHaveValue(saintsSampleText);
    expect(loadDraftRecord(storage, 'new-1')).toMatchObject({
      text: saintsSampleText,
      baseVersion: null,
    });
    // Back on the list it is an ordinary device-only song (not on Drive
    // yet, so leaving asks like any unsaved new song).
    await leaveEditor(user);
    await user.click(
      await screen.findByRole('button', { name: '保存せずに戻る' }),
    );
    const row = await screen.findByTestId('song-row-new-1');
    expect(row).toHaveAttribute('data-status', 'localOnly');
    expect(within(row).getByText('聖者の行進')).toBeInTheDocument();
  });

  it('list 「サンプル曲を追加」 makes a new copy each time; Ctrl+S saves it to Drive', async () => {
    const { user, drive } = setup({ files: [SONG] });
    await user.click(
      await screen.findByRole('button', { name: 'サンプル曲を追加' }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: '聖者の行進' }),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe('#/view/new-1');
    await user.click(screen.getByRole('button', { name: '編集' }));
    await screen.findByTestId('save-status');
    act(() => {
      ctrlS();
    });
    await waitFor(() =>
      expect(screen.getByTestId('save-status')).toHaveAttribute(
        'data-state',
        'saved',
      ),
    );
    const saved = drive.files().filter((f) => f.text === saintsSampleText);
    expect(saved).toHaveLength(1);
    expect(saved[0].meta.appProperties?.songId).toBe('new-1');

    // A second press makes a second, separate song.
    await leaveEditor(user);
    await user.click(
      await screen.findByRole('button', { name: 'サンプル曲を追加' }),
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: '聖者の行進' }),
    ).toBeInTheDocument();
    expect(window.location.hash).toBe('#/view/new-2');
  });
});

describe('Root viewer', () => {
  it('opening the viewer from the list never writes a draft', async () => {
    const { user, storage } = setup({ files: [SONG] });
    await user.click(
      await screen.findByRole('button', { name: 'きらきら星を開く' }),
    );
    expect(window.location.hash).toBe('#/view/s1');
    expect(
      await screen.findByRole('button', { name: '‹ 曲の一覧' }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('ChordPro テキスト')).toBeNull();
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
    expect(storage.getItem(draftKey('s1'))).toBeNull();
  });

  it('「編集」 in the viewer pushes #/edit; 「表示に戻る」 goes back with the editor mounted (#190)', async () => {
    const { user } = setup({ files: [SONG] });
    await user.click(
      await screen.findByRole('button', { name: 'きらきら星を開く' }),
    );
    expect(window.location.hash).toBe('#/view/s1');
    await user.click(await screen.findByRole('button', { name: '編集' }));
    expect(window.location.hash).toBe('#/edit/s1');
    expect(screen.queryByRole('button', { name: '閲覧モード' })).toBeNull();
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    await user.click(screen.getByRole('button', { name: '‹ 表示に戻る' }));
    // Back to the entry the viewer had (history.back, not a new entry).
    await waitFor(() => expect(window.location.hash).toBe('#/view/s1'));
    // Ctrl+S is ignored while viewing.
    expect(ctrlS()).toBe(true);
    await user.click(await screen.findByRole('button', { name: '編集' }));
    await waitFor(() => expect(window.location.hash).toBe('#/edit/s1'));
    await waitFor(() => expect(textarea()).toHaveValue(SONG_TEXT + 'X'));
  });

  it('a song opened by URL in the editor goes back to its viewer (replace)', async () => {
    const { user } = setup({ hash: '#/edit/s1', files: [SONG] });
    await user.click(
      await screen.findByRole('button', { name: '‹ 表示に戻る' }),
    );
    expect(window.location.hash).toBe('#/view/s1');
    expect(
      await screen.findByRole('button', { name: '編集' }),
    ).toBeInTheDocument();
  });

  it('the tablet viewer has 「編集」 too; its editor has the chord chart only (#192)', async () => {
    const { user, storage } = setup({
      hash: '#/view/s1',
      files: [SONG],
      tablet: true,
    });
    await user.click(await screen.findByRole('button', { name: '編集' }));
    expect(window.location.hash).toBe('#/edit/s1');
    expect(
      await screen.findByRole('tab', { name: 'コード譜' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'メロディ' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'ドラム' })).toBeNull();
    expect(screen.getByTestId('keyboard-note')).toHaveTextContent(
      'キーボードが要ります',
    );
    // A space (a foot pedal sends it) does not count; a character key does.
    fireEvent.keyDown(document.body, { key: ' ' });
    expect(screen.queryByRole('tab', { name: 'メロディ' })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(
      await screen.findByRole('tab', { name: 'メロディ' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'ドラム' })).toBeInTheDocument();
    expect(screen.queryByTestId('keyboard-note')).toBeNull();
    expect(storage.getItem(HW_KEYBOARD_KEY)).toBe('1');
    // 「‹ 表示に戻る」 goes back to the viewer, as on the PC.
    await user.click(screen.getByRole('button', { name: '‹ 表示に戻る' }));
    await waitFor(() => expect(window.location.hash).toBe('#/view/s1'));
  });

  it("typing in the tablet editor's text field does not count as a keyboard", async () => {
    const { user } = setup({ hash: '#/edit/s1', files: [SONG], tablet: true });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    expect(screen.queryByRole('tab', { name: 'メロディ' })).toBeNull();
  });
});

describe('Root editor', () => {
  it.each([
    [false, true],
    [true, false],
  ])(
    'tablet=%s: the humming entry is shown=%s (Root checks touch once and passes it down)',
    async (tablet, shown) => {
      // A tablet with a keyboard seen before (#192) has the melody tab.
      const { user } = setup({
        hash: '#/edit/s1',
        files: [SONG],
        tablet,
        init: { [HW_KEYBOARD_KEY]: '1' },
      });
      await user.click(await screen.findByRole('tab', { name: 'メロディ' }));
      expect(
        screen.queryByRole('button', { name: '鼻歌から下書き' }) !== null,
      ).toBe(shown);
    },
  );

  it('Ctrl+S saves to Drive (and stops the browser save dialog)', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    let notPrevented = true;
    act(() => {
      notPrevented = ctrlS(textarea());
    });
    expect(notPrevented).toBe(false);
    await waitFor(() =>
      expect(screen.getByTestId('save-status')).toHaveAttribute(
        'data-state',
        'saved',
      ),
    );
    expect(drive.files()[0].text).toBe(SONG_TEXT + 'X');
  });

  it('Ctrl+S right after typing (same tick) saves the latest text', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    act(() => {
      fireEvent.change(textarea(), { target: { value: SONG_TEXT + 'XY' } });
      ctrlS(textarea());
    });
    await waitFor(() => expect(drive.files()[0].text).toBe(SONG_TEXT + 'XY'));
  });

  it('ignores Ctrl+S during an IME composition', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    const before = drive.calls.length;
    expect(ctrlS(textarea(), { isComposing: true })).toBe(true);
    expect(drive.calls.length).toBe(before);
    expect(screen.getByTestId('save-status')).toHaveAttribute(
      'data-state',
      'dirty',
    );
  });

  it('saves the text edited back to the opened text (not the stale one)', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    act(() => {
      ctrlS();
    });
    await waitFor(() => expect(drive.files()[0].text).toBe(SONG_TEXT + 'X'));
    await user.type(textarea(), '{Backspace}');
    act(() => {
      ctrlS();
    });
    await waitFor(() => expect(drive.files()[0].text).toBe(SONG_TEXT));
  });

  it('asks before leaving with unsaved changes; the draft stays', async () => {
    const { user, storage } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    await leaveEditor(user);
    expect(
      await screen.findByText('保存せずに一覧に戻りますか？'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'キャンセル' }));
    // Still in the viewer, the editor kept.
    expect(window.location.hash).toBe('#/view/s1');
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    await user.click(
      await screen.findByRole('button', { name: '保存せずに戻る' }),
    );
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
    expect(loadDraftRecord(storage, 's1')?.text).toBe(SONG_TEXT + 'X');
    expect(await screen.findByTestId('song-row-s1')).toHaveAttribute(
      'data-status',
      'dirty',
    );
  });

  it('「保存して戻る」 saves, then shows the list', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    await leaveEditor(user);
    await user.click(
      await screen.findByRole('button', { name: '保存して戻る' }),
    );
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
    expect(drive.files()[0].text).toBe(SONG_TEXT + 'X');
  });

  it('leaves without asking when nothing changed', async () => {
    const { user } = setup({ hash: '#/edit/s1', files: [SONG] });
    await screen.findByRole('heading', { level: 1, name: 'きらきら星' });
    await leaveEditor(user);
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
  });

  it('shows the conflict dialog when Drive changed elsewhere', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    drive.externalUpdate('f1', SONG_TEXT + 'Y', 'iPad');
    act(() => {
      ctrlS();
    });
    expect(
      await screen.findByRole('button', { name: 'キャンセル' }),
    ).toBeInTheDocument();
    // While the dialog is open Ctrl+S does nothing.
    const before = drive.calls.length;
    act(() => {
      ctrlS();
    });
    expect(drive.calls.length).toBe(before);
    await user.click(screen.getByRole('radio', { name: /上書きする/ }));
    await user.click(screen.getByRole('button', { name: '上書きして保存' }));
    await waitFor(() => expect(drive.files()[0].text).toBe(SONG_TEXT + 'X'));
  });
});

/** s1 known to this device (listed, text cached at version 5). */
const CACHED = {
  [INDEX_KEY]: JSON.stringify({
    v: 1,
    folderId: 'folder',
    listedAt: '2026-10-06T10:00:00.000Z',
    songs: [
      {
        songId: 's1',
        fileId: 'f1',
        title: 'きらきら星',
        summary: '',
        parts: '',
        version: '5',
      },
    ],
  }),
  [baseKey('s1')]: JSON.stringify({
    fileId: 'f1',
    version: '5',
    modifiedTime: '2026-10-05T10:00:00.000Z',
    device: 'iPad',
    text: SONG_TEXT,
  }),
};

describe('Root review fixes (m7-review.md)', () => {
  it('R6: an unknown song id signed in → looks on Drive, then explains (no new song)', async () => {
    const { drive, storage, user } = setup({
      hash: '#/edit/nope',
      files: [SONG],
      init: CACHED,
    });
    expect(await screen.findByTestId('unknown-song')).toBeInTheDocument();
    expect(drive.calls.some((c) => c.startsWith('listFiles'))).toBe(true);
    expect(screen.queryByLabelText('ChordPro テキスト')).toBeNull();
    expect(loadDraftRecord(storage, 'nope')).toBeNull();
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
  });

  it('R6: a song made elsewhere since the cached list → found by listing, opens', async () => {
    const other: FakeSeedFile = {
      ...SONG,
      meta: {
        ...SONG.meta,
        id: 'f2',
        name: '新曲.bandsheet',
        appProperties: { ...SONG.meta.appProperties!, songId: 's2' },
      },
      text: '{title: 新曲}\n',
    };
    const { user } = setup({
      hash: '#/edit/s2',
      files: [SONG, other],
      init: CACHED,
    });
    await openTextEditor(user);
    expect(textarea()).toHaveValue('{title: 新曲}\n');
  });

  it('R6: signed out with an unknown id → explanation with sign-in', async () => {
    setup({ hash: '#/view/nope', status: 'signedOut' });
    expect(await screen.findByTestId('unknown-song')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'ログイン' }),
    ).toBeInTheDocument();
  });

  it('R2: expired → 「前回読み込んだバージョンです」, 未確認; reconnect checks Drive', async () => {
    const { user, auth, drive } = setup({
      hash: '#/edit/s1',
      status: 'expired',
      files: [SONG],
      init: CACHED,
    });
    expect(await screen.findByTestId('stale-notice')).toHaveTextContent(
      '前回読み込んだバージョンです',
    );
    expect(screen.getByTestId('save-status')).toHaveAttribute(
      'data-state',
      'unconfirmed',
    );
    drive.externalUpdate('f1', SONG_TEXT + 'Y\n', 'iPad');
    auth.calls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Drive に再接続' }));
    expect(auth.calls[0]).toBe('ensureToken');
    await waitFor(() =>
      expect(screen.queryByTestId('stale-notice')).toBeNull(),
    );
    await openTextEditor(user);
    expect(textarea()).toHaveValue(SONG_TEXT + 'Y\n');
    expect(screen.getByTestId('save-status')).toHaveAttribute(
      'data-state',
      'saved',
    );
  });

  it('R18: expired + body never downloaded → editor offers reconnect and opens', async () => {
    const { user, auth, drive } = setup({
      hash: '#/edit/s1',
      status: 'expired',
      files: [SONG],
      init: { [INDEX_KEY]: CACHED[INDEX_KEY] },
    });
    expect(await screen.findByTestId('stale-notice')).toHaveTextContent(
      'Drive に再接続すると開けます',
    );
    expect(drive.calls).toEqual([]);
    auth.calls.length = 0;
    await user.click(screen.getByRole('button', { name: 'Drive に再接続' }));
    expect(auth.calls[0]).toBe('ensureToken');
    await openTextEditor(user);
    expect(textarea()).toHaveValue(SONG_TEXT);
  });

  it('R18: signing in elsewhere reopens the editor', async () => {
    const { user, auth } = setup({
      hash: '#/edit/s1',
      status: 'expired',
      files: [SONG],
      init: { [INDEX_KEY]: CACHED[INDEX_KEY] },
    });
    expect(await screen.findByTestId('stale-notice')).toBeInTheDocument();
    act(() => auth.setStatus('signedIn'));
    await openTextEditor(user);
    expect(textarea()).toHaveValue(SONG_TEXT);
  });

  it('R19: the Drive file is gone and no draft → explains, back to the list', async () => {
    // The list still has the song, but opening finds the file gone.
    const { user } = setup({
      hash: '#/edit/s1',
      files: [SONG],
      init: CACHED,
      before: (d) => d.failNext('notFound'),
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '削除されたか、アプリの許可が外れた可能性',
    );
    expect(screen.queryByText(/通信を確認/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    expect(
      await screen.findByRole('heading', { name: '曲の一覧' }),
    ).toBeInTheDocument();
  });

  it('R2: the viewer shows the notice too', async () => {
    setup({
      hash: '#/view/s1',
      status: 'expired',
      files: [SONG],
      init: CACHED,
    });
    expect(await screen.findByTestId('stale-notice')).toBeInTheDocument();
  });

  it('R14: the Drive file is gone → asks before creating a new one', async () => {
    const { user, drive } = setup({ hash: '#/edit/s1', files: [SONG] });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    await drive.trash('f1');
    act(() => {
      ctrlS();
    });
    const dialog = await screen.findByRole('dialog', {
      name: 'Drive にこの曲のファイルが見つかりません',
    });
    expect(dialog).toHaveTextContent('アプリの許可が外れた可能性');
    expect(drive.files().filter((f) => !f.trashed)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '新しく保存する' }));
    await waitFor(() =>
      expect(drive.files().filter((f) => !f.trashed)).toHaveLength(1),
    );
    expect(drive.files().find((f) => !f.trashed)?.text).toBe(SONG_TEXT + 'X');
  });

  it('R8: tablet refresh failure is shown, and cleared by a successful refresh', async () => {
    const { user, drive } = setup({
      tablet: true,
      files: [SONG],
      init: CACHED,
    });
    const refresh = await screen.findByRole('button', { name: '更新' });
    drive.failNext('network', 5);
    await user.click(refresh);
    expect(await screen.findByTestId('refresh-failed')).toBeInTheDocument();
    drive.failNext('network', 0); // back online
    await user.click(await screen.findByRole('button', { name: '更新' }));
    await waitFor(() =>
      expect(screen.queryByTestId('refresh-failed')).toBeNull(),
    );
  });
});

describe('Root editor with device sync (issue #144)', () => {
  const songFile = (drive: ReturnType<typeof createFakeDriveClient>) =>
    drive.files().find((f) => f.meta.id === 'f1')!;
  const deviceFiles = (drive: ReturnType<typeof createFakeDriveClient>) =>
    drive.files().filter((f) => f.meta.appProperties?.kind === 'device');

  it('Ctrl+S saves into the device file and exports the .bandsheet, without the conflict check', async () => {
    const { user, drive } = setup({
      hash: '#/edit/s1',
      files: [SONG],
      sync: true,
      // The owner's edits go into the mainline (the export) at once.
      init: { [AUTO_ADOPT_KEY]: '1' },
    });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    // Changed elsewhere: with sync the .bandsheet is only an export.
    drive.externalUpdate('f1', SONG_TEXT + 'elsewhere');
    act(() => {
      ctrlS(textarea());
    });
    await waitFor(() => expect(songFile(drive).text).toBe(SONG_TEXT + 'X'), {
      timeout: 3000,
    });
    expect(deviceFiles(drive)).toHaveLength(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('save-status')).toHaveAttribute(
        'data-state',
        'saved',
      ),
    );
  });

  it('keeps the edit in my layer by default and puts it in from the band (#194)', async () => {
    const { user, drive } = setup({
      hash: '#/edit/s1',
      files: [SONG],
      sync: true,
    });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    act(() => {
      ctrlS(textarea());
    });
    const band = await screen.findByText(
      '本線にまだ入れていない変更があります（1 か所）。',
      {},
      { timeout: 3000 },
    );
    expect(band).toBeInTheDocument();
    expect(deviceFiles(drive)).toHaveLength(1);
    expect(songFile(drive).text).toBe(SONG_TEXT); // the export is the mainline
    await user.click(
      screen.getByRole('button', { name: '確かめて本線に入れる' }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      await within(dialog).findByRole('button', {
        name: '選んだ 1 か所を本線に入れる',
      }),
    );
    await waitFor(() => expect(songFile(drive).text).toBe(SONG_TEXT + 'X'), {
      timeout: 3000,
    });
  });

  it("shows another device's change in the open editor without reopening it", async () => {
    const { user, drive } = setup({
      hash: '#/edit/s1',
      files: [SONG],
      sync: true,
      // The owner's edits go into the mainline (the export) at once.
      init: { [AUTO_ADOPT_KEY]: '1' },
    });
    await openTextEditor(user);
    await user.type(textarea(), 'X');
    act(() => {
      ctrlS(textarea());
    });
    await waitFor(() => expect(deviceFiles(drive)).toHaveLength(1), {
      timeout: 3000,
    });
    const syncFolder = drive.folders().find((f) => f.meta.name === 'sync')!;
    const other = new DeviceSync({
      client: drive,
      core,
      folderId: syncFolder.meta.id,
      songId: 's1',
      device: 'wother',
    });
    await other.start({ text: SONG_TEXT, draft: false, base: null });
    await other.save();
    // The editor's device reads it and registers it (same account).
    await waitFor(
      async () => {
        act(() => {
          window.dispatchEvent(new Event('focus'));
          ctrlS(textarea());
        });
        await other.pull();
        expect((await other.status()).isMainline).toBe(true);
      },
      { timeout: 3000, interval: 200 },
    );
    const changed = SONG_TEXT + 'X\n{artist: other}\n';
    await other.edit(changed);
    await other.save();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(textarea()).toHaveValue(changed), {
      timeout: 4000,
    });
    // Still the same editor (the text tab stays open).
    expect(
      screen.getByRole('button', { name: 'テキスト入力' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await other.dispose();
  });
});

describe('Root linking a desktop (#162)', () => {
  it('links a desktop by its code and receives the song it made', async () => {
    const { user, drive } = setup({ files: [SONG], sync: true });
    const menu = async () => {
      await user.click(
        await screen.findByRole('button', { name: /ログイン中/ }),
      );
      return within(await screen.findByRole('dialog', { name: 'アカウント' }));
    };
    // #102: linking is in the settings; the account menu tells the state.
    const linkButton = async (name: string) => {
      await user.keyboard('{Escape}');
      await user.click(screen.getByRole('button', { name: '設定' }));
      const settings = within(
        await screen.findByRole('dialog', { name: '設定' }),
      );
      await user.click(
        settings.getByRole('button', { name: 'デスクトップ版とつなぐ' }),
      );
      await user.click(settings.getByRole('button', { name }));
    };
    let m = await menu();
    expect(m.getByTestId('desktop-link-summary')).toHaveTextContent(
      'つないでいるデスクトップはありません。',
    );
    await linkButton('デスクトップ版とつなぐ…');
    await user.type(
      await screen.findByLabelText('デスクトップのコード'),
      '7k3mq2',
    );
    await user.click(screen.getByRole('button', { name: 'つなぐ' }));
    expect(
      await screen.findByRole('heading', {
        name: 'デスクトップ版の返事を待っています',
      }),
    ).toBeVisible();
    const link = drive
      .files()
      .find((f) => f.meta.name === 'link-D-7K3M-Q2.json')!;
    expect(link.meta.appProperties).toMatchObject({
      kind: 'link',
      code: 'D-7K3M-Q2',
    });
    await user.click(screen.getByRole('button', { name: '閉じる' }));

    // The desktop answers through Drive for desktop: it made song s2.
    const desk = await core.createProject('d1234abcd5678', 'perm', 's2');
    const project = new TextDecoder().decode(await desk.takeCreatedProject());
    const deskText = '{title: 家で作った曲}\n';
    await desk.importText(deskText);
    await desk.adoptOwn();
    const deskFile = (await desk.save())!;
    await desk.dispose();
    drive.externalUpdateBytes(
      link.meta.id,
      new TextEncoder().encode(
        JSON.stringify({
          format: 'band-sheets-link-1',
          code: 'D-7K3M-Q2',
          device: 'd1234abcd5678',
          name: '自宅のデスクトップ',
          owner: 'けい',
          songs: [{ song: 's1' }, { song: 's2', project }],
        }),
      ),
    );
    await waitFor(async () => {
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      m = await menu();
      expect(m.getByTestId('desktop-link-summary')).toHaveTextContent(
        'デスクトップから返事が届いています',
      );
    });
    await linkButton('つないだデスクトップ…');
    await user.click(
      await screen.findByRole('button', { name: '確かめてつなぐ' }),
    );
    expect(screen.getByText('デスクトップで作った 1 曲')).toBeVisible();
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'つなぐ' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('heading', {
          name: 'このデスクトップとつなぎますか？',
        }),
      ).toBeNull(),
    );
    // Places for both songs; s2's project from the answer.
    await waitFor(() =>
      expect(
        drive
          .files()
          .filter(
            (f) =>
              f.meta.appProperties?.device === 'd1234abcd5678' &&
              f.meta.appProperties?.kind === 'device',
          )
          .map((f) => f.meta.name)
          .sort(),
      ).toEqual(['s1.d1234abcd5678.bin', 's2.d1234abcd5678.bin']),
    );

    // The desktop writes into its place; the list receives the song.
    const place = drive
      .files()
      .find((f) => f.meta.name === 's2.d1234abcd5678.bin')!;
    drive.externalUpdateBytes(place.meta.id, deskFile);
    await waitFor(
      () => {
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        expect(screen.getByTestId('device-band-received')).toHaveTextContent(
          '「自宅のデスクトップ」から 1 曲を受け取りました。',
        );
      },
      { timeout: 4000, interval: 200 },
    );
    const row = (await screen.findByText('家で作った曲')).closest('tr')!;
    expect(within(row).getByText('デスクトップから')).toBeVisible();
  });
});

describe('Root in the desktop app (#156)', () => {
  it('lists the folder, chooses one and leaves it', async () => {
    const folder = fakeFolder();
    const other = fakeDesktop(core, folder, 'dother', 'p-other');
    await other.open('s-folder');
    await other.importText('s-folder', '{title: フォルダの曲}\n');
    await other.adoptOwn('s-folder');
    await other.save('s-folder');
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.setRoot(null);
    const { user } = setup({ status: 'unconfigured', desktop });

    // No folder yet: the list (not the sign-in screen) says so.
    const note = await screen.findByTestId('no-folder-note');
    expect(note).toHaveTextContent('同期フォルダが選ばれていません');
    expect(screen.queryByRole('button', { name: 'ログイン' })).toBeNull();

    desktop.nextPick = 'D:\\Dropbox\\ICE';
    await user.click(
      within(note).getByRole('button', { name: '同期フォルダを選ぶ' }),
    );
    // The settings open on 同期・端末.
    const dialog = screen.getByRole('dialog', { name: '設定' });
    expect(within(dialog).getByTestId('settings-sync')).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('button', { name: 'フォルダを選ぶ…' }),
    );
    // The folder's song joins the list, saved there.
    const row = await screen.findByTestId('song-row-s-folder');
    expect(row).toHaveTextContent('フォルダの曲');
    expect(row).toHaveTextContent('保存済み');
    // Founded on the other desktop: this one only sends proposals, and the
    // settings tell how to get registered.
    expect(row).toHaveTextContent('提案だけ送れる');
    expect(row).toHaveTextContent('ほかの人（1台）');
    expect(
      await within(dialog).findByTestId('sync-waiting'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('no-folder-note')).toBeNull();

    await user.click(
      within(dialog).getByRole('button', { name: '同期をやめる' }),
    );
    await user.click(
      within(
        screen.getByRole('dialog', { name: '同期をやめますか？' }),
      ).getByRole('button', { name: '同期をやめる' }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('song-row-s-folder')).toBeNull(),
    );
    expect(await screen.findByTestId('no-folder-note')).toBeInTheDocument();
  });

  it('「設定」 holds the MIDI mappings in the desktop app (#217, #216)', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    const midi = createFakeMidi({ inputs: ['FS-6 Footswitch'] });
    const { user } = setup({ status: 'unconfigured', desktop, midi });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(dialog).getByRole('button', { name: 'MIDI・操作の割り当て' }),
    );
    expect(
      await within(dialog).findByText('FS-6 Footswitch'),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('「設定」 holds the audio settings in the desktop app (#231, #216)', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    const engine = createFakeAudioEngine();
    const { user } = setup({ status: 'unconfigured', desktop, engine });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(dialog).getByRole('button', { name: /オーディオ/ }),
    );
    expect(
      await within(dialog).findByText('動作中（別プロセス）'),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText('出力')).toBeInTheDocument();
    expect(within(dialog).queryByTestId('settings-later')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('「設定」 holds the MCP server page in the desktop app (#218, #216)', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    const mcp = createFakeMcp();
    const { user } = setup({ status: 'unconfigured', desktop, mcp });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(dialog).getByRole('button', { name: /AI 連携（MCP）/ }),
    );
    expect(
      await within(dialog).findByText('http://127.0.0.1:37321/mcp'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByTestId('settings-later')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('「設定」 holds the plugins page in the desktop app (D7-2)', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    const plugins = createFakePlugins({ files: SAMPLE_FILES });
    const { user } = setup({ status: 'unconfigured', desktop, plugins });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(dialog).getByRole('button', { name: /プラグイン/ }),
    );
    expect(
      await within(dialog).findByText('見つかったプラグイン 4'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByTestId('settings-later')).toBeNull();
  });

  it('shows the pages of later stages with the stage that builds them (#216)', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    const { user, storage } = setup({ status: 'unconfigured', desktop });
    await user.click(await screen.findByRole('button', { name: '設定' }));
    const dialog = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(dialog).getByRole('button', { name: /オーディオ/ }),
    );
    expect(within(dialog).getByTestId('settings-later')).toHaveTextContent(
      'この項目は D5 で作ります。',
    );
    // 譜面の表示 is this device's, shared with the web app's settings.
    await user.click(
      within(dialog).getByRole('button', { name: '譜面の表示' }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: '縦にスクロール' }),
    );
    expect(loadDeviceSettings(storage).pageTurn).toBe('scroll');
  });

  it("opens the band's register dialog over the settings only once (#216)", async () => {
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.open('s-mine');
    await desktop.importText('s-mine', '{title: 自分の曲}\n');
    await desktop.adoptOwn('s-mine');
    await desktop.save('s-mine');
    const other = fakeDesktop(core, folder, 'dwork');
    await other.setProfile('仕事部屋のPC', 'MrK');
    const { user } = setup({ status: 'unconfigured', desktop });

    const band = await screen.findByTestId('device-band-unregistered');
    await user.click(
      within(band).getByRole('button', { name: '確かめて登録する' }),
    );
    const register = screen.getByRole('dialog', {
      name: '未登録の端末を登録する',
    });
    expect(screen.getByRole('dialog', { name: '設定' })).toBeInTheDocument();
    await user.click(
      within(register).getByRole('button', { name: '登録しない' }),
    );
    const settings = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      within(settings).getByRole('button', { name: '譜面の表示' }),
    );
    await user.click(
      within(settings).getByRole('button', { name: '同期・端末' }),
    );
    expect(
      await within(settings).findByTestId('sync-unregistered-dwork'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', { name: '未登録の端末を登録する' }),
    ).toBeNull();
  });

  it('tells about an unregistered device and registers it from the band', async () => {
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.setProfile('自宅', 'MrK');
    await desktop.open('s-mine');
    await desktop.importText('s-mine', '{title: 自分の曲}\n');
    await desktop.adoptOwn('s-mine');
    await desktop.save('s-mine');
    const other = fakeDesktop(core, folder, 'dwork');
    await other.setProfile('仕事部屋のPC', 'MrK');
    const { user } = setup({ status: 'unconfigured', desktop });

    const row = await screen.findByTestId('song-row-s-mine');
    await waitFor(() => expect(row).toHaveTextContent('本線を書ける'));
    expect(row).toHaveTextContent('MrK（この端末）');
    const band = await screen.findByTestId('device-band-unregistered');
    expect(band).toHaveTextContent('「仕事部屋のPC」');

    // 「あとで」 hides it; 「確かめて登録する」 opens the register dialog.
    await user.click(within(band).getByRole('button', { name: 'あとで' }));
    expect(screen.queryByTestId('device-band-unregistered')).toBeNull();
    await user.click(screen.getByRole('button', { name: '設定' }));
    const settings = screen.getByRole('dialog', { name: '設定' });
    await user.click(
      await within(settings).findByRole('button', { name: '確かめて登録する' }),
    );
    const dialog = screen.getByRole('dialog', {
      name: '未登録の端末を登録する',
    });
    await user.click(
      within(dialog).getByRole('checkbox', {
        name: '同じコードであることを確かめた',
      }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: '1曲に登録する' }),
    );
    await waitFor(async () =>
      expect((await desktop.settings()).own).toEqual(['dwork']),
    );
    await user.click(screen.getByRole('button', { name: '閉じる' }));
    await waitFor(() => expect(row).toHaveTextContent('MrK（2台）'));
  });
  it("shows a member's proposal in the editor and adopts it from the inbox (#173)", async () => {
    const SHARED =
      '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n' +
      '{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n';
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    const owner = new DesktopSync({ commands: desktop, songId: 's-shared' });
    await owner.start({ text: SHARED, draft: false, base: null });
    await owner.save();
    const member = new DesktopSync({
      commands: fakeDesktop(core, folder, 'dmember'),
      songId: 's-shared',
    });
    await member.start({ text: SHARED, draft: false, base: null });
    const edited = SHARED.replace('[F]b', '[F]by b');
    await member.edit(edited);
    const [block] = (await member.proposals()).mine;
    await member.send([block.id], 1000, edited);
    await member.save();
    await desktop.close('s-shared');

    const { user } = setup({
      status: 'unconfigured',
      desktop,
      hash: '#/edit/s-shared',
    });
    const notice = await screen.findByText(
      'この曲に提案が届いています（1 か所）。',
      undefined,
      { timeout: 4000 },
    );
    expect(
      screen.getByRole('button', { name: '提案・受信箱（1）' }),
    ).toBeVisible();
    await user.click(
      within(notice.parentElement!).getByRole('button', {
        name: '受信箱を開く',
      }),
    );
    const dialog = screen.getByRole('dialog', { name: '提案・受信箱' });
    await user.click(
      within(dialog).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    await waitFor(async () =>
      expect(await desktop.mainlineText('s-shared')).toContain('[F]by b'),
    );
    await waitFor(() =>
      expect(
        screen.queryByText('この曲に提案が届いています（1 か所）。'),
      ).toBeNull(),
    );
  });
});

describe('Root desktop first-run setup (#216 D1-3)', () => {
  it('walks a new installation through language, folder, names and audio', async () => {
    const folder = fakeFolder();
    const other = fakeDesktop(core, folder, 'dother', 'p-other');
    await other.open('s-folder');
    await other.importText('s-folder', '{title: フォルダの曲}\n');
    await other.adoptOwn('s-folder');
    await other.save('s-folder');
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.setRoot(null);
    const { user, storage } = setup({
      status: 'unconfigured',
      desktop,
      firstRun: true,
    });

    const setupScreen = await screen.findByTestId('first-run');
    expect(
      within(setupScreen).getByRole('heading', {
        name: '表示する言語を選んでください',
      }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('no-folder-note')).toBeNull();
    await user.click(
      screen.getByRole('button', { name: '次へ：同期フォルダ' }),
    );

    // The folder: 次へ waits for a folder (or 「あとで決める」).
    const next = screen.getByRole('button', { name: '次へ：端末の名前' });
    expect(next).toBeDisabled();
    desktop.nextPick = 'G:\\マイドライブ\\ICE';
    await user.click(screen.getByRole('button', { name: 'フォルダを選ぶ…' }));
    expect(
      await screen.findByText(/曲 1 が見つかりました/),
    ).toBeInTheDocument();
    expect(screen.getByTestId('first-run-folder')).toHaveTextContent(
      'G:\\マイドライブ\\ICE',
    );
    await user.click(next);

    // The names, with this device's code.
    expect(await screen.findByTestId('first-run-code')).toHaveTextContent(
      fakeCode('dme'),
    );
    const name = screen.getByLabelText('端末の名前');
    await user.clear(name);
    await user.type(name, '自宅のデスクトップ');
    await user.type(screen.getByLabelText('持ち主の名前'), 'けい');
    await user.click(screen.getByRole('button', { name: '次へ：オーディオ' }));
    await waitFor(async () =>
      expect(await desktop.settings()).toMatchObject({
        name: '自宅のデスクトップ',
        owner: 'けい',
        root: 'G:\\マイドライブ\\ICE',
      }),
    );

    // Audio comes with D5: 「はじめる」 ends the setup on the list.
    expect(screen.getByTestId('first-run-audio')).toHaveTextContent('D5');
    await user.click(screen.getByRole('button', { name: 'はじめる' }));
    expect(await screen.findByTestId('song-row-s-folder')).toBeInTheDocument();
    expect(screen.queryByTestId('first-run')).toBeNull();
    expect(storage.getItem(FIRST_RUN_KEY)).toBe('1');
  });

  it('can leave the folder for later', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    await desktop.setRoot(null);
    const { user } = setup({ status: 'unconfigured', desktop, firstRun: true });
    await user.click(
      await screen.findByRole('button', { name: '次へ：同期フォルダ' }),
    );
    desktop.nextPick = 'D:\\ICE';
    await user.click(screen.getByRole('button', { name: 'フォルダを選ぶ…' }));
    await screen.findByText(/曲 0 が見つかりました/);
    // Changed their mind: no folder after all.
    await user.click(
      screen.getByRole('radio', {
        name: /あとで決める（このパソコンだけで使う）/,
      }),
    );
    await user.click(screen.getByRole('button', { name: '次へ：端末の名前' }));
    await waitFor(async () =>
      expect((await desktop.settings()).root).toBeNull(),
    );
    await user.click(
      await screen.findByRole('button', { name: '次へ：オーディオ' }),
    );
    await user.click(screen.getByRole('button', { name: 'はじめる' }));
    expect(await screen.findByTestId('no-folder-note')).toBeInTheDocument();
  });

  it('is not shown where a folder was set up before it existed', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    setup({ status: 'unconfigured', desktop, firstRun: true });
    expect(await screen.findByRole('button', { name: '設定' })).toBeVisible();
    expect(screen.queryByTestId('first-run')).toBeNull();
  });

  it('is never shown in the browser', async () => {
    setup({ files: [SONG], firstRun: true });
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
    expect(screen.queryByTestId('first-run')).toBeNull();
  });
});

describe('Root desktop workspace (#216)', () => {
  const MINE =
    '{title: 自分の曲}\n{key: G}\n{tempo: 96}\n{time: 3/4}\n\n' +
    '{start_of_verse: A}\n[G]a\n{end_of_verse}\n';

  async function folderWithMine() {
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.open('s-mine');
    await desktop.importText('s-mine', MINE);
    await desktop.adoptOwn('s-mine');
    await desktop.save('s-mine');
    await desktop.open('s-two');
    await desktop.importText('s-two', '{title: もう一曲}\n');
    await desktop.adoptOwn('s-two');
    await desktop.save('s-two');
    await desktop.close('s-mine');
    await desktop.close('s-two');
    return desktop;
  }

  it('opens the settings from the frame, the folder kept while a song is open (D1-2)', async () => {
    const desktop = await folderWithMine();
    const { user } = setup({ status: 'unconfigured', desktop });
    const row = await screen.findByTestId('song-row-s-mine');
    await user.click(
      within(row).getByRole('button', { name: '自分の曲を開く' }),
    );
    const frame = await screen.findByTestId('workspace');
    await user.click(
      within(frame).getByRole('button', { name: 'アプリの設定' }),
    );
    const dialog = screen.getByRole('dialog', { name: '設定' });
    expect(within(dialog).getByTestId('sync-folder-locked')).toBeVisible();
    expect(
      within(dialog).getByRole('button', { name: 'フォルダを変える…' }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: '同期をやめる' }),
    ).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('workspace')).toBeInTheDocument();
  });

  it('switches to the session mode, which shows the viewer (D5-3a, #231)', async () => {
    const desktop = await folderWithMine();
    const engine = createFakeAudioEngine();
    const { user } = setup({ status: 'unconfigured', desktop, engine });
    const row = await screen.findByTestId('song-row-s-mine');
    await user.click(
      within(row).getByRole('button', { name: '自分の曲を開く' }),
    );
    const frame = await screen.findByTestId('workspace');
    await waitFor(() => expect(window.location.hash).toBe('#/view/s-mine'));
    // From the editor: the session shows the song in the viewer.
    window.history.pushState(null, '', '#/edit/s-mine');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await user.click(
      await within(frame).findByRole('button', { name: 'セッション' }),
    );
    await waitFor(() => expect(window.location.hash).toBe('#/view/s-mine'));
    expect(frame).toHaveAttribute('data-mode', 'session');
    expect(
      within(frame).getByRole('region', { name: 'パートとシーン' }),
    ).toBeInTheDocument();
    expect(within(frame).getByLabelText('曲一覧')).not.toBeVisible();
    await user.click(within(frame).getByRole('button', { name: '制作' }));
    expect(frame).toHaveAttribute('data-mode', 'production');
    expect(within(frame).getByLabelText('曲一覧')).toBeVisible();
  });

  describe('a setlist in the session mode (D8-5, #240)', () => {
    async function folderWithSet(next = '') {
      const desktop = await folderWithMine();
      await desktop.open('set-live', 'parent');
      await desktop.importText(
        'set-live',
        '{title: 冬ライブ}\n{kind: setlist}\n' +
          '{song: s-mine | 自分の曲 | transpose: -2 | tempo: 120' +
          `${next}}\n` +
          '{song: gone | 無い曲}\n{song: s-two | もう一曲}\n',
      );
      await desktop.adoptOwn('set-live');
      await desktop.save('set-live');
      await desktop.close('set-live');
      return desktop;
    }
    const PEDAL = { kind: 'cc', number: 64, channel: 1 } as const;

    async function openFirst(hash = '#/', next = '') {
      const desktop = await folderWithSet(next);
      const engine = createFakeAudioEngine();
      const midi = createFakeMidi({
        mappings: [{ action: 'session.nextSong', trigger: PEDAL }],
      });
      const got = setup({
        status: 'unconfigured',
        desktop,
        engine,
        midi,
        hash,
      });
      await screen.findByTestId('song-row-s-mine');
      act(() => {
        window.history.pushState(null, '', '#/set/set-live/1');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      const frame = await screen.findByTestId('workspace');
      return { ...got, engine, midi, frame };
    }

    it('plays song after song: fades out, stops, opens the next', async () => {
      const { user, engine, midi, frame } = await openFirst();
      expect(frame).toHaveAttribute('data-mode', 'session');
      expect(frame).toHaveTextContent('冬ライブ（セットリスト）');
      const list = within(frame).getByRole('complementary', {
        name: 'セットリストの曲',
      });
      expect(within(list).getByTestId('set-song-1')).toHaveAttribute(
        'aria-current',
        'true',
      );
      expect(within(list).getByTestId('set-song-2')).toBeDisabled();
      expect(within(list).getByTestId('set-song-3')).toHaveTextContent('次');
      // G down two = F, at the setlist's tempo; no take of that.
      await waitFor(() =>
        expect(within(frame).getByTestId('transport-key')).toHaveTextContent(
          'Key F',
        ),
      );
      expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
        '♩120',
      );
      expect(within(frame).getByTestId('transport-record')).toBeDisabled();
      const line = within(frame).getByTestId('next-song-line');
      expect(line).toHaveTextContent('次：もう一曲');
      await waitFor(() =>
        expect(line).toHaveTextContent('CC 64 · ch1＝次の曲'),
      );

      await user.click(within(frame).getByTestId('transport-play'));
      await within(frame).findByRole('button', { name: '停止' });
      const before = engine.calls.length;
      midi.press(PEDAL, 'FS-6');
      await waitFor(() =>
        expect(window.location.hash).toBe('#/set/set-live/3'),
      );
      expect(
        engine.calls
          .slice(before)
          .filter((c) => c.method.startsWith('transport.'))
          .slice(0, 2),
      ).toEqual([
        { method: 'transport.stop', params: { fadeMs: 300 } },
        { method: 'transport.seek', params: { seconds: 0 } },
      ]);
      // The same frame: the engine and the sending go on.
      expect(screen.getByTestId('workspace')).toBe(frame);
      expect(within(frame).getByTestId('next-song-line')).toHaveTextContent(
        '最後の曲です',
      );
      expect(within(frame).getByTestId('session-live')).toHaveTextContent(
        '「もう一曲」を開きました',
      );
      await waitFor(() =>
        expect(within(frame).getByTestId('transport-key')).toHaveTextContent(
          'Key —',
        ),
      );
      // The last one: nothing more.
      midi.press(PEDAL, 'FS-6');
      await waitFor(() =>
        expect(within(frame).getByTestId('session-live')).toHaveTextContent(
          '最後の曲です',
        ),
      );
      await user.click(within(frame).getByRole('button', { name: '前の曲' }));
      await waitFor(() =>
        expect(window.location.hash).toBe('#/set/set-live/1'),
      );
    });

    it('goes on by itself at the end, counting in the next song (#240)', async () => {
      const { user, engine, frame } = await openFirst('#/', ' | next: count 4');
      await waitFor(() =>
        expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
          '♩120',
        ),
      );
      await user.click(within(frame).getByTestId('transport-play'));
      await within(frame).findByRole('button', { name: '停止' });
      await engine.call('transport.seek', { seconds: 0.5 });
      await within(frame).findByText('001.2.000');
      await engine.call('transport.seek', { seconds: 600 });
      await waitFor(() =>
        expect(window.location.hash).toBe('#/set/set-live/3'),
      );
      const plays = () =>
        engine.calls.filter((c) => c.method === 'transport.play');
      await waitFor(() => expect(plays()).toHaveLength(2), { timeout: 4000 });
      expect(plays()[1].params).toEqual({ countIn: 4 });
      // It faded out and stopped first; the next one's parts came before ▶.
      expect(engine.calls).toContainEqual({
        method: 'transport.stop',
        params: { fadeMs: 300 },
      });
      const calls = engine.calls.map((c) => c.method);
      expect(calls.lastIndexOf('project.remove')).toBeLessThan(
        calls.lastIndexOf('transport.play'),
      );
      const line = within(frame).getByTestId('next-song-line');
      await waitFor(() =>
        expect(line).toHaveTextContent('カウント：あと 4 拍'),
      );
      expect(
        within(frame).queryByRole('button', { name: '今すぐ始める' }),
      ).toBeNull();
      await user.click(
        within(frame).getByRole('button', { name: 'ここで止める' }),
      );
      expect(within(frame).getByTestId('session-live')).toHaveTextContent(
        'ここで止めました',
      );
      await waitFor(() => expect(line).toHaveTextContent('最後の曲です'));
      await user.click(
        await within(frame).findByRole('button', { name: '再生' }),
      );
      await within(frame).findByRole('button', { name: '停止' });
    });

    it('follows without a gap: the song that plays is opened as it is (#240)', async () => {
      const { user, engine, frame } = await openFirst('#/', ' | next: attacca');
      await waitFor(() =>
        expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
          '♩120',
        ),
      );
      await user.click(within(frame).getByTestId('transport-play'));
      await within(frame).findByRole('button', { name: '停止' });
      const songs = async () => (await engine.status()).meters?.songs;
      await waitFor(async () =>
        expect(await songs()).toEqual({
          workspace: 'current',
          'workspace-2': 'next',
        }),
      );
      const before = engine.calls.length;
      engine.advance(600);
      await waitFor(() =>
        expect(window.location.hash).toBe('#/set/set-live/3'),
      );
      await waitFor(() =>
        expect(within(frame).getByTestId('session-live')).toHaveTextContent(
          '「もう一曲」を開きました',
        ),
      );
      // Its editor's text comes a little later: nothing differs.
      await act(() => new Promise((r) => setTimeout(r, 300)));
      const after = engine.calls.slice(before);
      const about = after.filter((c) => c.method !== 'transport.tempo');
      expect(
        about.filter(
          (c) =>
            /^transport\.|\.(set|remove)$/.test(c.method) &&
            c.method !== 'project.set',
        ),
      ).toEqual([]);
      // Never another tempo than its own.
      const tempos = after.filter((c) => c.method === 'transport.tempo');
      expect(new Set(tempos.map((c) => c.params?.bpm)).size).toBeLessThan(2);
      const standby = engine.calls.find((c) => c.params?.standby);
      for (const c of tempos) expect(c.params?.bpm).toBe(standby?.params?.bpm);
      expect((await engine.status()).meters?.playing).toBe(true);
      // The last one goes once it is silent.
      act(() => engine.ringOut());
      await waitFor(async () =>
        expect(await songs()).toEqual({ 'workspace-2': 'current' }),
      );
    });

    it('goes to 制作 with the song by itself, and back to the setlist', async () => {
      const { user, frame } = await openFirst();
      await user.click(within(frame).getByRole('button', { name: '制作' }));
      await waitFor(() => expect(window.location.hash).toBe('#/view/s-mine'));
      expect(frame).toHaveAttribute('data-mode', 'production');
      expect(within(frame).queryByTestId('next-song-line')).toBeNull();
      act(() => {
        window.history.replaceState(null, '', '#/set/set-live/3');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await waitFor(() =>
        expect(screen.getByTestId('workspace')).toHaveAttribute(
          'data-mode',
          'session',
        ),
      );
      await user.click(
        await screen.findByRole('button', { name: '‹ セットリスト' }),
      );
      await waitFor(() => expect(window.location.hash).toBe('#/set/set-live'));
    });

    it('plays the open setlist from its first song on セッション', async () => {
      const { user } = await openFirst();
      act(() => {
        window.history.pushState(null, '', '#/edit/set-live');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await screen.findByTestId('set-row-0');
      await user.click(screen.getByRole('button', { name: 'セッション' }));
      await waitFor(() =>
        expect(window.location.hash).toBe('#/set/set-live/1'),
      );
      expect(screen.getByTestId('workspace')).toHaveAttribute(
        'data-mode',
        'session',
      );
    });
  });

  it('puts a recorded take into the open song as an edit (D6-2, #242)', async () => {
    const desktop = await folderWithMine();
    const engine = createFakeAudioEngine();
    const { user, storage } = setup({
      status: 'unconfigured',
      desktop,
      engine,
    });
    const row = await screen.findByTestId('song-row-s-mine');
    await user.click(
      within(row).getByRole('button', { name: '自分の曲を開く' }),
    );
    const frame = await screen.findByTestId('workspace');
    await waitFor(() =>
      expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
        '♩96',
      ),
    );
    await user.click(within(frame).getByRole('button', { name: '録音' }));
    await within(frame).findByText('録音：カウントイン');
    engine.countInDone();
    engine.advance(1);
    await user.click(
      within(frame).getByRole('button', { name: '録音を止める' }),
    );
    await waitFor(() =>
      expect(loadDraftRecord(storage, 's-mine')?.text).toContain(
        `{x_clip: take-1 | rec | ${'ef'.repeat(32)}.wav |`,
      ),
    );
    expect(loadDraftRecord(storage, 's-mine')?.text).toContain(
      '{x_track: rec | 録音 | audio}',
    );
  });

  describe('audio files an AI wants in a song (D12, #334)', () => {
    const SONG =
      '{title: 自分の曲}\n{start_of_verse: A}\n[G]a\n{end_of_verse}\n';
    const ask = { song: 's-mine', songTitle: '自分の曲' };
    const YES = '1 つを読み込んで下書きにする';

    it('asks on the list, marks the song, and opens its inbox after', async () => {
      const desktop = await folderWithMine();
      const aiImport = createFakeAiImport(SONG);
      const { user } = setup({ status: 'unconfigured', desktop, aiImport });
      const row = await screen.findByTestId('song-row-s-mine');
      act(() => void aiImport.ask(ask));
      const card = await screen.findByRole('alertdialog');
      expect(row).toHaveTextContent('AI からのリクエスト');
      expect(card).toHaveTextContent('自分の曲（今は開いていません）');
      const yes = within(card).getByRole('button', { name: YES });
      expect(yes).toBeDisabled();
      await waitFor(() => expect(yes).toBeEnabled(), { timeout: 2000 });
      await user.click(yes);
      await user.click(
        await screen.findByRole('button', { name: '受信箱を開く' }),
      );
      expect(aiImport.drafts).toHaveLength(1);
      await waitFor(() => expect(window.location.hash).toBe('#/view/s-mine'));
      expect(await screen.findByTestId('activity-inbox')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(screen.queryByTestId('ai-import-result')).toBeNull();
      expect(row).not.toBeInTheDocument();
    });

    it('is only a label while a take is recorded, and in the session mode', async () => {
      const desktop = await folderWithMine();
      const engine = createFakeAudioEngine();
      const aiImport = createFakeAiImport(SONG);
      const { user } = setup({
        status: 'unconfigured',
        desktop,
        engine,
        aiImport,
        hash: '#/view/s-mine',
      });
      const frame = await screen.findByTestId('workspace');
      await waitFor(() =>
        expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
          '♩96',
        ),
      );
      await user.click(within(frame).getByRole('button', { name: '録音' }));
      await within(frame).findByText('録音：カウントイン');
      act(() => void aiImport.ask(ask));
      await within(frame).findByRole('button', {
        name: 'AI からのリクエスト 1 件 · 録音のあとで',
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      engine.countInDone();
      engine.advance(1);
      await user.click(
        within(frame).getByRole('button', { name: '録音を止める' }),
      );
      expect(await screen.findByRole('alertdialog')).toHaveTextContent(
        '曲自分の曲下書き',
      );

      await user.click(
        within(frame).getByRole('button', { name: 'セッション' }),
      );
      expect(screen.queryByRole('alertdialog')).toBeNull();
      const chip = within(frame).getByRole('button', {
        name: 'AI からのリクエスト 1 件',
      });
      await user.click(chip);
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
      await user.click(chip);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await user.click(chip);
      await user.click(screen.getByRole('button', { name: '断る' }));
      expect(aiImport.ended).toMatchObject([{ refused: true }]);
      expect(chip).not.toBeInTheDocument();
    });

    it('never takes the keyboard, also after one was answered', async () => {
      const desktop = await folderWithMine();
      const aiImport = createFakeAiImport(SONG);
      const { user } = setup({ status: 'unconfigured', desktop, aiImport });
      await screen.findByTestId('song-row-s-mine');
      act(() => void aiImport.ask(ask));
      await user.click(await screen.findByRole('button', { name: '断る' }));
      const search = screen.getByRole('searchbox');
      await user.click(search);
      act(() => void aiImport.ask(ask));
      await screen.findByRole('alertdialog');
      expect(search).toHaveFocus();
    });

    it('is not offered to AIs without a sync folder', async () => {
      const aiImport = createFakeAiImport(SONG);
      const next = vi.spyOn(aiImport, 'next');
      const desktop = fakeDesktop(core, fakeFolder(), 'dme');
      await desktop.setRoot(null);
      setup({ status: 'unconfigured', desktop, aiImport });
      await screen.findByText(/同期フォルダが選ばれていません/);
      expect(next).not.toHaveBeenCalled();
    });
  });

  it('opens a song inside the frame and switches songs from the side view', async () => {
    const desktop = await folderWithMine();
    const { user, storage } = setup({ status: 'unconfigured', desktop });
    const row = await screen.findByTestId('song-row-s-mine');
    await user.click(
      within(row).getByRole('button', { name: '自分の曲を開く' }),
    );

    const frame = await screen.findByTestId('workspace');
    // The transport band shows the song (display only).
    await waitFor(() =>
      expect(within(frame).getByTestId('transport-tempo')).toHaveTextContent(
        '♩96',
      ),
    );
    expect(within(frame).getByTestId('transport-time')).toHaveTextContent(
      '3/4',
    );
    expect(within(frame).getByTestId('transport-key')).toHaveTextContent(
      'Key G',
    );
    expect(within(frame).getByRole('button', { name: '再生' })).toBeDisabled();
    // 譜面 is the view; ブラウザ waits for its stage.
    expect(screen.getByTestId('activity-score')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('activity-arrange')).toBeEnabled();
    expect(screen.getByTestId('activity-mix')).toBeEnabled();
    expect(screen.getByTestId('activity-browser')).toBeDisabled();
    // The side view marks the open song and remembers it for next start.
    const side = screen.getByRole('complementary', { name: '曲一覧' });
    expect(
      within(side).getByRole('button', { name: '自分の曲' }),
    ).toHaveAttribute('aria-current', 'page');
    expect(JSON.parse(storage.getItem(LAST_SONG_KEY)!)).toMatchObject({
      songId: 's-mine',
    });

    await user.click(within(side).getByRole('button', { name: 'もう一曲' }));
    await waitFor(() =>
      expect(
        within(side).getByRole('button', { name: 'もう一曲' }),
      ).toHaveAttribute('aria-current', 'page'),
    );
    expect(window.location.hash).toBe('#/view/s-two');

    await user.click(
      within(side).getByRole('button', { name: '一覧を広げる' }),
    );
    expect(await screen.findByTestId('song-row-s-mine')).toBeInTheDocument();
    expect(screen.queryByTestId('workspace')).toBeNull();
  });

  it('shows the song in the アレンジ view instead of the viewer (D6-3a)', async () => {
    const desktop = await folderWithMine();
    const { user } = setup({
      status: 'unconfigured',
      desktop,
      hash: '#/view/s-mine',
    });
    await screen.findByTestId('viewer');
    await user.click(screen.getByTestId('activity-arrange'));
    const arrange = await screen.findByRole('region', { name: 'アレンジ' });
    // The song's section, its part from the chart, the viewer unmounted.
    expect(
      await within(arrange).findByRole('button', { name: '「A」から' }),
    ).toBeInTheDocument();
    expect(
      within(arrange).getByRole('group', { name: 'コード（コード譜から）' }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('viewer')).toBeNull();
    await user.click(screen.getByTestId('activity-score'));
    expect(await screen.findByTestId('viewer')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'アレンジ' })).toBeNull();
  });

  it('offers the last song at start: 一覧のまま stays, 開く opens it', async () => {
    const desktop = await folderWithMine();
    const init = {
      [LAST_SONG_KEY]: JSON.stringify({
        songId: 's-mine',
        at: '2026-10-06T09:30:00.000Z',
      }),
    };
    const first = setup({ status: 'unconfigured', desktop, init });
    const ask = await screen.findByRole('dialog', {
      name: '前回のプロジェクトを開きますか？',
    });
    expect(ask).toHaveTextContent('「自分の曲」');
    await first.user.click(
      within(ask).getByRole('button', { name: '一覧のまま' }),
    );
    expect(
      screen.queryByRole('dialog', {
        name: '前回のプロジェクトを開きますか？',
      }),
    ).toBeNull();
    expect(screen.queryByTestId('workspace')).toBeNull();
    cleanup();

    const again = setup({ status: 'unconfigured', desktop, init });
    await again.user.click(
      within(
        await screen.findByRole('dialog', {
          name: '前回のプロジェクトを開きますか？',
        }),
      ).getByRole('button', { name: '開く' }),
    );
    expect(await screen.findByTestId('workspace')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/view/s-mine');
  });

  it('never offers in the browser', async () => {
    setup({
      files: [SONG],
      init: {
        [LAST_SONG_KEY]: JSON.stringify({ songId: 's1', at: '2026-10-06' }),
      },
    });
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
    expect(
      screen.queryByRole('dialog', {
        name: '前回のプロジェクトを開きますか？',
      }),
    ).toBeNull();
  });

  it("shows the inbox as a view and adopts a member's proposal there", async () => {
    const SHARED =
      '{title: 共有}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n\n' +
      '{start_of_chorus: B}\n[F]b\n{end_of_chorus}\n';
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    const owner = new DesktopSync({ commands: desktop, songId: 's-shared' });
    await owner.start({ text: SHARED, draft: false, base: null });
    await owner.save();
    const member = new DesktopSync({
      commands: fakeDesktop(core, folder, 'dmember'),
      songId: 's-shared',
    });
    await member.start({ text: SHARED, draft: false, base: null });
    const edited = SHARED.replace('[F]b', '[F]by b');
    await member.edit(edited);
    const [block] = (await member.proposals()).mine;
    await member.send([block.id], 1000, edited);
    await member.save();
    await desktop.close('s-shared');

    const { user } = setup({
      status: 'unconfigured',
      desktop,
      hash: '#/view/s-shared',
    });
    const inboxButton = await screen.findByTestId('activity-inbox');
    await waitFor(() => expect(inboxButton).toHaveTextContent('1'), {
      timeout: 4000,
    });
    await user.click(inboxButton);
    const inbox = screen.getByRole('region', { name: '受信箱' });
    await user.click(
      within(inbox).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    await waitFor(async () =>
      expect(await desktop.mainlineText('s-shared')).toContain('[F]by b'),
    );
    // Back to 譜面: the viewer again.
    await user.click(screen.getByTestId('activity-score'));
    expect(screen.queryByRole('region', { name: '受信箱' })).toBeNull();
  });
});

describe('Root rough sketches (#175)', () => {
  const bandsheets = (drive: ReturnType<typeof createFakeDriveClient>) =>
    drive.files().filter((f) => f.meta.name.endsWith('.bandsheet'));

  it('writes a sketch on Drive, keeps it apart from the songs and declines it into the trash', async () => {
    const { user, drive, storage } = setup({ files: [SONG], sync: true });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: 'コード進行を書く' }));
    expect(await screen.findByTestId('sketch-notice')).toHaveTextContent(
      'これはスケッチです',
    );
    await openTextEditor(user);
    expect(textarea()).toHaveValue('{title: 無題のスケッチ}\n');
    await user.type(textarea(), '[C]メモ');
    act(() => {
      ctrlS(textarea());
    });
    // Exported with the sketch mark: every device's list keeps it apart.
    await waitFor(
      () =>
        expect(
          bandsheets(drive).find(
            (f) => f.meta.appProperties?.songId === 'new-1',
          )?.meta.appProperties?.sketch,
        ).toBe('1'),
      { timeout: 4000 },
    );
    expect(
      loadIndex(storage).songs.find((s) => s.songId === 'new-1'),
    ).toMatchObject({ sketch: true });
    // Saved with the mark: nothing pending any more.
    await waitFor(() => expect(pendingSketches(storage)).toEqual([]));

    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    const sketchRow = await screen.findByTestId('sketch-row-new-1');
    expect(sketchRow).toHaveTextContent('無題のスケッチ');
    // The list came back on the tab it was left on, remembered per device.
    expect(loadListTab(storage)).toBe('sketches');
    expect(screen.queryByTestId('song-row-new-1')).toBeNull();
    expect(screen.getByTestId('song-count')).toHaveTextContent('1 曲');

    await user.click(
      within(sketchRow).getByRole('button', { name: '無題のスケッチを見送る' }),
    );
    const confirm = screen.getByRole('dialog', {
      name: 'このスケッチを見送りますか？',
    });
    await user.click(
      within(confirm).getByRole('button', { name: '見送る（ゴミ箱へ）' }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('sketch-row-new-1')).toBeNull(),
    );
    expect(
      bandsheets(drive).find((f) => f.meta.appProperties?.songId === 'new-1')
        ?.trashed,
    ).toBe(true);
  });

  it('makes a sketch a song from the desktop list', async () => {
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    const { user, storage } = setup({ status: 'unconfigured', desktop });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: 'コード進行を書く' }));
    await screen.findByTestId('sketch-notice');
    await openTextEditor(user);
    await user.type(textarea(), '[C]メモ');
    act(() => {
      ctrlS(textarea());
    });
    await waitFor(
      async () => expect((await desktop.status('new-1')).isSketch).toBe(true),
      { timeout: 4000 },
    );
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    const sketchRow = await screen.findByTestId('sketch-row-new-1');
    // No trash in the desktop app yet.
    expect(
      within(sketchRow).queryByRole('button', { name: /見送る/ }),
    ).toBeNull();

    await user.click(
      within(sketchRow).getByRole('button', {
        name: '無題のスケッチを曲にする',
      }),
    );
    expect(await screen.findByTestId('sketch-promoted')).toHaveTextContent(
      '「無題のスケッチ」を曲にしました。',
    );
    expect(await screen.findByTestId('song-row-new-1')).toBeInTheDocument();
    expect(screen.queryByTestId('sketch-list')).toBeNull();
    expect(
      loadIndex(storage).songs.find((s) => s.songId === 'new-1')?.sketch,
    ).toBeUndefined();
    await desktop.open('new-1');
    expect((await desktop.status('new-1')).isSketch).toBe(false);
  });
  it('makes a sketch a song from the editor, and 見送る there asks on the list', async () => {
    const { user, drive } = setup({ files: [SONG], sync: true });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: 'コード進行を書く' }));
    const band = await screen.findByTestId('sketch-notice');
    // 見送る goes back to the list, which asks first.
    await user.click(within(band).getByRole('button', { name: '見送る' }));
    const confirm = await screen.findByRole('dialog', {
      name: 'このスケッチを見送りますか？',
    });
    await user.click(
      within(confirm).getByRole('button', { name: 'キャンセル' }),
    );
    await user.click(
      within(await screen.findByTestId('sketch-row-new-1')).getByRole(
        'button',
        { name: '無題のスケッチを開く' },
      ),
    );
    await openTextEditor(user);
    await user.type(textarea(), '[C]メモ');
    act(() => {
      ctrlS(textarea());
    });
    await waitFor(
      () =>
        expect(
          bandsheets(drive).find(
            (f) => f.meta.appProperties?.songId === 'new-1',
          )?.meta.appProperties?.sketch,
        ).toBe('1'),
      { timeout: 4000 },
    );
    await user.click(
      within(screen.getByTestId('sketch-notice')).getByRole('button', {
        name: '曲にする',
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('sketch-notice')).toHaveTextContent(
        '曲にしました。',
      ),
    );
    await waitFor(
      () =>
        expect(
          bandsheets(drive).find(
            (f) => f.meta.appProperties?.songId === 'new-1',
          )?.meta.appProperties?.sketch,
        ).toBe('0'),
      { timeout: 4000 },
    );
    // Now a song: its editor goes back to the viewer (#190).
    await leaveEditor(user);
    expect(await screen.findByTestId('song-row-new-1')).toBeInTheDocument();
  });
});

describe('Root sketch entries (#205)', () => {
  const hum = (): NonNullable<Parameters<typeof setup>[0]>['hum'] => ({
    analysisClient: createFakeAnalysisClient({
      results: { hum: humSampleResult() },
    }),
    humProbe: () => Promise.resolve(12),
    micSession: createFakeMicSession({ sampleRate: 8000 }),
  });

  it('歌詞を書く opens a new sketch on the lyrics field; the saved editor mode stays', async () => {
    const { user, storage } = setup({
      files: [SONG],
      sync: true,
      init: { [EDITOR_MODE_KEY]: 'text' },
    });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: '歌詞を書く' }));
    await screen.findByTestId('sketch-notice');
    expect(window.location.hash).toBe('#/edit/new-1');
    expect(
      screen.getByRole('button', { name: 'かんたん入力' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect(document.activeElement?.tagName).toBe('TEXTAREA'),
    );
    expect(screen.queryByLabelText('ChordPro テキスト')).toBeNull();
    expect(storage.getItem(EDITOR_MODE_KEY)).toBe('text');
    expect(findEntry(storage, 'new-1')?.sketch).toBe(true);
  });

  it('コード進行を書く opens a new sketch in the text editor, focused', async () => {
    const { user } = setup({ files: [SONG], sync: true });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: 'コード進行を書く' }));
    await screen.findByTestId('sketch-notice');
    await waitFor(() => expect(textarea()).toHaveFocus());
  });

  it('鼻歌で残す: やめて戻る makes nothing', async () => {
    const { user, storage } = setup({ files: [SONG], sync: true, hum: hum() });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: '鼻歌で残す' }));
    expect(
      await screen.findByRole('heading', { name: '鼻歌でスケッチを残す' }),
    ).toBeVisible();
    expect(
      screen.getByRole('button', { name: 'マイクで録る' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('combobox', { name: 'セクション' })).toBeNull();
    await user.click(screen.getAllByRole('button', { name: /やめて戻る/ })[0]);
    expect(await screen.findByRole('tab', { name: /^スケッチ/ })).toBeVisible();
    expect(findEntry(storage, 'new-1')).toBeUndefined();
    expect(window.location.hash).toBe('#/');
  });

  it('鼻歌で残す: このスケッチにする makes the sketch with the draft, tempo and key, on the melody tab', async () => {
    const { user, storage } = setup({ files: [SONG], sync: true, hum: hum() });
    await user.click(await screen.findByRole('tab', { name: /^スケッチ/ }));
    await user.click(screen.getByRole('button', { name: '鼻歌で残す' }));
    await screen.findByRole('heading', { name: '鼻歌でスケッチを残す' });
    await user.click(screen.getByRole('button', { name: 'ファイルを選ぶ' }));
    await user.upload(
      screen.getByTestId('audio-file-input'),
      new File(['x'], 'hum.wav', { type: 'audio/wav' }),
    );
    await screen.findByTestId('picked-file');
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'キー' }),
      'G',
    );
    await user.click(screen.getByRole('button', { name: '解析する' }));
    await user.click(
      await screen.findByRole('button', { name: 'このスケッチにする' }),
    );
    await screen.findByTestId('sketch-notice');
    expect(window.location.hash).toBe('#/edit/new-1');
    expect(findEntry(storage, 'new-1')?.sketch).toBe(true);
    const text = loadDraftRecord(storage, 'new-1')?.text ?? '';
    expect(text).toMatch(/^\{title: 無題のスケッチ\}/);
    expect(text).toMatch(/\{key: G\}/);
    expect(text).toMatch(/\{tempo: \d+\}/);
    expect(text).toMatch(/\\section "A"/);
    expect(screen.getByRole('tab', { name: 'メロディ' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    // the screens' history entry became the editor's: back goes to the list
    act(() => window.history.back());
    await waitFor(() => expect(window.location.hash).toBe('#/'));
  });
});

describe('Root setlists (#178)', () => {
  const SET: FakeSeedFile = {
    meta: {
      id: 'fs',
      name: '春ライブ.bandset',
      version: '2',
      modifiedTime: '2026-10-05T11:00:00.000Z',
      appProperties: { app: 'band-sheets', songId: 'set-1', format: '1' },
    },
    text:
      '{title: 春ライブ}\n{kind: setlist}\n\n' +
      '{song: gone | 古い曲}\n{song: s1 | きらきら星 | transpose: -2}\n',
    parents: ['folder'],
  };

  it('opens a setlist on the tablet and plays a song from it, back to the setlist', async () => {
    const { user, storage } = setup({ files: [SONG, SET], tablet: true });
    // Not chosen yet, with a setlist on the list: the setlists come first.
    const card = await screen.findByTestId('set-card-set-1');
    expect(card).toHaveTextContent(
      'セットリスト ・ 2 曲 ・ 古い曲、きらきら星',
    );
    expect(
      screen.getByRole('button', { name: 'セットリスト 1' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await user.click(card);
    const view = await screen.findByTestId('set-view');
    expect(within(view).getByTestId('set-song-0')).toHaveTextContent(
      '演奏では飛ばします',
    );
    expect(within(view).getByTestId('set-song-1')).toHaveTextContent('移調 −2');
    await user.click(
      within(view).getByRole('button', { name: '▶ 演奏を始める' }),
    );
    // The first song is missing: it starts at the second.
    expect(window.location.hash).toBe('#/set/set-1/2');
    await user.click(
      await screen.findByRole('button', { name: '‹ セットリスト' }),
    );
    expect(await screen.findByTestId('set-view')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '‹ 一覧' }));
    await user.click(await screen.findByRole('button', { name: '曲 1' }));
    expect(loadTabletMode(storage)).toBe('songs');
    expect(await screen.findByTestId('song-row-s1')).toBeInTheDocument();
  });

  it('moves through a setlist from the viewer, skipping a missing song', async () => {
    const twice: FakeSeedFile = {
      ...SET,
      text:
        '{title: 春ライブ}\n{kind: setlist}\n\n' +
        '{song: s1 | きらきら星 | transpose: -2 | tempo: 90}\n' +
        '{song: gone | 古い曲}\n{song: s1 | きらきら星}\n',
    };
    const { user } = setup({ files: [SONG, twice], tablet: true });
    await user.click(await screen.findByTestId('set-card-set-1'));
    await user.click(
      await screen.findByRole('button', { name: '▶ 演奏を始める' }),
    );
    expect(window.location.hash).toBe('#/set/set-1/1');
    const bar = await screen.findByRole('navigation', {
      name: 'セットリストの曲',
    });
    expect(bar).toHaveTextContent('春ライブ・ 1 / 3 曲目');
    expect(bar).toHaveTextContent('テンポ 90（セットリスト）');
    const depth = window.history.length;
    // 「次の曲」 skips the missing 2nd song and replaces the history entry.
    await user.click(
      within(bar).getByRole('button', { name: '次の曲: 3 曲目「きらきら星」' }),
    );
    expect(window.location.hash).toBe('#/set/set-1/3');
    expect(window.history.length).toBe(depth);
    const third = await screen.findByRole('navigation', {
      name: 'セットリストの曲',
    });
    await waitFor(() => expect(third).toHaveTextContent('3 / 3 曲目'));
    expect(third).not.toHaveTextContent('テンポ');
    expect(within(third).queryByRole('button', { name: /^次の曲/ })).toBeNull();
    await user.click(
      within(third).getByRole('button', {
        name: '前の曲: 1 曲目「きらきら星」',
      }),
    );
    expect(window.location.hash).toBe('#/set/set-1/1');
  });

  it('makes a setlist on the PC, syncs it as a parent project and lists it in its tab', async () => {
    const { user, drive } = setup({ files: [SONG], sync: true });
    await user.click(await screen.findByRole('tab', { name: /^セットリスト/ }));
    await user.click(
      screen.getByRole('button', { name: 'セットリストを作る' }),
    );
    expect(
      await screen.findByRole('textbox', { name: 'セットリストの名前' }),
    ).toHaveValue('新しいセットリスト');
    await user.click(
      screen.getByRole('button', { name: 'きらきら星を加える' }),
    );
    expect(screen.getByTestId('set-row-0')).toHaveTextContent('きらきら星');
    await user.click(
      screen.getByRole('button', { name: /^1 曲目「きらきら星」を半音上げる/ }),
    );
    act(() => {
      ctrlS();
    });
    const exported = () =>
      drive
        .files()
        .find(
          (f) =>
            f.meta.appProperties?.songId === 'set-new-1' &&
            f.meta.name.endsWith('.bandset'),
        );
    await waitFor(() => expect(exported()).toBeDefined(), { timeout: 4000 });
    expect(exported()!.meta.name).toBe('新しいセットリスト.bandset');
    expect(exported()!.text).toContain(
      '{song: s1 | きらきら星 | transpose: 1}',
    );
    const projectFile = drive
      .files()
      .find((f) => f.meta.name === 'set-new-1.project.json')!;
    expect(
      JSON.parse(new TextDecoder().decode(drive.bytesOf(projectFile.meta.id)))
        .kind,
    ).toBe('parent');

    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    const row = await screen.findByTestId('set-row-set-new-1');
    expect(row).toHaveTextContent('新しいセットリスト');
    expect(row).toHaveTextContent('1 曲 ・ きらきら星');
    // Never among the songs.
    expect(screen.queryByTestId('song-row-set-new-1')).toBeNull();
    // Opened again: the song line stays (the draft was kept up to date).
    await user.click(
      within(row).getByRole('button', { name: '新しいセットリストを直す' }),
    );
    expect(await screen.findByTestId('set-row-0')).toHaveTextContent(
      'きらきら星',
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByTestId('set-row-0')).toHaveTextContent('きらきら星');
  });
  it('makes a setlist in the desktop app: a parent project in the folder, no 削除', async () => {
    const folder = fakeFolder();
    const desktop = fakeDesktop(core, folder, 'dme');
    await desktop.open('s1');
    await desktop.importText('s1', '{title: きらきら星}\n{key: C}\n');
    await desktop.adoptOwn('s1');
    await desktop.save('s1');
    await desktop.close('s1');
    const { user } = setup({ status: 'unconfigured', desktop });
    await user.click(await screen.findByRole('tab', { name: /^セットリスト/ }));
    await user.click(
      screen.getByRole('button', { name: 'セットリストを作る' }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'きらきら星を加える' }),
    );
    act(() => {
      ctrlS();
    });
    await waitFor(
      async () => {
        await desktop.open('set-new-1');
        expect(await desktop.viewText('set-new-1')).toContain(
          '{song: s1 | きらきら星}',
        );
      },
      { timeout: 4000 },
    );
    const files = folder.songs.get('set-new-1')!;
    expect(JSON.parse(new TextDecoder().decode(files.project)).kind).toBe(
      'parent',
    );

    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    // The list re-reads the folder.
    await waitFor(() =>
      expect(screen.getByTestId('set-row-set-new-1')).toHaveTextContent(
        '1 曲 ・ きらきら星',
      ),
    );
    const row = screen.getByTestId('set-row-set-new-1');
    expect(
      within(row).getByRole('button', { name: /を演奏する$/ }),
    ).toBeInTheDocument();
    // No trash in the desktop app's folder yet.
    expect(
      within(row).queryByRole('button', { name: /を削除する$/ }),
    ).toBeNull();
    expect(screen.queryByTestId('song-row-set-new-1')).toBeNull();

    // Opened again: the saved song line is there (no stale draft taken back).
    await user.click(
      within(row).getByRole('button', { name: '新しいセットリストを直す' }),
    );
    expect(await screen.findByTestId('set-row-0')).toHaveTextContent(
      'きらきら星',
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByTestId('set-row-0')).toHaveTextContent('きらきら星');
  });
});

describe('Root setlist export (#328)', () => {
  it('writes the setlist that is open, with the songs of this device', async () => {
    const desktop = fakeDesktop(core, fakeFolder(), 'dme');
    await desktop.open('s1');
    await desktop.importText('s1', '{title: きらきら星}\n{key: C}\n');
    await desktop.adoptOwn('s1');
    await desktop.save('s1');
    await desktop.close('s1');
    const exports = createFakeExports();
    const { user } = setup({
      status: 'unconfigured',
      desktop,
      engine: createFakeAudioEngine(),
      exports,
    });
    await user.click(await screen.findByRole('tab', { name: /^セットリスト/ }));
    await user.click(
      screen.getByRole('button', { name: 'セットリストを作る' }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'きらきら星を加える' }),
    );
    await user.click(screen.getByRole('button', { name: '音声で書き出す…' }));
    const dialog = await screen.findByRole('dialog', {
      name: 'セットリスト・アルバムを書き出す',
    });
    await user.click(
      await within(dialog).findByRole('button', { name: '1 曲を書き出す…' }),
    );
    await waitFor(() => expect(exports.setRequests).toHaveLength(1));
    expect(exports.setRequests[0]).toMatchObject({
      song: 'set-new-1',
      folder: '新しいセットリスト',
      songs: [{ song: 's1', number: 1, title: 'きらきら星', played: 'same' }],
    });
  });
});

describe('Root cross-song inbox (#198)', () => {
  /** Song s1's mainline written by this browser (`wme`), a member's proposal for it. */
  async function proposal(drive: ReturnType<typeof createFakeDriveClient>) {
    const folderId = await ensureSyncFolder(drive, 'folder');
    const mine = new DeviceSync({
      client: drive,
      core,
      folderId,
      songId: 's1',
      device: 'wme',
    });
    await mine.start({ text: SONG_TEXT, draft: false, base: null });
    await mine.save();
    await mine.dispose();
    const id = (name: string) =>
      drive.files().find((f) => f.meta.name === name)!.meta.id;
    const member = await core.openProject(
      'wm',
      drive.bytesOf(id('s1.project.json'))!,
    );
    await member.putFile('wme', drive.bytesOf(id('s1.wme.bin'))!);
    await member.pull();
    await member.importText(SONG_TEXT.replace('{key: C}', '{key: D}'));
    await member.sendBlocks(
      (await member.myProposals()).map((p) => p.id),
      1000,
    );
    drive.externalCreateBytes({
      folderId,
      name: 's1.wm.bin',
      bytes: (await member.save())!,
      appProperties: { songId: 's1', kind: 'device', device: 'wm' },
      owner: 'acct-2',
    });
    await member.dispose();
  }

  it('opens from the list, shows the proposal, and counts it on the list afterwards', async () => {
    const { user, drive } = setup({
      files: [SONG],
      sync: true,
      init: { [SYNC_DEVICE_KEY]: 'wme' },
    });
    await proposal(drive);
    await user.click(await screen.findByRole('button', { name: '受信箱' }));
    expect(window.location.hash).toBe('#/inbox');
    expect(
      await screen.findByRole(
        'region',
        { name: 'きらきら星への提案' },
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 曲を調べました/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '‹ 曲の一覧' }));
    expect(
      await screen.findByRole('button', { name: '受信箱（新しいもの 1 件）' }),
    ).toBeInTheDocument();
    // 「曲を開く」 goes to the song's editor.
    await user.click(screen.getByRole('button', { name: /受信箱/ }));
    await user.click(
      await screen.findByRole(
        'button',
        { name: '曲を開く ›' },
        { timeout: 3000 },
      ),
    );
    expect(window.location.hash).toBe('#/edit/s1');
  });

  it('adopts a proposal from the inbox without opening the editor (#200)', async () => {
    const { user, drive } = setup({
      files: [SONG],
      sync: true,
      init: { [SYNC_DEVICE_KEY]: 'wme' },
    });
    await proposal(drive);
    await user.click(await screen.findByRole('button', { name: '受信箱' }));
    const detail = await screen.findByRole(
      'region',
      { name: 'きらきら星への提案' },
      { timeout: 3000 },
    );
    await user.type(within(detail).getByRole('textbox'), 'いいね');
    await user.click(
      within(detail).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    expect(
      await screen.findByText(
        '「きらきら星」の 1 か所を本線に取り込みました。',
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    // The mainline went to the .bandsheet; the inbox, scanned again, is empty.
    expect(drive.files().find((f) => f.meta.id === 'f1')!.text).toBe(
      SONG_TEXT.replace('{key: C}', '{key: D}'),
    );
    expect(
      await screen.findByText(
        '届いている提案はありません。',
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    expect(window.location.hash).toBe('#/inbox');
  });

  it('does not decide a block sent again with another text after the scan (#200)', async () => {
    const { user, drive } = setup({
      files: [SONG],
      sync: true,
      init: { [SYNC_DEVICE_KEY]: 'wme' },
    });
    await proposal(drive);
    await user.click(await screen.findByRole('button', { name: '受信箱' }));
    const detail = await screen.findByRole(
      'region',
      { name: 'きらきら星への提案' },
      { timeout: 3000 },
    );
    // The member sends the same block again, now with another key.
    const file = (name: string) =>
      drive.files().find((f) => f.meta.name === name)!.meta.id;
    const member = await core.openProject(
      'wm',
      drive.bytesOf(file('s1.project.json'))!,
      drive.bytesOf(file('s1.wm.bin'))!,
    );
    await member.importText(SONG_TEXT.replace('{key: C}', '{key: E}'));
    await member.sendBlocks(
      (await member.myProposals()).map((p) => p.id),
      2000,
    );
    drive.externalUpdateBytes(file('s1.wm.bin'), (await member.save())!);
    await member.dispose();

    await user.click(
      within(detail).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    expect(
      await screen.findByText(
        /調べたあとに変わりました/,
        {},
        { timeout: 3000 },
      ),
    ).toBeVisible();
    expect(drive.files().find((f) => f.meta.id === 'f1')!.text).toBe(SONG_TEXT);
  });

  it('is not offered without device sync or on a tablet; #/inbox shows the list then', async () => {
    setup({ hash: '#/inbox', files: [SONG] });
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /受信箱/ })).toBeNull();
    cleanup();
    setup({ hash: '#/inbox', files: [SONG], sync: true, tablet: true });
    expect(await screen.findByText('きらきら星')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /受信箱/ })).toBeNull();
  });
});
