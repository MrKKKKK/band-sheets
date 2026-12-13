import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AudioSettingsPage } from './AudioSettingsPage';
import {
  FAKE_DEVICES,
  createFakeAudioEngine,
} from '../../lib/engine/fakeAudioEngine';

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
  it('reads the devices only once the engine runs', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({ status: { state: 'down' } });
    render(<AudioSettingsPage engine={engine} />);
    await screen.findByText('止まっています（再起動を待っています）');
    expect(screen.queryByText(/エンジンを起動できませんでした/)).toBeNull();
    expect(screen.getByLabelText('出力')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'エンジンを再起動' }));
    await ready();
    expect(
      (screen.getByLabelText('出力') as HTMLSelectElement).options,
    ).toHaveLength(3);
  });

  it('tells devices of one name apart', async () => {
    const twin = {
      ...FAKE_DEVICES.outputs[1],
      id: 'out-line-2',
      name: 'ライン',
      channels: 8,
      defaultSampleRate: 96000,
    };
    const engine = createFakeAudioEngine({
      devices: {
        ...FAKE_DEVICES,
        outputs: [
          ...FAKE_DEVICES.outputs,
          { ...twin, id: 'out-line-1', channels: 2, defaultSampleRate: 48000 },
          twin,
        ],
      },
    });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    const texts = Array.from(
      (screen.getByLabelText('出力') as HTMLSelectElement).options,
    ).map((o) => o.text);
    expect(texts).toContain('ライン（2 ch・48 kHz）');
    expect(texts).toContain('ライン（8 ch・96 kHz）');
    expect(texts).toContain('Steinberg UR22C');
  });
});
