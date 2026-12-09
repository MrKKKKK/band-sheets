import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { parseBandset } from '../../lib/bandset';
import { setPlayContext } from '../../lib/setPlay';
import { SetBar } from './SetBar';

const TEXT = [
  '{title: 1st アルバム}',
  '{kind: album}',
  '{song: a | 帰り道}',
  '{song: b | 聖者の行進}',
  '{song: c | 夜明けのうた | transpose: -2}',
  '{song: gone | 古い夜明け}',
  '{song: d | きらきら星}',
  '{song: e | 雨のあと | transpose: 1}',
  '',
].join('\n');

const SONGS = [
  { songId: 'a', title: '帰り道', summary: 'Bb', parts: '' },
  { songId: 'b', title: '聖者の行進', summary: 'F', parts: '' },
  { songId: 'c', title: '夜明けのうた', summary: 'G ・ ♩=96', parts: '' },
  { songId: 'd', title: 'きらきら星', summary: 'C', parts: '' },
  { songId: 'e', title: '雨のあと', summary: 'E', parts: '' },
];

const set = setPlayContext(parseBandset(TEXT), SONGS, 3)!;

const meta = {
  title: 'Viewer/SetBar',
  component: SetBar,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    set,
    chips: ['移調 −2 ・ キー F（アルバム）'],
    onGo: fn(),
  },
  decorators: [
    (Story) => (
      <div style={{ width: 1194, height: 600 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SetBar>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The 3rd song of an album: 前 / where / 次; the next skips nothing here. */
export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByRole('navigation', { name: 'アルバムの曲' })).toBeVisible();
    await userEvent.click(
      c.getByRole('button', { name: '次の曲: 5 曲目「きらきら星」' }),
    );
    expect(args.onGo).toHaveBeenLastCalledWith(5);
  },
};

/** The jump list (board 8): the current song marked, missing ones off. */
export const JumpList: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: /3 \/ 6 曲目/ }));
    const list = await c.findByRole('dialog', { name: '曲へ飛ぶ' });
    expect(list).toHaveTextContent('移調・テンポはこのアルバムの設定');
    expect(within(list).getByTestId('set-jump-3')).toHaveTextContent(
      'いま ・ F（−2）',
    );
    expect(within(list).getByTestId('set-jump-4')).toBeDisabled();
    expect(within(list).getByTestId('set-jump-6')).toHaveTextContent('F（+1）');
    await userEvent.click(within(list).getByTestId('set-jump-1'));
    expect(args.onGo).toHaveBeenLastCalledWith(1);
    expect(c.queryByRole('dialog')).toBeNull();
  },
};

/** The first song: no 「前の曲」. */
export const First: Story = {
  args: { set: setPlayContext(parseBandset(TEXT), SONGS, 1)!, chips: [] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.queryByRole('button', { name: /^前の曲/ })).toBeNull();
  },
};
