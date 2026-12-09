import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import type { SongEntry } from '../../lib/syncTypes';
import { SetView } from './SetView';

const songs: SongEntry[] = [
  ['s1', '夜明けのうた', 'G ・ ♩=120 ・ 4/4'],
  ['s2', '帰り道', 'Bb ・ ♩=96 ・ 4/4'],
  ['s3', 'きらきら星', 'C ・ ♩=100 ・ 4/4'],
].map(([songId, title, summary]) => ({ songId, title, summary, parts: '' }));

const TEXT = [
  '{title: 2027 春ライブ}',
  '{kind: setlist}',
  '{song: s1 | 夜明けのうた | next: attacca}',
  '{song: s2 | 帰り道 | transpose: -2 | tempo: 90 | next: gap 8s | memo: 前に MC}',
  '{song: gone | 古い夜明け}',
  '{song: s3 | きらきら星 | transpose: 1 | next: count 4}',
  '{song: s1 | 夜明けのうた | memo: アンコール}',
  '',
].join('\n');

const meta = {
  title: 'Setlist/SetView',
  component: SetView,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <div style={{ width: 1194, height: 834 }}>
        <Story />
      </div>
    ),
  ],
  args: { text: TEXT, songs, onBack: fn(), onPlay: fn() },
} satisfies Meta<typeof SetView>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The tablet's setlist (board 4): settings in words, a missing song, 「この曲から」. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('set-song-0')).toHaveTextContent(
      'キー G ・ テンポ 120 ・ 次はすぐ続ける',
    );
    expect(c.getByTestId('set-song-1')).toHaveTextContent(
      'キー B♭ → A♭ ・ テンポ 90（曲は 96） ・ 次は 8 秒あける ・ メモ: 前に MC',
    );
    expect(c.getByTestId('set-song-2')).toHaveTextContent('演奏では飛ばします');
    expect(c.getByTestId('set-song-4')).toHaveTextContent('最後の曲');
    await userEvent.click(
      c.getByRole('button', { name: '4 曲目「きらきら星」から演奏する' }),
    );
    expect(args.onPlay).toHaveBeenCalledWith(4);
    await userEvent.click(c.getByRole('button', { name: '▶ 演奏を始める' }));
    expect(args.onPlay).toHaveBeenLastCalledWith(1);
  },
};
