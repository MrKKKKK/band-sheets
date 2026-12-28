import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { fakeMeters } from '../../lib/engine/fakeEngine';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import { AudioSettingsPage } from './AudioSettingsPage';

const meta = {
  title: 'Desktop/AudioSettingsPage',
  component: AudioSettingsPage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: { engine: createFakeAudioEngine() },
  decorators: [
    (Story) => (
      <div style={{ maxWidth: 900 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AudioSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The default output, then a smaller buffer chosen. */
export const Default: Story = {
  args: { engine: createFakeAudioEngine() },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText('動作中（別プロセス）')).toBeVisible();
    await waitFor(() => expect(page.getByLabelText('バッファ')).toBeEnabled());
    await userEvent.selectOptions(page.getByLabelText('バッファ'), '256');
    await waitFor(() =>
      expect(page.getByTestId('audio-latency')).toHaveTextContent(
        '出力の遅れ 約 5.3 ms',
      ),
    );
    await expect(page.getByRole('radio', { name: 'ASIO' })).toBeDisabled();
  },
};

/** The saved interface is unplugged: the default output plays. */
export const Fallback: Story = {
  args: {
    engine: createFakeAudioEngine({
      settings: {
        output: 'out-gone',
        input: 'in-ur22c',
        sampleRate: null,
        bufferFrames: 128,
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByTestId('audio-fallback')).toBeVisible();
  },
};

/** The input opened alone, with every channel it has (#257). */
export const Exclusive: Story = {
  args: {
    engine: createFakeAudioEngine({
      settings: {
        output: null,
        input: 'in-ur22c',
        sampleRate: null,
        bufferFrames: null,
        inputMode: 'exclusive',
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByText('入力 6 · 出力 2')).toBeVisible();
    await expect(
      page.getByRole('radio', { name: 'WASAPI 排他' }),
    ).toBeChecked();
  },
};

/** Glitches in the last 10 minutes, and the test tone sounding. */
export const Glitches: Story = {
  args: {
    engine: createFakeAudioEngine({
      status: {
        state: 'running',
        meters: { ...fakeMeters(), underruns10m: 3, click: false, loop: null },
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await expect(await page.findByTestId('audio-underruns')).toHaveTextContent(
      '3 回',
    );
    await userEvent.click(
      page.getByRole('button', { name: 'テスト音を鳴らす' }),
    );
    await expect(
      page.getByRole('button', { name: 'テスト音を止める' }),
    ).toHaveAttribute('aria-pressed', 'true');
  },
};

/** What this PC sends to SYNCROOM: the voice is also the talk microphone. */
export const Syncroom: Story = {
  args: {
    engine: createFakeAudioEngine({
      bridge:
        'C:\\Program Files\\Common Files\\VST3\\syncroom_vst_bridge2.vst3',
      settings: {
        output: 'out-ur22c',
        input: 'in-ur22c',
        sampleRate: null,
        bufferFrames: null,
        send: {
          gain: 0,
          backing: false,
          inputs: [
            { channel: 1, gain: 0, pan: -0.2, mute: false },
            { channel: 2, gain: -3, pan: 0, mute: true },
          ],
          talk: { channel: 2, gain: 0 },
        },
      },
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: '入力のレベルを見る' }),
    );
    await expect(await page.findByTestId('talk-note')).toBeVisible();
    await userEvent.click(page.getByRole('switch'));
    await expect(page.getByRole('switch')).toBeChecked();
  },
};
