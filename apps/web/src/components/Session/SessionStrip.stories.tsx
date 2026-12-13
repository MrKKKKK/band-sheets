import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { SessionStrip } from './SessionStrip';

const meta = {
  title: 'Desktop/Session/SessionStrip',
  component: SessionStrip,
  decorators: [
    (Story) => (
      <div style={{ width: 900 }}>
        <Story />
      </div>
    ),
  ],
  args: {
    sections: [
      { label: 'Intro', firstBar: 1, bars: 4, startTick: 0 },
      { label: 'A', firstBar: 5, bars: 8, startTick: 15360 },
      { label: 'B', firstBar: 13, bars: 8, startTick: 46080 },
      { label: 'サビ', firstBar: 21, bars: 8, startTick: 76800 },
      { label: '', firstBar: 29, bars: 4, startTick: 107520 },
    ],
    current: 3,
    progress: 0.58,
    onSeek: fn(),
  },
} satisfies Meta<typeof SessionStrip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(
      c.getByRole('button', { name: '「サビ」から' }),
    ).toHaveAttribute('aria-current', 'true');
    await expect(c.getByRole('progressbar')).toHaveAttribute(
      'aria-valuenow',
      '58',
    );
    await userEvent.click(c.getByRole('button', { name: '「B」から' }));
    await expect(args.onSeek).toHaveBeenCalledWith(args.sections[2]);
  },
};
