import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import {
  FAKE_HELLO,
  createFakeEngine,
  fakeMeters,
} from '../../lib/engine/fakeEngine';
import { AudioEnginePage } from './AudioEnginePage';

const meta = {
  title: 'Desktop/AudioEnginePage',
  component: AudioEnginePage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: { engine: createFakeEngine() },
} satisfies Meta<typeof AudioEnginePage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Playing: two projects in one master, each with its meter. */
export const Playing: Story = {
  args: {
    engine: createFakeEngine({
      state: 'running',
      hello: FAKE_HELLO,
      meters: fakeMeters({
        playing: true,
        seconds: 5.25,
        master: [0.4, 0.4],
        projects: { 'spike-a': [0.5, 0.5], 'spike-b': [0.06, 0.06] },
      }),
    }),
  },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement);
    expect(
      within(await page.findByTestId('engine-state')).getByText('動作中'),
    ).toBeVisible();
    expect(page.getByTestId('engine-buffer')).toHaveTextContent(
      '480 フレーム（10.0 ms）',
    );
    expect(page.getByTestId('engine-position')).toHaveTextContent(
      '3 小節 3 拍目 ・ 0:05.3',
    );
    expect(
      page.getByRole('meter', { name: 'マスター のレベル' }),
    ).toHaveAttribute('aria-valuetext', '−8 dB');
    expect(page.getByRole('button', { name: '▶ 再生' })).toBeDisabled();
    await userEvent.click(
      within(page.getByTestId('engine-project-spike-b')).getByRole('checkbox', {
        name: /テスト音/,
      }),
    );
    const fake = args.engine as ReturnType<typeof createFakeEngine>;
    await waitFor(() =>
      expect(fake.calls.at(-1)).toEqual({
        method: 'project.set',
        params: { id: 'spike-b', tone: true },
      }),
    );
    // The click is the transport's (one metronome for every project),
    // turned on when the page starts the engine.
    const click = page.getByRole('checkbox', { name: 'クリック' });
    await waitFor(() => expect(click).toBeChecked());
    await userEvent.click(click);
    await waitFor(() =>
      expect(fake.calls.at(-1)).toEqual({
        method: 'transport.click',
        params: { on: false },
      }),
    );
    await waitFor(() => expect(click).not.toBeChecked());
  },
};

/** 「エンジンを落とす」: the page stays and says the engine is coming back. */
export const CrashTest: Story = {
  args: {
    engine: createFakeEngine({ state: 'running', hello: FAKE_HELLO }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: 'エンジンを落とす（試験）' }),
    );
    await waitFor(() =>
      expect(page.getByTestId('engine-state')).toHaveTextContent(
        '再起動しています',
      ),
    );
    expect(page.getByTestId('engine-crashes')).toHaveTextContent('1 回');
    expect(page.getByTestId('engine-crashes')).toHaveTextContent('0xC0000409');
    await waitFor(() =>
      expect(page.getByTestId('engine-live')).toHaveTextContent(
        'エンジンが落ちました',
      ),
    );
    expect(page.getByRole('button', { name: '▶ 再生' })).toBeDisabled();
  },
};

const slowToDie = createFakeEngine({ state: 'running', hello: FAKE_HELLO });

/**
 * The crash is seen only later (in the app, Windows holds a crashed engine
 * until the desktop notices its silence): 「落とす」 stays off meanwhile,
 * so it is not pressed again, and comes back once the engine runs again.
 */
export const CrashSeenLate: Story = {
  args: {
    engine: {
      ...slowToDie,
      call: async (method, params) =>
        method === 'debug.crash' ? {} : slowToDie.call(method, params),
    },
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const crash = await page.findByRole('button', {
      name: 'エンジンを落とす（試験）',
    });
    await waitFor(() => expect(crash).toBeEnabled());
    await userEvent.click(crash);
    await waitFor(() => expect(crash).toBeDisabled());
    expect(page.getByTestId('engine-state')).toHaveTextContent('動作中');
    slowToDie.set({
      state: 'restarting',
      crashes: 1,
      lastExit: '応答がなくなりました',
    });
    await waitFor(() =>
      expect(page.getByTestId('engine-state')).toHaveTextContent(
        '再起動しています',
      ),
    );
    slowToDie.set({ state: 'running' });
    await waitFor(() => expect(crash).toBeEnabled());
  },
};

/** Down after crashing too often: 再起動 brings it back. */
export const Down: Story = {
  args: {
    engine: createFakeEngine({
      state: 'down',
      crashes: 4,
      lastExit: '終了しました（コード 0xC0000409）',
      restartMs: 340,
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    expect(await page.findByText(/再起動を待っています/)).toBeVisible();
    await userEvent.click(page.getByRole('button', { name: '再起動' }));
    await waitFor(() =>
      expect(page.getByTestId('engine-state')).toHaveTextContent('動作中'),
    );
  },
};

/** No output device: the engine runs and says why; nothing can play. */
export const NoOutput: Story = {
  args: {
    engine: createFakeEngine({
      state: 'running',
      hello: { ...FAKE_HELLO, device: '', error: 'no output device' },
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    expect(await page.findByTestId('engine-output')).toHaveTextContent(
      'no output device',
    );
    expect(page.getByRole('button', { name: '▶ 再生' })).toBeDisabled();
  },
};
