import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import type { SongEntry, SongStatus } from '../../lib/syncTypes';
import { folderRow } from '../../lib/sync/desktopFolder';
import { DeviceBand } from '../SyncSettings/DeviceBand';
import { SongList } from './SongList';

const NOW = new Date(2026, 9, 6, 15, 0);
const at = (m: number, d: number, h: number, min: number) =>
  new Date(2026, m - 1, d, h, min).toISOString();

const songs: SongEntry[] = [
  {
    songId: 's1',
    fileId: 'f1',
    title: 'きらきら星',
    summary: 'C ・ ♩=100 ・ 4/4',
    parts: 'コード譜・メロディ・ドラム',
    modifiedTime: at(10, 6, 14, 32),
    device: 'PC（自宅）',
  },
  {
    songId: 's2',
    fileId: 'f2',
    title: '週末ブルース',
    summary: 'A ・ ♩=92 ・ 12/8',
    parts: 'コード譜・ドラム',
    modifiedTime: at(10, 5, 21, 5),
    device: 'iPad',
  },
  {
    songId: 's3',
    fileId: 'f3',
    title: '新曲デモ A',
    summary: 'Em ・ ♩=128 ・ 4/4',
    parts: 'コード譜',
    modifiedTime: at(10, 3, 18, 20),
    device: 'PC（自宅）',
  },
  {
    songId: 's4',
    fileId: 'f4',
    title: 'シャッフル練習',
    summary: 'G ・ ♩=110 ・ 4/4',
    parts: 'ドラム',
    modifiedTime: at(9, 28, 10, 12),
    device: 'PC（自宅）',
  },
  {
    songId: 's5',
    fileId: 'f5',
    title: 'ライブ用 アレンジ',
    summary: 'D ・ ♩=96 ・ 3/4',
    parts: 'コード譜・メロディ',
    modifiedTime: at(9, 20, 23, 40),
    device: 'iPad',
  },
];
const statuses: Record<string, SongStatus> = {
  s1: 'dirty',
  s2: 'synced',
  s3: 'driveNewer',
  s4: 'synced',
  s5: 'synced',
};

const localSongs: SongEntry[] = [
  {
    songId: 'l1',
    title: '無題の曲',
    summary: 'C ・ ♩=100 ・ 4/4',
    parts: 'コード譜',
    modifiedTime: at(10, 6, 13, 0),
  },
  {
    songId: 'l2',
    title: '練習メモ',
    summary: '',
    parts: '',
    modifiedTime: at(10, 4, 9, 0),
  },
];

const meta = {
  title: 'Sync/SongList',
  component: SongList,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    songs,
    statuses,
    signedIn: true,
    accountName: 'Mr K5',
    now: NOW,
    onSignIn: fn(),
    onSignOut: fn(),
    onRefresh: fn(),
    onNew: fn(),
    onAddSample: fn(),
    onOpen: fn(),
    onOpenView: fn(),
    onRename: fn(),
    onDuplicate: fn(),
    onDelete: fn(),
  },
} satisfies Meta<typeof SongList>;

export default meta;
type Story = StoryObj<typeof meta>;

const titles = (c: ReturnType<typeof within>) =>
  c
    .getAllByRole('row')
    .slice(1)
    .map(
      (r: HTMLElement) =>
        within(r).getAllByRole('cell')[0].querySelector('div')!.textContent,
    );

export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByText('マイドライブ / band-sheets')).toBeVisible();
    expect(c.getByTestId('song-count')).toHaveTextContent(
      '5 曲 ・ 2 曲は未保存の変更あり',
    );
    // newest first by default
    expect(titles(c)).toEqual([
      'きらきら星',
      '週末ブルース',
      '新曲デモ A',
      'シャッフル練習',
      'ライブ用 アレンジ',
    ]);
    const row = within(c.getByTestId('song-row-s1'));
    expect(row.getByText('今日 14:32')).toBeVisible();
    expect(row.getByText('未保存の変更あり')).toBeVisible();
    expect(
      within(c.getByTestId('song-row-s2')).getByText('同期済み'),
    ).toBeVisible();
    expect(
      within(c.getByTestId('song-row-s3')).getByText('Drive が新しい'),
    ).toBeVisible();
    // #190: a song's 「開く」 opens the viewer; there is no second button.
    await userEvent.click(c.getByRole('button', { name: 'きらきら星を開く' }));
    expect(args.onOpenView).toHaveBeenCalledWith('s1');
    expect(args.onOpen).not.toHaveBeenCalled();
    expect(c.queryByRole('button', { name: /閲覧で開く/ })).toBeNull();
    await userEvent.click(c.getByRole('button', { name: '新しい曲' }));
    expect(args.onNew).toHaveBeenCalledTimes(1);
    await userEvent.click(c.getByRole('button', { name: 'サンプル曲を追加' }));
    expect(args.onAddSample).toHaveBeenCalledTimes(1);
    await userEvent.click(c.getByRole('button', { name: '最新の状態に更新' }));
    expect(args.onRefresh).toHaveBeenCalledTimes(1);
  },
};

