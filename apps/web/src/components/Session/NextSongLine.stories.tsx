import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { NextSongLine } from './NextSongLine';

const meta = {
  title: 'Workspace/NextSongLine',
  component: NextSongLine,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    next: '次：夜明けのうた（キー B♭ → A♭）',
    pedal: 'ペダル・MIDI：CC 64 · ch1＝次の曲',
  },
  decorators: [
    (Story) => (
      <div style={{ display: 'grid', height: '2rem', width: 720 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NextSongLine>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The gap before the next song (#240). */
export const Waiting: Story = {
  args: {
    waiting: '「夜明けのうた」が 5 秒後に始まります',
    onStart: fn(),
    onStop: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: '今すぐ始める' }));
    await expect(args.onStart).toHaveBeenCalledOnce();
    await userEvent.click(c.getByRole('button', { name: 'ここで止める' }));
    await expect(args.onStop).toHaveBeenCalledOnce();
    const line = c.getByTestId('next-song-line');
    await expect(line.scrollHeight).toBeLessThanOrEqual(line.clientHeight);
  },
};

/** The clicks before the next song. */
export const Counting: Story = {
  args: { waiting: 'カウント：あと 3 拍', onStop: fn() },
};

/** 「すぐ続ける」 that could not be loaded in time: a short break (#240). */
export const NotGapless: Story = {
  args: { note: '短い間を空けて始めます' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const line = c.getByTestId('next-song-line');
    await expect(line).toHaveTextContent('短い間を空けて始めます');
    await expect(line.scrollHeight).toBeLessThanOrEqual(line.clientHeight);
  },
};
