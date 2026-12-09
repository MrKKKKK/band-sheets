import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { parseBandset } from '../../lib/bandset';
import type { SongEntry } from '../../lib/syncTypes';
import { Button } from '../Button/Button';
import { SetlistEditor } from './SetlistEditor';

const NOW = new Date(2026, 11, 9, 15, 0);
const at = (d: number, h: number) => new Date(2026, 11, d, h, 0).toISOString();

const TITLES = [
  ['夜明けのうた', 'G ・ ♩=120 ・ 4/4'],
  ['帰り道', 'Bb ・ ♩=96 ・ 4/4'],
  ['きらきら星', 'C ・ ♩=100 ・ 4/4'],
  ['聖者の行進', 'F ・ ♩=110 ・ 4/4'],
  ['坂の上', 'D ・ ♩=88 ・ 3/4'],
  ['冬の朝', 'Em ・ ♩=72 ・ 4/4'],
  ['港まで', 'A ・ ♩=104 ・ 4/4'],
  ['夜行列車', 'E ・ ♩=140 ・ 4/4'],
  ['ひとりごと', 'Am ・ ♩=80 ・ 6/8'],
  ['ラストナンバー', 'C ・ ♩=150 ・ 4/4'],
  ['雨のあと', 'Dm ・ ♩=90 ・ 4/4'],
  ['新曲（仮）', ''],
] as const;

const songs: SongEntry[] = TITLES.map(([title, summary], i) => ({
  songId: `s${i + 1}`,
  fileId: `f${i + 1}`,
  title,
  summary,
  parts: 'コード譜',
  modifiedTime: at(9 - (i % 9), 10 + i),
}));

const SET = [
  '{title: 2027 春ライブ}',
  '{kind: setlist}',
  '',
  '{song: s1 | 夜明けのうた}',
  '{song: s2 | 帰り道 | transpose: -2 | tempo: 90 | next: gap 8s | memo: 前に MC}',
  '{song: gone | 古い夜明け}',
  '{song: s3 | きらきら星 | transpose: 1 | next: count 4}',
  '{song: s1 | 夜明けのうた | memo: アンコール}',
  '',
].join('\n');

const meta = {
  title: 'Setlist/SetlistEditor',
  component: SetlistEditor,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    initialText: SET,
    songs,
    now: NOW,
    onTextChange: fn(),
    headerStart: <Button variant="ghost">‹ 曲の一覧</Button>,
    headerEnd: <span>11:20 に保存</span>,
  },
} satisfies Meta<typeof SetlistEditor>;

export default meta;
type Story = StoryObj<typeof meta>;

const lastText = (f: unknown) => {
  const calls = (f as { mock: { calls: string[][] } }).mock.calls;
  return calls[calls.length - 1][0];
};