/** The cross-song inbox's entry (#198): waiting proposals + new results. */
export const WithInbox: Story = {
  args: { inbox: { count: 3, onOpen: fn() } },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '受信箱（新しいもの 3 件）' }),
    );
    expect(args.inbox?.onOpen).toHaveBeenCalledTimes(1);
  },
};

export const Empty: Story = {
  args: { songs: [], statuses: {} },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByText('まだ曲がありません')).toBeVisible();
    expect(c.getByTestId('song-count')).toHaveTextContent('0 曲');
    expect(c.queryByRole('table')).not.toBeInTheDocument();
    await userEvent.click(c.getByRole('button', { name: '新しい曲を作る' }));
    expect(args.onNew).toHaveBeenCalledTimes(1);
    // The sample button stays in the toolbar of an empty list.
    await userEvent.click(c.getByRole('button', { name: 'サンプル曲を追加' }));
    expect(args.onAddSample).toHaveBeenCalledTimes(1);
  },
};

/** Without `onAddSample` the button is not shown. */
export const NoSampleButton: Story = {
  args: { onAddSample: undefined },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(
      c.queryByRole('button', { name: 'サンプル曲を追加' }),
    ).not.toBeInTheDocument();
  },
};

export const Offline: Story = {
  args: {
    connection: {
      kind: 'offline',
      listedAt: at(10, 6, 14, 40),
      onRetry: fn(),
    },
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    const banner = c.getByTestId('connection-banner');
    expect(banner).toHaveAttribute('data-kind', 'offline');
    // banner sits between the top bar and the list
    const header = canvasElement.querySelector('header')!;
    const main = canvasElement.querySelector('main')!;
    expect(
      header.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      banner.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(c.getAllByRole('row')).toHaveLength(6);
    await userEvent.click(c.getByRole('button', { name: 'もう一度つなぐ' }));
    expect(args.connection?.onRetry).toHaveBeenCalledTimes(1);
  },
};

export const SignedOutWithLocalSongs: Story = {
  args: {
    signedIn: false,
    songs: localSongs,
    statuses: { l1: 'localOnly', l2: 'localOnly' },
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByText('この端末の曲')).toBeVisible();
    expect(c.getByTestId('signed-out-note')).toBeVisible();
    expect(c.queryByRole('button', { name: '最新の状態に更新' })).toBeNull();
    expect(c.getAllByText('この端末だけ')).toHaveLength(2);
    expect(c.getByTestId('song-row-l1')).toHaveAttribute(
      'data-status',
      'localOnly',
    );
    await userEvent.click(c.getByRole('button', { name: 'ログイン' }));
    expect(args.onSignIn).toHaveBeenCalledTimes(1);
  },
};

export const SignedOutEmpty: Story = {
  args: { signedIn: false, songs: [], statuses: {} },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByText(/この端末に保存されます/)).toBeVisible();
  },
};

export const MenuDuplicate: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: 'シャッフル練習のその他の操作' }),
    );
    const menu = within(
      await c.findByRole('dialog', { name: 'シャッフル練習の操作' }),
    );
    await userEvent.click(menu.getByRole('button', { name: '複製する' }));
    expect(args.onDuplicate).toHaveBeenCalledWith('s4');
    await waitFor(() => expect(c.queryByRole('dialog')).toBeNull());
  },
};

export const MenuRename: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '週末ブルースのその他の操作' }),
    );
    await userEvent.click(
      within(await c.findByRole('dialog')).getByRole('button', {
        name: '名前を変える',
      }),
    );
    const body = within(document.body);
    const input = await body.findByLabelText('曲名');
    expect(input).toHaveValue('週末ブルース');
    await userEvent.clear(input);
    await userEvent.type(input, '週末ブルース 改');
    await userEvent.click(body.getByRole('button', { name: '変更する' }));
    expect(args.onRename).toHaveBeenCalledWith('s2', '週末ブルース 改');
  },
};

