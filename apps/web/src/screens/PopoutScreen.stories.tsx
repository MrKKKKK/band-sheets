import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import type { ChannelFactory } from '../lib/popout/popout';
import { PopoutScreen } from './PopoutScreen';
import { saintsSampleText } from '../lib/saintsSample';
import { createFakeChannels, createFakePopout } from '../lib/popout/fakePopout';
import {
  hostChannel,
  type PopoutSet,
  type PopoutTransport,
} from '../lib/popout/popout';
import { parseBandset } from '../lib/bandset';
import { setPlayContext } from '../lib/setPlay';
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
/** Long enough for several pages. */
const LONG_SONG = `{title: 長い曲}
{key: C}
${Array.from(
  { length: 12 },
  (_, i) => `{start_of_verse: V${i + 1}}
[C]ひとつめの[G]行です
[Am]ふたつめの[F]行です
[C]みっつめの[G]行です
[F]よっつめの[C]行です
{end_of_verse}`,
).join('\n')}
`;

function WithHost({
  channels,
  long = false,
  set,
}: {
  channels: ChannelFactory;
  long?: boolean;
  set?: PopoutSet;
}) {
  const [setup] = useState(() => {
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
        songId: long ? 'long' : 'saints',
        title: long ? '長い曲' : '聖者の行進',
        text: long ? LONG_SONG : saintsSampleText,
        ...(set ? { set } : {}),
      });
      host.post({ type: 'transport', transport: TRANSPORT });
    });
    return unlisten;
  }, [host, long, set]);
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
  args: { channels: createFakeChannels() },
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

const pedalChannels = createFakeChannels();

/** A MIDI 次へ / 前へ, forwarded by the main window, turns the panel's pages. */
export const Pedal: Story = {
  args: { channels: pedalChannels, long: true },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const viewer = await c.findByTestId('viewer');
    await waitFor(() => expect(viewer).toHaveAttribute('data-ready'), {
      timeout: 20000,
    });
    const page = () =>
      Number(c.getByTestId('page-count').textContent!.trim().split('/')[0]);
    await waitFor(() => expect(page()).toBe(1));
    await waitFor(() =>
      expect(c.getByTestId('page-count')).not.toHaveTextContent('/ 1'),
    );
    // The viewer takes the window's room under the bands.
    await expect(viewer.clientHeight).toBeGreaterThan(300);
    const main = hostChannel(pedalChannels);
    main.post({ type: 'viewer', action: 'viewer.next' });
    await waitFor(() => expect(page()).toBe(2));
    main.post({ type: 'viewer', action: 'viewer.prev' });
    await waitFor(() => expect(page()).toBe(1));
    main.close();
  },
};

/** A setlist plays (D8-5): the setlist bar, and the next song under it. */
export const Setlist: Story = {
  args: {
    channels: createFakeChannels(),
    set: {
      context: setPlayContext(
        parseBandset(
          '{title: 冬ライブ}\n{song: saints | 聖者の行進 | transpose: -2}\n{song: b | 帰り道}\n',
        ),
        [
          { songId: 'saints', title: '聖者の行進', summary: 'F', parts: '' },
          { songId: 'b', title: '帰り道', summary: 'Bb', parts: '' },
        ],
        1,
      )!,
      next: '次：帰り道（キー B♭）',
      pedal: 'ペダル・MIDI：CC 64 · ch1＝次の曲',
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const viewer = await c.findByTestId('viewer');
    await expect(c.getByTestId('set-bar')).toBeVisible();
    // The line under the chart takes its own room.
    const line = c.getByTestId('next-song-line');
    await expect(viewer.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      line.getBoundingClientRect().top + 1,
    );
  },
};
