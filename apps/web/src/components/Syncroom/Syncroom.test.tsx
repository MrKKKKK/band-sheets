import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  createFakeAudioEngine,
  type FakeAudioEngine,
} from '../../lib/engine/fakeAudioEngine';
import {
  DEFAULT_AUDIO_SETTINGS,
  type SendSettings,
} from '../../lib/engine/engine';
import {
  createMemoryStorage,
  loadSyncroomNoAsk,
  saveSyncroomNoAsk,
  type KeyValueStorage,
} from '../../lib/storage';
import { createFakeMidi, type FakeMidi } from '../../lib/midi/fakeMidi';
import type { MidiTrigger } from '../../lib/midi/midi';
import { MidiProvider } from '../MidiProvider/MidiProvider';
import {
  WorkspaceFrame,
  type WorkspaceMode,
} from '../Workspace/WorkspaceFrame';

const BRIDGE = 'C:\\VST3\\syncroom_vst_bridge2.vst3';
const SEND: SendSettings = {
  gain: 0,
  backing: false,
  inputs: [
    { channel: 1, gain: 0, pan: 0, mute: false },
    { channel: 2, gain: 0, pan: 0, mute: false },
  ],
  talk: { channel: 2, gain: 0 },
};

const fake = (over: Parameters<typeof createFakeAudioEngine>[0] = {}) =>
  createFakeAudioEngine({
    bridge: BRIDGE,
    settings: { ...DEFAULT_AUDIO_SETTINGS, send: SEND },
    ...over,
  });

function Frame({
  engine,
  storage,
  onOpenSettings,
  settingsOpen,
  midi = null,
}: {
  settingsOpen?: boolean;
  midi?: FakeMidi | null;
  engine: FakeAudioEngine;
  storage: KeyValueStorage;
  onOpenSettings?: (page?: string) => void;
}) {
  const [mode, setMode] = useState<WorkspaceMode>('session');
  return (
    <MidiProvider commands={midi}>
      <WorkspaceFrame
        title="帰り道"
        transport={{}}
        place="同期フォルダに保存"
        view="score"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        mode={mode}
        onMode={setMode}
        storage={storage}
        onOpenSettings={onOpenSettings}
        settingsOpen={settingsOpen}
      >
        <p>view</p>
      </WorkspaceFrame>
    </MidiProvider>
  );
}

const theSwitch = () =>
  screen.getByRole('switch', { name: 'SYNCROOM と併用する' });
const header = () => screen.getByTestId('syncroom-header');
const talks = (engine: FakeAudioEngine) =>
  engine.calls.filter((c) => c.method === 'send.talk').map((c) => c.params?.on);

/** Turned on without the question, its bridge in `bridge`. */
async function on(
  engine: FakeAudioEngine,
  bridge: 'running' | 'through' | 'failed' | 'stopped' = 'running',
  onOpenSettings?: (page?: string) => void,
  midi?: FakeMidi,
) {
  const storage = createMemoryStorage();
  saveSyncroomNoAsk(storage);
  engine.setSending({ bridge, peak: 0.24, reduction: 2.1 });
  const view = render(
    <Frame
      engine={engine}
      storage={storage}
      onOpenSettings={onOpenSettings}
      midi={midi}
    />,
  );
  await userEvent.click(theSwitch());
  await waitFor(() => expect(theSwitch()).toBeChecked());
  return { ...view, storage };
}