export const MenuDeleteConfirm: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '新曲デモ Aのその他の操作' }),
    );
    await userEvent.click(
      within(await c.findByRole('dialog')).getByRole('button', {
        name: '削除する…',
      }),
    );
    const body = within(document.body);
    expect(
      await body.findByText('「新曲デモ A」を削除しますか？'),
    ).toBeVisible();
    expect(body.getByText(/Drive のゴミ箱に移します/)).toBeVisible();
    // cancel first: nothing deleted
    await userEvent.click(body.getByRole('button', { name: 'キャンセル' }));
    expect(args.onDelete).not.toHaveBeenCalled();
    await userEvent.click(
      c.getByRole('button', { name: '新曲デモ Aのその他の操作' }),
    );
    await userEvent.click(
      within(await c.findByRole('dialog')).getByRole('button', {
        name: '削除する…',
      }),
    );
    await userEvent.click(
      await body.findByRole('button', { name: '削除する' }),
    );
    expect(args.onDelete).toHaveBeenCalledWith('s3');
  },
};

export const UnsavedSongCannotBeRenamed: Story = {
  args: {
    signedIn: true,
    songs: [...songs, localSongs[0]],
    statuses: { ...statuses, l1: 'localOnly' },
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '無題の曲のその他の操作' }),
    );
    const menu = within(await c.findByRole('dialog'));
    expect(menu.getByRole('button', { name: '名前を変える' })).toBeDisabled();
    expect(menu.getByText(/未保存の曲は名前を変えられません/)).toBeVisible();
    expect(menu.getByRole('button', { name: '複製する' })).toBeEnabled();
    expect(args.onRename).not.toHaveBeenCalled();
    // deleting a local-only song says so
    await userEvent.click(menu.getByRole('button', { name: '削除する…' }));
    expect(
      await within(document.body).findByText(/この端末の曲と下書きを消します/),
    ).toBeVisible();
  },
};

/** dirty / driveNewer songs: rename is off (it would rename the Drive text, not the draft). */
export const DirtySongCannotBeRenamed: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    for (const title of ['きらきら星', '新曲デモ A']) {
      await userEvent.click(
        c.getByRole('button', { name: `${title}のその他の操作` }),
      );
      const menu = within(await c.findByRole('dialog'));
      expect(menu.getByRole('button', { name: '名前を変える' })).toBeDisabled();
      expect(
        menu.getByText(
          /未保存の変更があるときは、編集画面で曲名を変えてください/,
        ),
      ).toBeVisible();
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(c.queryByRole('dialog')).toBeNull());
    }
  },
};

/** The caller's `canRename` (library.canRename) decides, not the status chip. */
export const CanRenameFromCaller: Story = {
  args: { canRename: (id: string) => id !== 's2' && id !== 's1' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '週末ブルースのその他の操作' }),
    );
    let menu = within(await c.findByRole('dialog'));
    expect(menu.getByRole('button', { name: '名前を変える' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(c.queryByRole('dialog')).toBeNull());
    await userEvent.click(
      c.getByRole('button', { name: 'シャッフル練習のその他の操作' }),
    );
    menu = within(await c.findByRole('dialog'));
    expect(menu.getByRole('button', { name: '名前を変える' })).toBeEnabled();
  },
};

export const SearchAndSort: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const sort = c.getByTestId('sort-toggle');
    expect(sort).toHaveTextContent('並び順: 更新が新しい順');
    await userEvent.click(sort);
    expect(sort).toHaveTextContent('並び順: 曲名順');
    // Intl.Collator('ja'): kana before latin/kanji handled by songIndex
    const sorted = titles(c);
    expect(sorted).toHaveLength(5);
    expect(sorted.indexOf('きらきら星')).toBeLessThan(
      sorted.indexOf('シャッフル練習'),
    );
    await userEvent.click(sort);
    expect(titles(c)[0]).toBe('きらきら星');

    const search = c.getByRole('searchbox', { name: '曲を検索' });
    // katakana query matches hiragana title
    await userEvent.type(search, 'キラキラ');
    expect(titles(c)).toEqual(['きらきら星']);
    expect(c.getByTestId('song-count')).toHaveTextContent(
      '1 曲が見つかりました（全 5 曲）',
    );
    await userEvent.clear(search);
    await userEvent.type(search, 'zzz');
    expect(c.getByTestId('song-list-no-match')).toBeVisible();
    expect(c.getByText('「zzz」に合う曲がありません')).toBeVisible();
    await userEvent.click(c.getByRole('button', { name: '検索をやめる' }));
    expect(c.getAllByRole('row')).toHaveLength(6);
  },
};

export const OrderChangeCallback: Story = {
  args: { onOrderChange: fn() },
  play: async ({ canvasElement, args }) => {
    await userEvent.click(within(canvasElement).getByTestId('sort-toggle'));
    expect(args.onOrderChange).toHaveBeenCalledWith('title');
  },
};

