import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AudioSettingsPage, DEVICES_EVERY_MS } from './AudioSettingsPage';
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
    // The default input here cannot be opened alone.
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

describe('AudioSettingsPage input and latency (#242 D6-2)', () => {
  it('shows the input level and closes the input on leaving', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    const { unmount } = render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(screen.queryByTestId('audio-input-level')).toBeNull();
    await user.click(
      screen.getByRole('button', { name: '入力のレベルを見る' }),
    );
    expect(engine.monitors).toEqual([true]);
    expect(
      screen.getByRole('button', { name: '入力を閉じる' }),
    ).toHaveAttribute('aria-pressed', 'true');
    // The meters say −12 dB (a peak of 0.25).
    await waitFor(() =>
      expect(screen.getByTestId('audio-input-level')).toHaveTextContent(
        '−12 dB',
      ),
    );
    act(() => unmount());
    expect(engine.monitors).toEqual([true, false]);
  });

  it('opens the input alone with all its channels (#257)', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    const exclusive = screen.getByRole('radio', { name: 'WASAPI 排他' });
    await user.selectOptions(screen.getByLabelText('入力'), 'in-ur22c');
    await waitFor(() => expect(exclusive).toBeEnabled());
    expect(screen.getByText('入力 2 · 出力 2')).toBeInTheDocument();
    await user.click(exclusive);
    await waitFor(() => expect(exclusive).toBeChecked());
    expect(engine.saved.at(-1)).toMatchObject({
      input: 'in-ur22c',
      inputMode: 'exclusive',
    });
    expect(screen.getByText('入力 6 · 出力 2')).toBeInTheDocument();
    // SYNCROOM's inputs come from the same channels.
    const slot = screen.getByLabelText('楽器 1の入力') as HTMLSelectElement;
    expect(slot.options).toHaveLength(7);
    // The offset is the mode's own.
    await user.click(
      screen.getByRole('button', { name: '遅れを測る（ループバック）' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        '遅れの補正：12.3 ms（',
      ),
    );
    const shared = screen.getByRole('radio', { name: 'WASAPI 共有' });
    await user.click(shared);
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        'この組み合わせの遅れはまだ測っていません。',
      ),
    );
    // An input that cannot be opened alone: shared again.
    await user.click(exclusive);
    await waitFor(() => expect(exclusive).toBeChecked());
    await waitFor(() => expect(screen.getByLabelText('入力')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('入力'), '');
    await waitFor(() => expect(shared).toBeChecked());
    expect(engine.saved.at(-1)).toMatchObject({
      input: null,
      inputMode: 'shared',
    });
  });

  it('does not offer 排他 for an input that is gone, until it is back (#257)', async () => {
    const user = userEvent.setup();
    const all = structuredClone(FAKE_DEVICES);
    // The default could be opened alone; the chosen one is not there.
    all.inputs[1].exclusive = { channels: 4, sampleRate: 48000 };
    const [chosen] = all.inputs.splice(0, 1);
    const engine = createFakeAudioEngine({
      devices: all,
      settings: {
        output: null,
        input: 'in-ur22c',
        sampleRate: null,
        bufferFrames: null,
      },
    });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    const exclusive = screen.getByRole('radio', { name: 'WASAPI 排他' });
    const input = screen.getByLabelText('入力') as HTMLSelectElement;
    expect(exclusive).toBeDisabled();
    expect(input.selectedOptions[0].text).toBe(
      '選んだ機器（つながっていません）',
    );
    // Plugged in again: seen by itself.
    engine.devices = async () => ({ ...all, inputs: [chosen, ...all.inputs] });
    await waitFor(() => expect(exclusive).toBeEnabled(), {
      timeout: DEVICES_EVERY_MS + 1500,
    });
    expect(input.selectedOptions[0].text).toBe('Steinberg UR22C');
    // Back to the default one.
    await user.selectOptions(input, '');
    await waitFor(() =>
      expect(engine.saved.at(-1)).toMatchObject({ input: null }),
    );
  }, 10_000);

  it('says why an exclusive input is not open (#257)', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({
      settings: {
        output: null,
        input: 'in-gone',
        sampleRate: null,
        bufferFrames: null,
        inputMode: 'exclusive',
      },
    });
    engine.monitorInput = async () => {
      throw 'input inUse: another app is using the input';
    };
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(screen.getByTestId('audio-exclusive-cannot')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: '入力のレベルを見る' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        '入力を開けませんでした（ほかのアプリが入力の機器を使っています）',
      ),
    );
  });

  it('measures the latency and keeps it for this setup', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(screen.getByTestId('audio-offset')).toHaveTextContent(
      'この組み合わせの遅れはまだ測っていません。',
    );
    await user.click(
      screen.getByRole('button', { name: '遅れを測る（ループバック）' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        '遅れの補正：12.3 ms（ばらつき 0.8 ms、8 / 8 回聞こえました）',
      ),
    );
    expect(await engine.audioSettings()).toMatchObject({
      latencyOffsets: [
        { output: null, input: null, bufferFrames: null, ms: 12.3 },
      ],
    });
    // Another buffer is another setup, not measured yet; back again, kept.
    await user.selectOptions(screen.getByLabelText('バッファ'), '256');
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        'この組み合わせの遅れはまだ測っていません。',
      ),
    );
    await user.selectOptions(screen.getByLabelText('バッファ'), '');
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        'この組み合わせの遅れの補正：12.3 ms',
      ),
    );
  });

  it('stops the tone and holds the choices while it measures', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    let finish: (v: { failed: 'tooFew' }) => void = () => {};
    engine.measureLatency = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    await user.click(screen.getByRole('button', { name: 'テスト音を鳴らす' }));
    await user.click(
      screen.getByRole('button', { name: '遅れを測る（ループバック）' }),
    );
    await waitFor(() =>
      expect(engine.calls.at(-1)).toEqual({
        method: 'test.tone',
        params: { on: false },
      }),
    );
    for (const name of ['出力', '入力', 'バッファ']) {
      expect(screen.getByLabelText(name)).toBeDisabled();
    }
    expect(
      screen.getByRole('button', { name: 'エンジンを再起動' }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'テスト音を鳴らす' }),
    ).toBeDisabled();
    act(() => finish({ failed: 'tooFew' }));
    await waitFor(() => expect(screen.getByLabelText('出力')).toBeEnabled());
  });

  it('says how to connect when the clicks were not heard', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    engine.nextMeasure({ failed: 'tooFew' });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    await user.click(
      screen.getByRole('button', { name: '遅れを測る（ループバック）' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('audio-offset')).toHaveTextContent(
        'クリックがほとんど聞こえませんでした',
      ),
    );
    expect((await engine.audioSettings()).latencyOffsets).toBeUndefined();
  });
});

