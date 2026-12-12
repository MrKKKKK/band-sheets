import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { InboxScreen } from './InboxScreen';
import { INBOX_SCAN, INBOX_SONGS, inboxState } from './inboxFixtures';

/** The cross-song inbox (#198) over a fixed scan (nothing is read). */
const meta = {
  title: 'Sync/InboxScreen',
  component: InboxScreen,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    songs: INBOX_SONGS,
    state: inboxState(),
    onBack: fn(),
    onOpenSong: fn(),
  },
} satisfies Meta<typeof InboxScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Proposals: Story = {};

export const SentByMe: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('tab', { name: '自分が送った提案（新着 2）' }),
    );
    await expect(c.getByText('返事待ち')).toBeVisible();
  },
};

export const Scanning: Story = {
  args: { state: inboxState({ progress: { done: 3, total: 12 } }) },
};

export const Nothing: Story = {
  args: {
    state: inboxState({
      scan: {
        ...INBOX_SCAN,
        songs: INBOX_SCAN.songs.map((s) => ({
          ...s,
          inbox: [],
          waiting: [],
          results: [],
        })),
      },
    }),
  },
};
