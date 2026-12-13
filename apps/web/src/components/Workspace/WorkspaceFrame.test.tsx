import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { WorkspaceFrame } from './WorkspaceFrame';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import type { EngineCommands } from '../../lib/engine/engine';

const lastLoop = (engine: { calls: { method: string; params?: unknown }[] }) =>
  engine.calls.filter((c) => c.method === 'transport.loop').at(-1);

function frame(engine: EngineCommands | null) {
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