describe('SYNCROOM との併用 (#283 D8-4)', () => {
  const PATH = 'C:\\VST3\\syncroom_vst_bridge2.vst3';
  const section = () => within(screen.getByTestId('syncroom-settings'));

  it('shows the bridge found and the default: channel 1 as an instrument', async () => {
    const engine = createFakeAudioEngine({ bridge: PATH });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(await section().findByText('見つかりました')).toBeVisible();
    expect(section().getByText(PATH)).toBeVisible();
    expect(
      section().getByText(
        '出力の周波数 48 kHz（SYNCROOM は 44.1 kHz と 48 kHz だけ）',
      ),
    ).toBeVisible();
    expect(section().getByLabelText('楽器 1の入力')).toHaveValue('1');
    expect(section().getByLabelText('楽器 1の入力')).toHaveDisplayValue(
      '入力 1（マイク配列 (内蔵)）',
    );
    expect(section().getByLabelText('楽器 2の入力')).toHaveValue('');
    expect(section().getByLabelText('楽器 2の音量')).toBeDisabled();
    expect(section().getByLabelText('トークのマイク')).toHaveValue('');
    expect(engine.sends).toEqual([]);
    expect(engine.monitors).toEqual([]);
  });

  it('saves each change and leaves the sending on or off as it is', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({ bridge: PATH });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    await user.selectOptions(section().getByLabelText('楽器 2の入力'), '2');
    await user.click(
      section().getByRole('button', { name: '楽器 2をミュート' }),
    );
    fireEvent.change(section().getByLabelText('楽器 1の音量'), {
      target: { value: '-6' },
    });
    fireEvent.change(section().getByLabelText('楽器 1のパン'), {
      target: { value: '-0.2' },
    });
    await user.selectOptions(section().getByLabelText('トークのマイク'), '2');
    await user.click(section().getByRole('switch'));
    const want = {
      gain: 0,
      backing: true,
      inputs: [
        { channel: 1, gain: -6, pan: -0.2, mute: false },
        { channel: 2, gain: 0, pan: 0, mute: true },
      ],
      talk: { channel: 2, gain: 0 },
    };
    await waitFor(() =>
      expect(engine.sends.at(-1)).toEqual({ settings: want, on: undefined }),
    );
    expect(section().getByText('−6.0')).toBeVisible();
    expect(section().getByText('L20')).toBeVisible();
    expect(section().getByTestId('talk-note')).toHaveTextContent(
      '楽器 2 と同じマイクです。',
    );
    expect(section().getByRole('switch')).toBeChecked();
    // Another choice of the page keeps it.
    await user.selectOptions(screen.getByLabelText('バッファ'), '128');
    await waitFor(() => expect(engine.saved).toHaveLength(1));
    expect((await engine.audioSettings()).send).toEqual(want);

    // The first row unused: saved without it, the rows stay.
    await user.selectOptions(section().getByLabelText('楽器 1の入力'), '');
    await waitFor(() =>
      expect(engine.sends.at(-1)?.settings.inputs).toEqual([want.inputs[1]]),
    );
    expect(section().getByLabelText('楽器 2の入力')).toHaveValue('2');
  });

  it('shows what is kept when a change is refused', async () => {
    const user = userEvent.setup();
    const send = {
      gain: 0,
      backing: false,
      inputs: [{ channel: 5, gain: 0, pan: 0, mute: false }],
      talk: null,
    };
    const engine = createFakeAudioEngine({
      settings: {
        output: null,
        input: null,
        sampleRate: null,
        bufferFrames: null,
        send,
      },
    });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    // A channel this input lacks is still listed.
    expect(section().getByLabelText('楽器 1の入力')).toHaveValue('5');
    engine.failNextSend('measuring');
    await user.click(section().getByRole('switch'));
    await waitFor(() =>
      expect(screen.getByTestId('audio-live')).toHaveTextContent(
        '設定を変えられませんでした（Error: measuring）',
      ),
    );
    await waitFor(() =>
      expect(section().getByRole('switch')).not.toBeChecked(),
    );
  });

  it('chooses the bridge when none was found', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(await section().findByText('見つかりません')).toBeVisible();
    const pick = () =>
      user.click(section().getByRole('button', { name: 'ファイルを選ぶ' }));
    // Cancelled: nothing.
    await pick();
    expect(engine.sends).toEqual([]);
    // Refused before anything was ever saved: the default again.
    engine.failNextSend('measuring');
    await user.click(section().getByRole('switch'));
    await waitFor(() =>
      expect(section().getByRole('switch')).not.toBeChecked(),
    );
    engine.sends.length = 0;
    engine.nextPick(new Error('ではありません'));
    await pick();
    expect(
      await section().findByText(/このブリッジは使えません/),
    ).toBeVisible();
    engine.nextPick(PATH);
    await pick();
    expect(await section().findByText(PATH)).toBeVisible();
    expect(section().queryByText(/このブリッジは使えません/)).toBeNull();
    await waitFor(() => expect(engine.sends).toHaveLength(1));
  });

  it('warns about a rate SYNCROOM cannot use, and moves the levels', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({
      settings: {
        output: 'out-ur22c',
        input: null,
        sampleRate: 96000,
        bufferFrames: null,
      },
    });
    render(<AudioSettingsPage engine={engine} />);
    await ready();
    expect(section().getByText(/出力が 96 kHz なので/)).toBeVisible();
    expect(section().getByText(/レベルは、/)).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: '入力のレベルを見る' }),
    );
    await waitFor(() => expect(section().queryByText(/レベルは、/)).toBeNull());
  });
});
