import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AudioSettingsPage } from './AudioSettingsPage';
import { createFakeAudioEngine } from '../../lib/fakeAudioEngine';

const ready = async () => {
  await screen.findByText('動作中（別プロセス）');
  await waitFor(() => expect(screen.getByLabelText('出力')).toBeEnabled());
};

describe('AudioSettingsPage (#231 D5-1b)', () => {
  it('starts the engine and shows the devices, the default chosen', async () => {
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    const output = screen.getByLabelText('出力') as HTMLSelectElement;
    expect(output.value).toBe('');
    expect(output.options[0].text).toBe(
      '既定の機器（スピーカー (Realtek(R) Audio)）',
    );
    expect(screen.getByTestId('audio-in-use')).toHaveTextContent(
      'いま鳴らしている機器：スピーカー (Realtek(R) Audio)（48 kHz・f32）',
    );
    expect(screen.getByTestId('audio-latency')).toHaveTextContent(
      '出力の遅れ 約 10.0 ms',
    );
    expect(screen.getByTestId('audio-underruns')).toHaveTextContent('0 回');
    expect(screen.getByRole('radio', { name: 'WASAPI 排他' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'ASIO' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'WASAPI 共有' })).toBeChecked();
  });

  it('applies a device, a rate and a buffer at once', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();

    await user.selectOptions(screen.getByLabelText('出力'), 'out-ur22c');
    await waitFor(() =>
      expect(screen.getByTestId('audio-live')).toHaveTextContent(
        'オーディオの設定を変えました',
      ),
    );
    expect(engine.saved.at(-1)).toEqual({
      output: 'out-ur22c',
      input: null,
      sampleRate: null,
      bufferFrames: null,
    });
    // The UR22C offers 96 kHz.
    await user.selectOptions(
      screen.getByLabelText('サンプリング周波数'),
      '96000',
    );
    await waitFor(() => expect(engine.saved).toHaveLength(2));
    await user.selectOptions(screen.getByLabelText('バッファ'), '128');
    await waitFor(() => expect(engine.saved).toHaveLength(3));
    expect(engine.saved.at(-1)).toEqual({
      output: 'out-ur22c',
      input: null,
      sampleRate: 96000,
      bufferFrames: 128,
    });
    await waitFor(() =>
      expect(screen.getByTestId('audio-latency')).toHaveTextContent(
        '出力の遅れ 約 1.3 ms',
      ),
    );
  });

  it('keeps the choice when applying fails', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    engine.failNextSet('device busy');
    await user.selectOptions(screen.getByLabelText('バッファ'), '256');
    await waitFor(() =>
      expect(screen.getByTestId('audio-live')).toHaveTextContent(
        '設定を変えられませんでした（Error: device busy）',
      ),
    );
    expect((screen.getByLabelText('バッファ') as HTMLSelectElement).value).toBe(
      '',
    );
  });

  it('says when the chosen output is missing or lost', async () => {
    const engine = createFakeAudioEngine({
      settings: {
        output: 'gone',
        input: null,
        sampleRate: null,
        bufferFrames: null,
      },
    });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(screen.getByTestId('audio-fallback')).toHaveTextContent(
      '選んだ出力が見つからないため',
    );
    const s = await engine.status();
    engine.set({ meters: { ...s.meters!, outputLost: true } });
    expect(
      await screen.findByRole('alert', {}, { timeout: 2000 }),
    ).toHaveTextContent('出力の機器が外れました');
  });

  it('plays and stops the test tone, and stops it on leaving', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    const { unmount } = render(<AudioSettingsPage engine={engine} />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'テスト音を鳴らす' }));
    expect(engine.calls.at(-1)).toEqual({
      method: 'test.tone',
      params: { on: true },
    });
    expect(
      screen.getByRole('button', { name: 'テスト音を止める' }),
    ).toHaveAttribute('aria-pressed', 'true');
    act(() => unmount());
    expect(engine.calls.at(-1)).toEqual({
      method: 'test.tone',
      params: { on: false },
    });
  });

  it('restarts the engine', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'エンジンを再起動' }));
    expect(screen.getByTestId('audio-live')).toHaveTextContent(
      'エンジンを再起動しました',
    );
  });
});