/** Five songs, one of them missing, one twice; transpose shows the key it becomes. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('set-row-1')).toHaveTextContent('B♭ → A♭');
    expect(c.getByTestId('set-row-1')).toHaveTextContent('メモ: 前に MC');
    expect(c.getByTestId('set-row-2')).toHaveTextContent('見つかりません');
    expect(c.getByTestId('set-row-4')).toHaveTextContent('（2 回目）');
    expect(c.getByTestId('set-row-4')).toHaveTextContent('最後の曲');

    await userEvent.click(
      c.getByRole('button', { name: /^1 曲目「夜明けのうた」を半音下げる/ }),
    );
    // The row stays: the focus is still on the button, a second step works.
    const down = c.getByRole('button', {
      name: /^1 曲目「夜明けのうた」を半音下げる/,
    });
    expect(down).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(parseBandset(lastText(args.onTextChange)).songs[0].transpose).toBe(
      -2,
    );
    await userEvent.click(
      c.getByRole('button', { name: /^1 曲目「夜明けのうた」を半音上げる/ }),
    );
    expect(parseBandset(lastText(args.onTextChange)).songs[0].transpose).toBe(
      -1,
    );

    await userEvent.click(
      c.getByRole('button', { name: '4 曲目「きらきら星」を上へ' }),
    );
    expect(
      parseBandset(lastText(args.onTextChange)).songs.map((s) => s.song),
    ).toEqual(['s1', 's2', 's3', 'gone', 's1']);
    await waitFor(() =>
      expect(
        c.getByRole('button', { name: '3 曲目「きらきら星」を上へ' }),
      ).toHaveFocus(),
    );

    await userEvent.selectOptions(
      c.getByRole('combobox', { name: '1 曲目「夜明けのうた」から次の曲へ' }),
      'attacca',
    );
    expect(parseBandset(lastText(args.onTextChange)).songs[0].next).toEqual({
      kind: 'attacca',
    });
    expect(
      c.getByRole('combobox', { name: '1 曲目「夜明けのうた」から次の曲へ' }),
    ).toHaveFocus();

    const tempo = c.getByRole('textbox', {
      name: '1 曲目「夜明けのうた」のテンポ',
    });
    await userEvent.type(tempo, '126{Enter}');
    expect(parseBandset(lastText(args.onTextChange)).songs[0].tempo).toBe(126);

    await userEvent.click(
      c.getByRole('button', { name: '1 曲目のメモを書く' }),
    );
    await userEvent.type(
      c.getByRole('textbox', { name: '1 曲目のメモ' }),
      '1 曲目{Enter}',
    );
    expect(parseBandset(lastText(args.onTextChange)).songs[0].memo).toBe(
      '1 曲目',
    );

    await userEvent.click(
      c.getByRole('button', { name: '4 曲目「古い夜明け」を外す' }),
    );
    expect(parseBandset(lastText(args.onTextChange)).songs).toHaveLength(4);
    expect(c.getByRole('status')).toHaveTextContent(
      '「古い夜明け」を外しました',
    );
  },
};

/** 「曲を加える」: the 10 recent songs, every song, a search, Enter. */
export const AddSongs: Story = {
  args: { initialText: '{title: 練習}\n{kind: practice}\n' },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('setlist-empty')).toBeVisible();
    const list = () => within(c.getByTestId('add-song-list'));
    expect(list().getAllByRole('listitem')).toHaveLength(10);
    await userEvent.click(
      c.getByRole('button', { name: 'すべての曲を見る（12 曲）' }),
    );
    expect(list().getAllByRole('listitem')).toHaveLength(12);
    await userEvent.click(
      list().getByRole('button', { name: '坂の上を加える' }),
    );
    expect(c.getByTestId('set-row-0')).toHaveTextContent('坂の上');
    expect(list().getAllByRole('listitem')[0]).toBeVisible();
    const search = c.getByRole('searchbox', { name: '曲名で検索' });
    await userEvent.type(search, '列車');
    expect(c.getByText('1 曲が見つかりました')).toBeVisible();
    await userEvent.keyboard('{Enter}');
    expect(c.getByTestId('set-row-1')).toHaveTextContent('夜行列車');
    expect(
      parseBandset(lastText(args.onTextChange)).songs.map((s) => s.title),
    ).toEqual(['坂の上', '夜行列車']);
    expect(c.getByRole('status')).toHaveTextContent(
      '「夜行列車」を 2 曲目に加えました',
    );
  },
};

/** A long album: the table scrolls inside, the panel stays. */
export const LongAlbum: Story = {
  args: {
    initialText:
      '{title: 1st アルバム}\n{kind: album}\n\n' +
      songs.map((s) => `{song: ${s.songId} | ${s.title}}`).join('\n') +
      '\n',
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByRole('combobox', { name: '用途' })).toHaveValue('album');
    expect(c.getByText(/^12 曲/)).toBeVisible();
  },
};

/** A hand-written kind the list does not know reads as a setlist. */
export const UnknownKind: Story = {
  args: { initialText: '{title: ツアー}\n{kind: tour}\n' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByRole('combobox', { name: '用途' })).toHaveValue('setlist');
  },
};
