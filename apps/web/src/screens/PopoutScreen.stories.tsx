import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { PopoutScreen } from './PopoutScreen';
import { saintsSampleText } from '../lib/saintsSample';
import { createFakeChannels, createFakePopout } from '../lib/popout/fakePopout';
import { hostChannel, type PopoutTransport } from '../lib/popout/popout';
import { createMemoryStorage } from '../lib/storage';

const TRANSPORT: PopoutTransport = {
  seconds: 10,
  bpm: 120,
  beats: 4,
  playing: true,
  sections: [
    { label: 'A', firstBar: 1, bars: 8, startTick: 0 },
    { label: 'B', firstBar: 9, bars: 8, startTick: 30720 },
  ],
  current: 0,
  progress: 0.3,
  key: 'F',
  timeSig: '4/4',
};

/** The panel with a main window in memory that answers its hello. */
function WithHost() {
  const [setup] = useState(() => {
    const channels = createFakeChannels();
    const popout = createFakePopout();
    popout.opened = true;
    return { channels, popout, storage: createMemoryStorage() };
  });
  const [host] = useState(() => hostChannel(setup.channels));
  useEffect(() => {
    const unlisten = host.listen((m) => {
      if (m.type !== 'hello') return;
      host.post({
        type: 'song',
        songId: 'saints',
        title: '聖者の行進',
        text: saintsSampleText,
      });
      host.post({ type: 'transport', transport: TRANSPORT });
    });
    return unlisten;
  }, [host]);
  return (
    <PopoutScreen
      popout={setup.popout}
      storage={setup.storage}
      channels={setup.channels}
    />
  );
}

const meta = {
  title: 'Desktop/Session/PopoutScreen',
  component: WithHost,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof WithHost>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await waitFor(() =>
      expect(c.getByTestId('popout-position')).toHaveTextContent('006.1.000'),
    );
    await expect(c.getByTestId('popout-screen')).toHaveTextContent(
      'キー F · 4/4',
    );
    await expect(c.getByRole('button', { name: '「A」から' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await userEvent.click(c.getByRole('checkbox', { name: '常に手前' }));
    await waitFor(() =>
      expect(c.getByRole('checkbox', { name: '常に手前' })).toBeChecked(),
    );
  },
};