export const Unconfigured: Story = {
  args: {
    signedIn: false,
    configured: false,
    songs: localSongs,
    statuses: { l1: 'localOnly', l2: 'localOnly' },
    connection: { kind: 'unconfigured' },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('connection-banner')).toHaveAttribute(
      'data-kind',
      'unconfigured',
    );
    expect(c.getByTestId('account-menu')).toHaveTextContent('Drive 未設定');
  },
};

/** The desktop app without a sync folder (#156): no sign-in, a note instead. */
export const DesktopNoFolder: Story = {
  args: {
    signedIn: false,
    statuses: {},
    desktopFolder: { root: null, onOpenSettings: fn() },
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.queryByTestId('account-menu')).toBeNull();
    expect(c.queryByTestId('signed-out-note')).toBeNull();
    await userEvent.click(
      c.getByRole('button', { name: '同期フォルダを選ぶ' }),
    );
    expect(args.desktopFolder!.onOpenSettings).toHaveBeenCalledTimes(1);
  },
};

/** The desktop app with a sync folder: saved songs say 「保存済み」. */
export const DesktopFolder: Story = {
  args: {
    signedIn: false,
    desktopFolder: { root: 'G:\\マイドライブ\\ICE', onOpenSettings: fn() },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('song-list-location')).toHaveTextContent(
      'G:\\マイドライブ\\ICE',
    );
    expect(c.getAllByText('保存済み').length).toBeGreaterThan(0);
    expect(c.queryByText('同期済み')).toBeNull();
    expect(c.getByRole('button', { name: '同期・端末' })).toBeVisible();
  },
};

