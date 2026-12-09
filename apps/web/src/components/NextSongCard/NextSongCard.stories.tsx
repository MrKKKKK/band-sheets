import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { NextSongCard } from './NextSongCard';

const meta = {
  title: 'Viewer/NextSongCard',
  component: NextSongCard,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    finished: '帰り道',
    next: { at: 4, title: 'きらきら星' },
    skipped: '3 曲目「古い夜明け」は見つからないので飛ばします。',
    secondsLeft: 5,
    gapSeconds: 8,
    onStart: fn(),
    onStop: fn(),
  },
  decorators: [
    (Story) => (
      <div style={{ position: 'relative', width: 1194, height: 834 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NextSongCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 「8 秒あける」 counting down (board 6). */
export const Countdown: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(
      c.getByRole('heading', { name: '次は 4 曲目「きらきら星」' }),
    ).toBeVisible();
    expect(c.getByTestId('next-song-seconds')).toHaveTextContent('5');
    expect(c.getByRole('button', { name: '今すぐ始める' })).toHaveFocus();
    await userEvent.click(c.getByRole('button', { name: 'ここで止める' }));
    expect(args.onStop).toHaveBeenCalled();
  },
};

/** 止まって待つ: no countdown. */
export const Waiting: Story = {
  args: { secondsLeft: null, gapSeconds: null, skipped: '' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.queryByTestId('next-song-seconds')).toBeNull();
    expect(c.getByText('「今すぐ始める」で次の曲へ進みます。')).toBeVisible();
  },
};
