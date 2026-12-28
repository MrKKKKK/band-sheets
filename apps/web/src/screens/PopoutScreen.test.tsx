import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PopoutScreen } from './PopoutScreen';
import { createFakeChannels, createFakePopout } from '../lib/popout/fakePopout';
import {
  hostChannel,
  type PanelMessage,
  type PopoutTransport,
} from '../lib/popout/popout';
import { parseBandset } from '../lib/bandset';
import { setPlayContext } from '../lib/setPlay';
import { createMemoryStorage } from '../lib/storage';

const SONG = `{title: 帰り道}
{key: G}
{start_of_verse: A}
[G]帰り道の[C]歌
{end_of_verse}
{start_of_chorus: サビ}
[D]ラララ
{end_of_chorus}
`;

const TRANSPORT: PopoutTransport = {
  seconds: 2,
  bpm: 120,
  beats: 4,
  playing: true,
  sections: [
    { label: 'A', firstBar: 1, bars: 2, startTick: 0 },
    { label: 'サビ', firstBar: 3, bars: 1, startTick: 7680 },
  ],
  current: 0,
  progress: 0.5,
  key: 'G',
  timeSig: '4/4',
};

function setup(fullscreen = false) {
  const channels = createFakeChannels();
  const popout = createFakePopout();
  popout.opened = true;
  popout.fullscreen = fullscreen;
  const host = hostChannel(channels);
  const got: PanelMessage[] = [];
  host.listen((m) => got.push(m));
  render(
    <PopoutScreen
      popout={popout}
      storage={createMemoryStorage()}
      channels={channels}
    />,
  );
  return { host, got, popout };
}

describe('PopoutScreen (#231 D5-3c)', () => {
  it('asks for the song, then shows it with the transport', async () => {
    const { host, got } = setup();
    await waitFor(() => expect(got).toContainEqual({ type: 'hello' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'メインの窓から曲を受け取っています…',
    );
    act(() => {
      host.post({ type: 'song', songId: 's1', title: '帰り道', text: SONG });
      host.post({ type: 'transport', transport: TRANSPORT });
    });
    // 2 s at 120 in 4/4 = 4 beats = bar 2, beat 1.
    await waitFor(() =>
      expect(screen.getByTestId('popout-position')).toHaveTextContent(
        '002.1.000',
      ),
    );
    expect(screen.getByTestId('popout-screen')).toHaveTextContent(
      'キー G · 4/4',
    );
    expect(screen.getByRole('button', { name: '「A」から' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(await screen.findByText('帰り道の')).toBeInTheDocument();
    expect(document.title).toBe('帰り道 · 演奏パネル');
    host.close();
  });

  it('asks the main window to seek, and works the window', async () => {
    const user = userEvent.setup();
    const { host, got, popout } = setup();
    act(() => {
      host.post({ type: 'song', songId: 's1', title: '帰り道', text: SONG });
      host.post({ type: 'transport', transport: TRANSPORT });
    });
    await user.click(
      await screen.findByRole('button', { name: '「サビ」から' }),
    );
    await waitFor(() =>
      expect(got).toContainEqual({ type: 'seek', tick: 7680 }),
    );
    await user.click(screen.getByRole('checkbox', { name: '常に手前' }));
    await waitFor(() => expect(popout.onTop).toBe(true));
    await user.click(screen.getByRole('button', { name: '全画面' }));
    await waitFor(() => expect(popout.fullscreen).toBe(true));
    expect(screen.getByRole('button', { name: '全画面' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(screen.getByRole('button', { name: '⇲ 元の窓に戻す' }));
    await waitFor(() => expect(popout.opened).toBe(false));
    host.close();
  });

  it("shows a setlist's song, the line under it, and asks for another (D8-5)", async () => {
    const user = userEvent.setup();
    const { host, got } = setup();
    const context = setPlayContext(
      parseBandset(
        '{title: 冬ライブ}\n{song: s1 | 帰り道 | transpose: -2}\n{song: s2 | 夜明け}\n',
      ),
      [
        { songId: 's1', title: '帰り道', summary: 'G', parts: '' },
        { songId: 's2', title: '夜明け', summary: 'C', parts: '' },
      ],
      1,
    )!;
    act(() =>
      host.post({
        type: 'song',
        songId: 's1',
        title: '帰り道',
        text: SONG,
        set: { context, next: '次：夜明け（キー C）', pedal: '' },
      }),
    );
    expect(await screen.findByTestId('next-song-line')).toHaveTextContent(
      '次：夜明け（キー C）',
    );
    // The chart in the setlist's key.
    expect(await screen.findByText('F')).toBeInTheDocument();
    await user.click(
      screen.getAllByRole('button', { name: /^次の曲: 2 曲目/ })[0],
    );
    await waitFor(() => expect(got).toContainEqual({ type: 'go', at: 2 }));
    host.close();
  });

  it('says when the window cannot be changed', async () => {
    const user = userEvent.setup();
    const { host, popout } = setup();
    popout.opened = false;
    await user.click(screen.getByRole('button', { name: '全画面' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '窓を操作できませんでした：Error: 演奏パネルの窓が開いていません',
    );
    host.close();
  });

  it('shows the window full screen as it is, also after a change from outside', async () => {
    const { host, popout } = setup(true);
    const button = screen.getByRole('button', { name: '全画面' });
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'));
    popout.fullscreen = false;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    await waitFor(() =>
      expect(button).toHaveAttribute('aria-pressed', 'false'),
    );
    host.close();
  });
});
