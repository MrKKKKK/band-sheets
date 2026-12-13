import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceFrame } from './WorkspaceFrame';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import type { EngineCommands } from '../../lib/engine/engine';
import {
  createSongTextStore,
  type SongTextSource,
} from '../../lib/engine/songText';
import { LOAD_AFTER_MS, SONG_PROJECT } from '../../hooks/useWorkspaceEngine';

const lastLoop = (engine: { calls: { method: string; params?: unknown }[] }) =>
  engine.calls.filter((c) => c.method === 'transport.loop').at(-1);

function frame(
  engine: EngineCommands | null,
  songText: SongTextSource | null = null,
) {
  return (
    <WorkspaceFrame
      title="帰り道"
      transport={{ tempo: 120, timeSig: '3/4', key: 'G' }}
      place="同期フォルダに保存"
      view="score"
      onView={() => {}}
      inboxCount={0}
      side={null}
      engine={engine}
      songText={songText}
    >
      <p>view</p>
    </WorkspaceFrame>
  );
}

describe('WorkspaceFrame transport (#231 D5-1b)', () => {
  it('stays off without an engine', () => {
    render(frame(null));
    expect(screen.getByRole('button', { name: '再生' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'クリック' })).toBeDisabled();
    expect(screen.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：停止中（譜面のみ）',
    );
  });

  it('starts the engine on ▶ with the song tempo, and stops', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(frame(engine));
    expect(engine.calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    expect(engine.calls[0]).toEqual({
      method: 'transport.tempo',
      params: { bpm: 120, beatsPerBar: 3 },
    });
    const stop = await screen.findByRole('button', { name: '停止' });
    expect(screen.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：動作中（別プロセス） · 48 kHz · WASAPI 共有',
    );
    // 120 bpm in 3/4: 2 s = 4 beats = bar 2, beat 2.
    engine.advance(2);
    await waitFor(() =>
      expect(screen.getByTestId('transport-position')).toHaveTextContent(
        '002.2.000',
      ),
    );
    await user.click(stop);
    expect(await screen.findByRole('button', { name: '再生' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '先頭へ' }));
    await waitFor(() =>
      expect(screen.getByTestId('transport-position')).toHaveTextContent(
        '001.1.000',
      ),
    );
  });

  it('loops a range of bars and turns the click on', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(frame(engine));
    await user.click(screen.getByRole('button', { name: 'ループ' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'ループ' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(lastLoop(engine)).toEqual({
      method: 'transport.loop',
      params: { on: true, startBar: 1, endBar: 5 },
    });
    fireEvent.change(screen.getByLabelText('ループの最後の小節'), {
      target: { value: '8' },
    });
    await waitFor(() =>
      expect(lastLoop(engine)).toEqual({
        method: 'transport.loop',
        params: { on: true, startBar: 1, endBar: 9 },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'クリック' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'クリック' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    await user.click(screen.getByRole('button', { name: 'ループ' }));
    await waitFor(() =>
      expect(screen.queryByLabelText('ループの最後の小節')).toBeNull(),
    );
  });

  it('stops playing when the workspace closes', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    const { unmount } = render(frame(engine));
    await user.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    act(() => unmount());
    expect(engine.calls.at(-1)?.method).toBe('transport.stop');
  });

  it('says when the engine cannot start', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({ status: { state: 'down' } });
    render(frame(engine));
    await user.click(screen.getByRole('button', { name: '再生' }));
    expect(
      await screen.findByText(/エンジンに伝えられませんでした/),
    ).toBeInTheDocument();
  });
});

const SONG = `{title: 帰り道}
{tempo: 120}
{start_of_verse: A}
[C] [G]
{end_of_verse}
{start_of_part: Lead}
\\section "A"
:1 C4 | D4 |
{end_of_part}
`;

describe('WorkspaceFrame and the open song (#231 D5-2)', () => {
  it('sends the song before the first ▶, and again after a change', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const before = engine.calls.map((c) => c.method);
    expect(before.slice(0, before.indexOf('transport.play'))).toEqual([
      'transport.tempo',
      'project.remove',
      'project.set',
      'transport.tempo',
      'part.set',
      'part.set',
      'part.set',
    ]);
    expect(engine.calls[2].params).toEqual({ id: SONG_PROJECT });
    expect(
      engine.calls
        .filter((c) => c.method === 'part.set')
        .map((c) => (c.params as { id: string }).id),
    ).toEqual(['Lead', 'chart:chords', 'chart:bass']);

    // The Lead part goes; it is removed once the typing pauses.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      engine.calls.length = 0;
      act(() => text.set(SONG.replace(/\{start_of_part[^]*$/, '')));
      await act(async () => {
        vi.advanceTimersByTime(LOAD_AFTER_MS - 100);
      });
      expect(engine.calls.map((c) => c.method)).not.toContain('part.remove');
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      await waitFor(() =>
        expect(engine.calls).toContainEqual({
          method: 'part.remove',
          params: { project: SONG_PROJECT, id: 'Lead' },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays the song just changed, without waiting for the pause', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    const stop = await screen.findByRole('button', { name: '停止' });
    fireEvent.click(stop);
    await screen.findByRole('button', { name: '再生' });
    engine.calls.length = 0;
    act(() => text.set(SONG.replace(/\{start_of_part[^]*$/, '')));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const methods = engine.calls.map((c) => c.method);
    expect(methods.indexOf('part.remove')).toBeGreaterThan(-1);
    expect(methods.indexOf('part.remove')).toBeLessThan(
      methods.indexOf('transport.play'),
    );
  });

  it('takes the song out when the frame goes, and clears it on the next', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    const { unmount } = render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    engine.calls.length = 0;
    unmount();
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toEqual([
        'transport.stop',
        'project.remove',
      ]),
    );
    // Another song in a new frame: whatever was left is cleared first.
    engine.calls.length = 0;
    const next = createSongTextStore();
    next.set(SONG.replace('Lead', 'Bass'));
    render(frame(engine, next));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('part.set'),
    );
    expect(
      engine.calls
        .map((c) => c.method)
        .filter((m) => m !== 'transport.tempo')
        .slice(0, 2),
    ).toEqual(['project.remove', 'project.set']);
  });
});