describe('playing with SYNCROOM (#283 D8-4)', () => {
  it('asks before it starts, and remembers not to', async () => {
    const engine = fake();
    const storage = createMemoryStorage();
    render(<Frame engine={engine} storage={storage} />);
    expect(header()).toHaveTextContent('SYNCROOM と併用');
    await userEvent.click(theSwitch());
    const dialog = screen.getByRole('dialog');
    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        'ブリッジ（syncroom_vst_bridge2.vst3）が見つかりました',
      ),
    );
    expect(dialog).toHaveTextContent('送る楽器：入力 1 · 入力 2');
    expect(dialog).toHaveTextContent('トークのマイク：入力 2（楽器 2 と同じ）');
    expect(dialog).toHaveTextContent('練習音源は送りません');
    await userEvent.click(
      screen.getByLabelText('次からはこの確認を出さずに始める'),
    );
    await userEvent.click(screen.getByRole('button', { name: '併用を始める' }));
    await waitFor(() => expect(theSwitch()).toBeChecked());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(engine.sends).toEqual([{ settings: SEND, on: true }]);
    expect(loadSyncroomNoAsk(storage)).toBe(true);
    expect(header()).toHaveTextContent('SYNCROOM：読み込み中');
    expect(screen.getByTestId('workspace-syncroom')).toHaveTextContent(
      'SYNCROOM VST：読み込み中',
    );
    expect(screen.getByRole('region', { name: '自分の送出' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'パートとシーン' })).toBeNull();
  });

  it('cannot start without the bridge, which can be chosen there', async () => {
    const engine = fake({ bridge: null });
    render(<Frame engine={engine} storage={createMemoryStorage()} />);
    await userEvent.click(theSwitch());
    const go = screen.getByRole('button', { name: '併用を始める' });
    expect(go).toBeDisabled();
    engine.nextPick(BRIDGE);
    await userEvent.click(
      await screen.findByRole('button', { name: 'ファイルを選ぶ' }),
    );
    await waitFor(() => expect(go).toBeEnabled());
  });

  it('shows why it did not start', async () => {
    const engine = fake();
    const storage = createMemoryStorage();
    saveSyncroomNoAsk(storage);
    render(<Frame engine={engine} storage={storage} />);
    engine.failNextSend('measuring');
    await userEvent.click(theSwitch());
    await waitFor(() =>
      expect(screen.getByTestId('workspace-status')).toHaveTextContent(
        'measuring',
      ),
    );
    expect(theSwitch()).not.toBeChecked();
  });

  it('asks before it stops, and stays on in 制作', async () => {
    const engine = fake();
    await on(engine);
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
    await userEvent.click(screen.getByTestId('mode-production'));
    expect(theSwitch()).toBeChecked();
    await userEvent.click(theSwitch());
    await userEvent.click(screen.getByRole('button', { name: '続ける' }));
    expect(engine.sends).toHaveLength(1);
    await userEvent.click(theSwitch());
    await userEvent.click(screen.getByRole('button', { name: 'やめる' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('switch', { name: 'SYNCROOM と併用する' }),
      ).toBeNull(),
    );
    expect(engine.sends.at(-1)?.on).toBe(false);
  });

  it('shows the level, the limiter and changes the amount', async () => {
    const engine = fake();
    await on(engine);
    const meter = await screen.findByRole('meter', { name: '送出レベル' });
    await waitFor(() => expect(meter).toHaveAttribute('aria-valuenow', '-12'));
    expect(screen.getByTestId('send-panel')).toHaveTextContent(
      'リダクション −2.1 dB',
    );
    fireEvent.change(screen.getByRole('slider', { name: /送る量/ }), {
      target: { value: '-6' },
    });
    await waitFor(() =>
      expect(engine.sends.at(-1)).toEqual({
        settings: { ...SEND, gain: -6 },
        on: undefined,
      }),
    );
  });

  it('opens the microphone while T is held', async () => {
    const engine = fake();
    await on(engine);
    const talk = screen.getByTestId('talk');
    await waitFor(() => expect(talk).toBeEnabled());
    fireEvent.keyDown(document.body, { code: 'KeyT', key: 't' });
    await waitFor(() => expect(talks(engine)).toEqual([true]));
    expect(talk).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(document.body, { code: 'KeyT', key: 't', repeat: true });
    fireEvent.keyUp(document.body, { code: 'KeyT', key: 't' });
    await waitFor(() => expect(talks(engine)).toEqual([true, false]));
    expect(talk).toHaveAttribute('aria-pressed', 'false');
  });

  it('never ends open: a quick press, a lost focus, 制作, leaving', async () => {
    const engine = fake();
    const view = await on(engine);
    await waitFor(() => expect(screen.getByTestId('talk')).toBeEnabled());
    const down = () =>
      fireEvent.keyDown(document.body, { code: 'KeyT', key: 't' });
    const open = async () => {
      down();
      await waitFor(() => expect(talks(engine).at(-1)).toBe(true));
    };
    const shut = () => waitFor(() => expect(talks(engine).at(-1)).toBe(false));
    down();
    fireEvent.keyUp(document.body, { code: 'KeyT', key: 't' });
    await shut();
    await open();
    fireEvent.blur(window);
    await shut();
    await open();
    fireEvent.click(screen.getByTestId('mode-production'));
    await shut();
    // Not from 制作.
    const before = talks(engine).length;
    down();
    await act(async () => {});
    expect(talks(engine)).toHaveLength(before);
    fireEvent.click(screen.getByTestId('mode-session'));
    await open();
    view.unmount();
    await shut();
  });

  it('lets go when the engine restarts, and when the settings open', async () => {
    const engine = fake();
    const view = await on(engine);
    const talk = screen.getByTestId('talk');
    await waitFor(() => expect(talk).toBeEnabled());
    const down = () =>
      fireEvent.keyDown(document.body, { code: 'KeyT', key: 't' });
    down();
    await waitFor(() => expect(talk).toHaveAttribute('aria-pressed', 'true'));
    engine.set({ state: 'restarting' });
    await waitFor(() => expect(talk).toHaveAttribute('aria-pressed', 'false'));
    expect(talk).toBeDisabled();
    engine.set({ state: 'running' });
    await waitFor(() => expect(talk).toBeEnabled());
    // Back, but not open by itself; a new press opens it.
    expect(talk).toHaveAttribute('aria-pressed', 'false');
    down();
    await waitFor(() => expect(talks(engine).at(-1)).toBe(true));
    view.rerender(
      <Frame engine={engine} storage={view.storage} settingsOpen />,
    );
    await waitFor(() => expect(talks(engine).at(-1)).toBe(false));
  });

  it('offers to start an engine that gave up again', async () => {
    const engine = fake();
    await on(engine);
    engine.set({ state: 'down' });
    expect(
      await screen.findByText('エンジンが何度も落ちたので止まっています'),
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'もう一度試す' }));
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
  });

  it('puts on a bridge found while the settings were open', async () => {
    const engine = fake({ bridge: null });
    const view = await on(engine);
    expect(screen.getByRole('alert')).toBeVisible();
    const show = (settingsOpen: boolean) =>
      view.rerender(
        <Frame
          engine={engine}
          storage={view.storage}
          settingsOpen={settingsOpen}
        />,
      );
    show(true);
    engine.nextPick(BRIDGE);
    await engine.pickBridge();
    show(false);
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
  });

  it('cannot call off a start under way', async () => {
    const engine = fake();
    let go = () => {};
    const setSend = engine.setSend;
    engine.setSend = async (settings, use) => {
      await new Promise<void>((done) => {
        go = done;
      });
      return setSend(settings, use);
    };
    render(<Frame engine={engine} storage={createMemoryStorage()} />);
    await userEvent.click(theSwitch());
    const start = screen.getByRole('button', { name: '併用を始める' });
    await waitFor(() => expect(start).toBeEnabled());
    await userEvent.click(start);
    expect(screen.getByRole('button', { name: 'やめておく' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeVisible();
    act(() => go());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(theSwitch()).toBeChecked();
  });

  it('holds the button by pointer', async () => {
    const engine = fake();
    await on(engine);
    const talk = screen.getByTestId('talk');
    await waitFor(() => expect(talk).toBeEnabled());
    fireEvent.pointerDown(talk, { button: 0, pointerId: 1 });
    await waitFor(() => expect(talks(engine)).toEqual([true]));
    fireEvent.pointerUp(talk, { pointerId: 1 });
    await waitFor(() => expect(talks(engine)).toEqual([true, false]));
  });

  const talkOn = (trigger: MidiTrigger) =>
    createFakeMidi({
      inputs: ['FS-6'],
      mappings: [{ action: 'session.talk', trigger, device: 'FS-6' }],
    });

  it('opens the microphone while the MIDI pedal is held', async () => {
    const engine = fake();
    const pedal = { kind: 'cc', number: 64, channel: 1 } as const;
    const midi = talkOn(pedal);
    await on(engine, 'running', undefined, midi);
    const talk = screen.getByTestId('talk');
    await waitFor(() => expect(talk).toBeEnabled());
    expect(talk).toHaveTextContent('T か CC 64 · ch1 を押している間');
    midi.press(pedal, 'FS-6');
    await waitFor(() => expect(talks(engine)).toEqual([true]));
    expect(talk).toHaveAttribute('aria-pressed', 'true');
    // T as well: the pedal still holds it.
    fireEvent.keyDown(document.body, { code: 'KeyT', key: 't' });
    fireEvent.keyUp(document.body, { code: 'KeyT', key: 't' });
    midi.release(pedal, 'FS-6');
    await waitFor(() => expect(talks(engine)).toEqual([true, false]));
    expect(talk).toHaveAttribute('aria-pressed', 'false');

    // Shut by leaving the session mode; not opened from 制作.
    midi.press(pedal, 'FS-6');
    await waitFor(() => expect(talks(engine).at(-1)).toBe(true));
    fireEvent.click(screen.getByTestId('mode-production'));
    await waitFor(() => expect(talks(engine).at(-1)).toBe(false));
    midi.release(pedal, 'FS-6');
    midi.press(pedal, 'FS-6');
    await act(async () => {});
    expect(talks(engine)).toEqual([true, false, true, false]);
  });

  it('opens and shuts by turns on a program change', async () => {
    const engine = fake();
    const program = { kind: 'program', number: 5, channel: 1 } as const;
    const midi = talkOn(program);
    await on(engine, 'running', undefined, midi);
    const talk = screen.getByTestId('talk');
    await waitFor(() => expect(talk).toBeEnabled());
    expect(talk).toHaveTextContent('プログラム 5 · ch1 で開け閉め');
    midi.press(program, 'FS-6');
    await waitFor(() => expect(talks(engine)).toEqual([true]));
    midi.press(program, 'FS-6');
    await waitFor(() => expect(talks(engine)).toEqual([true, false]));
    // Shut by the window losing the focus: the next press opens it.
    midi.press(program, 'FS-6');
    await waitFor(() => expect(talks(engine)).toHaveLength(3));
    fireEvent.blur(window);
    await waitFor(() => expect(talks(engine).at(-1)).toBe(false));
    midi.press(program, 'FS-6');
    await waitFor(() => expect(talks(engine).at(-1)).toBe(true));
  });

  it('has no push to talk without a microphone', async () => {
    const engine = fake({
      settings: { ...DEFAULT_AUDIO_SETTINGS, send: { ...SEND, talk: null } },
    });
    await on(engine);
    const talk = screen.getByTestId('talk');
    await waitFor(() =>
      expect(talk).toHaveTextContent('トークのマイクを選んでください'),
    );
    expect(talk).toBeDisabled();
  });

  it('connects again when SYNCROOM does not listen', async () => {
    const engine = fake();
    await on(engine, 'through');
    expect(
      await screen.findByText('ブリッジが SYNCROOM につながっていません'),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole('button', { name: 'もう一度つなぐ' }),
    );
    await waitFor(() =>
      expect(engine.sends.map((s) => s.on)).toEqual([true, false, true]),
    );
  });

  it('says the bridge is missing until one is chosen', async () => {
    const engine = fake({ bridge: null });
    const openSettings = vi.fn();
    await on(engine, 'running', openSettings);
    const notice = screen.getByRole('alert');
    expect(notice).toHaveTextContent('SYNCROOM のブリッジが見つかりません');
    expect(screen.getByTestId('talk')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '詳しく' }));
    await userEvent.click(
      screen.getByRole('button', { name: '設定 › プラグインで場所を足す' }),
    );
    expect(openSettings).toHaveBeenCalledWith('plugins');
    engine.nextPick(BRIDGE);
    await userEvent.click(
      screen.getByRole('button', { name: 'ファイルを選ぶ' }),
    );
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
  });

  it('tries a crashed bridge again, or gives it up without asking', async () => {
    const engine = fake();
    await on(engine);
    act(() => engine.set({ send: 'crashed' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'もう一度試す' }),
    );
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
    act(() => engine.set({ send: 'crashed' }));
    await userEvent.click(
      await screen.findByRole('button', { name: '併用をやめる' }),
    );
    await waitFor(() => expect(theSwitch()).not.toBeChecked());
  });

  it('puts the output on 48 kHz', async () => {
    const engine = fake({
      settings: {
        ...DEFAULT_AUDIO_SETTINGS,
        output: 'out-ur22c',
        sampleRate: 96000,
        send: SEND,
      },
    });
    await on(engine);
    expect(screen.getByRole('alert')).toHaveTextContent(
      '出力が 96 kHz なので、ブリッジを読み込めません',
    );
    await userEvent.click(
      screen.getByRole('button', { name: '48 kHz に変える' }),
    );
    await waitFor(() => expect(header()).toHaveTextContent('併用中'));
    expect(engine.saved.at(-1)?.sampleRate).toBe(48000);
  });

  it('waits while a take is recorded', async () => {
    const engine = fake();
    await on(engine);
    await act(async () => {
      await engine.recordStart([{ channels: [1] }]);
    });
    await waitFor(() => expect(theSwitch()).toBeDisabled());
    expect(screen.getByText('録音を止めてから')).toBeVisible();
  });
});