/** The desktop columns and the unregistered-device band (#156 C2). */
export const DesktopColumns: Story = {
  args: {
    signedIn: false,
    desktopFolder: {
      root: 'G:\\マイドライブ\\ICE',
      onOpenSettings: fn(),
      band: (
        <DeviceBand
          kind="unregistered"
          devices={[
            {
              device: 'dw',
              code: 'D-9WQ1-HC',
              name: '仕事部屋のPC',
              owner: 'MrK',
            },
          ]}
          onRegister={fn()}
          onLater={fn()}
        />
      ),
      rowOf: (id, st) =>
        folderRow(
          id === 's2'
            ? undefined
            : {
                isMainline: id !== 's3',
                conflicts: id === 's1' ? 1 : 0,
                proposals: id === 's1' ? 2 : 0,
                sketch: false,
                hasNewerMainline: false,
                mainlineWriters: [
                  { writer: 'da.main', person: 'p1', founder: true },
                  { writer: 'db.main', person: 'p1', founder: false },
                ],
              },
          st,
          { device: 'da', person: 'p1', owner: 'MrK' },
          null,
        ),
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(
      c.getByRole('columnheader', { name: 'この端末の立場' }),
    ).toBeVisible();
    const first = c.getByTestId('song-row-s1');
    expect(first).toHaveTextContent('案A/案B 1');
    expect(first).toHaveTextContent('提案 2');
    expect(first).toHaveTextContent('MrK（2台）');
    expect(c.getByTestId('device-band-unregistered')).toBeVisible();
  },
};

/** Rough sketches (#175) in their own tab (#180). */
export const Sketches: Story = {
  args: {
    songs: [
      ...songs.slice(0, 2),
      {
        songId: 'k1',
        fileId: 'fk1',
        title: 'サビのコード進行メモ',
        summary: '',
        parts: 'コード譜',
        modifiedTime: at(10, 6, 9, 30),
        device: 'PC（自宅）',
        sketch: true,
      },
      {
        songId: 'k2',
        title: '無題のスケッチ',
        summary: '',
        parts: '',
        modifiedTime: at(10, 5, 23, 5),
        sketch: true,
      },
    ],
    statuses: { s1: 'dirty', s2: 'synced', k2: 'localOnly' },
    sketches: { onNew: fn(), onPromote: fn(), onDecline: fn() },
    onTabChange: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('song-count')).toHaveTextContent('2 曲');
    expect(c.getByRole('tab', { name: '曲 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(c.queryByTestId('song-row-k1')).toBeNull();
    expect(c.getByTestId('sketch-list')).not.toBeVisible();
    await userEvent.click(c.getByRole('tab', { name: 'スケッチ 2' }));
    expect(args.onTabChange).toHaveBeenCalledWith('sketches');
    const list = c.getByTestId('sketch-list');
    expect(list).toBeVisible();
    expect(c.getByRole('heading', { name: 'スケッチ' })).toBeVisible();
    for (const name of ['鼻歌で残す', '歌詞を書く', 'コード進行を書く'])
      expect(c.getByRole('button', { name })).toBeVisible();
    expect(c.queryByRole('button', { name: '新しい曲' })).toBeNull();
    await userEvent.type(
      c.getByRole('searchbox', { name: 'スケッチを検索' }),
      'サビ',
    );
    expect(c.getByTestId('sketch-count')).toHaveTextContent(
      '1 件が見つかりました（全 2 件）',
    );
    await userEvent.clear(c.getByRole('searchbox', { name: 'スケッチを検索' }));
    await userEvent.click(
      within(list).getByRole('button', {
        name: 'サビのコード進行メモを曲にする',
      }),
    );
    expect(args.sketches?.onPromote).toHaveBeenCalledWith('k1');
    await userEvent.click(
      within(list).getByRole('button', { name: '無題のスケッチを見送る' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await body.findByRole('dialog', {
      name: 'このスケッチを見送りますか？',
    });
    expect(dialog).toHaveTextContent('元に戻せません');
    await userEvent.click(
      within(dialog).getByRole('button', { name: '見送る' }),
    );
    await waitFor(() =>
      expect(args.sketches?.onDecline).toHaveBeenCalledWith('k2'),
    );
  },
};

/** The sketch tab (#180) with no sketch yet: the three entries (#205) and a hint. */
export const SketchTabEmpty: Story = {
  args: {
    songs: songs.slice(0, 2),
    sketches: { onNew: fn(), onPromote: fn() },
    tab: 'sketches',
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByRole('tab', { name: 'スケッチ 0' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(c.getByTestId('sketch-list-empty')).toBeVisible();
    const lyrics = c.getByRole('button', { name: '歌詞を書く' });
    expect(lyrics).toHaveAccessibleDescription(/歌詞の欄が開きます/);
    await userEvent.click(lyrics);
    expect(args.sketches?.onNew).toHaveBeenCalledWith('lyrics');
    await userEvent.click(c.getByRole('button', { name: '鼻歌で残す' }));
    expect(args.sketches?.onNew).toHaveBeenCalledWith('hum');
    await userEvent.click(c.getByRole('button', { name: 'コード進行を書く' }));
    expect(args.sketches?.onNew).toHaveBeenCalledWith('chords');
  },
};

/** The setlist tab (#178): name, 用途, the songs in one line, 直す / 削除. */
export const SetTab: Story = {
  args: {
    songs: [
      ...songs.slice(0, 3),
      {
        songId: 'set-1',
        fileId: 'fs1',
        title: '2027 春ライブ',
        summary: 'セットリスト ・ 5 曲',
        parts:
          'きらきら星、週末ブルース、新曲デモ A、きらきら星、ライブ用 アレンジ',
        modifiedTime: at(10, 6, 11, 20),
      },
      {
        songId: 'set-2',
        fileId: 'fs2',
        title: '金曜の練習',
        summary: '練習セット ・ 2 曲',
        parts: 'シャッフル練習、週末ブルース',
        modifiedTime: at(10, 2, 21, 0),
      },
    ],
    statuses: { s1: 'synced', s2: 'synced', s3: 'synced' },
    sets: { onNew: fn(), onPlay: fn(), onDelete: fn() },
    sketches: { onNew: fn(), onPromote: fn() },
    tab: 'sets',
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByRole('tab', { name: 'セットリスト 2' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(c.getByRole('tab', { name: '曲 3' })).toBeInTheDocument();
    expect(c.getByTestId('set-row-set-1')).toHaveTextContent(
      '5 曲 ・ きらきら星',
    );
    await userEvent.click(
      c.getByRole('button', { name: '2027 春ライブを演奏する' }),
    );
    expect(args.sets?.onPlay).toHaveBeenCalledWith('set-1');
    await userEvent.type(
      c.getByRole('searchbox', { name: 'セットリストを検索' }),
      'シャッフル',
    );
    expect(c.getByTestId('set-count')).toHaveTextContent(
      '1 件が見つかりました（全 2 件）',
    );
    expect(c.queryByTestId('set-row-set-1')).toBeNull();
    await userEvent.click(
      c.getByRole('button', { name: '金曜の練習を削除する' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await body.findByRole('dialog', {
      name: '「金曜の練習」を削除しますか？',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: '削除する' }),
    );
    await waitFor(() =>
      expect(args.sets?.onDelete).toHaveBeenCalledWith('set-2'),
    );
    await userEvent.clear(
      c.getByRole('searchbox', { name: 'セットリストを検索' }),
    );
  },
};
