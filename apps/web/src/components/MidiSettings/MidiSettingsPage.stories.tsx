import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { MidiSettingsPage } from './MidiSettingsPage';

const pedal = { kind: 'cc', number: 64, channel: 1 } as const;

const meta = {
  title: 'Desktop/MidiSettingsPage',
  component: MidiSettingsPage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: { midi: createFakeMidi() },
} satisfies Meta<typeof MidiSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The page as the settings dialog shows it (its subsections are h4). */
const pageOf = async (el: HTMLElement) => within(el);

/**
 * Devices found, the drums' mute on a nanoKONTROL2 button and 次へ on the
 * footswitch (canvas SetMidi: the session mode's tab first, D5-3b).
 */
export const Mapped: Story = {
  args: {
    midi: createFakeMidi({
      inputs: ['FS-6 Footswitch', 'nanoKONTROL2'],
      mappings: [
        {
          action: 'session.mute.drums',
          trigger: { kind: 'cc', number: 48, channel: 1 },
          device: 'nanoKONTROL2',
        },
        {
          action: 'session.talk',
          trigger: { kind: 'cc', number: 65, channel: 1 },
          device: 'FS-6 Footswitch',
        },
        { action: 'viewer.next', trigger: pedal, device: 'FS-6 Footswitch' },
      ],
    }),
  },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    const drums = await page.findByTestId('midi-row-session.mute.drums');
    expect(await within(drums).findByText('CC 48 · ch1')).toBeVisible();
    expect(within(drums).getByText('nanoKONTROL2')).toBeVisible();
    expect(
      within(page.getByTestId('midi-row-session.scene.rhythm')).getByText(
        '未割り当て',
      ),
    ).toBeVisible();
    const talk = page.getByTestId('midi-row-session.talk');
    expect(talk).toHaveTextContent('トーク（押している間）');
    expect(within(talk).getByText('押している間だけ')).toBeVisible();
    expect(page.getByText(/セッションモードの間だけ効きます/)).toBeVisible();
    await userEvent.click(page.getByRole('tab', { name: 'すべての画面' }));
    const row = page.getByTestId('midi-row-viewer.next');
    expect(within(row).getByText('CC 64 · ch1')).toBeVisible();
    expect(within(row).getByText('FS-6 Footswitch')).toBeVisible();
    expect(
      within(page.getByTestId('midi-row-viewer.prev')).getByText('未割り当て'),
    ).toBeVisible();
  },
};

/** 学習 waits for a control, then shows it; × takes it off. */
export const LearnAndClear: Story = {
  args: { midi: createFakeMidi({ inputs: ['FS-6 Footswitch'] }) },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const page = await pageOf(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: '「次のセクション」を学習' }),
    );
    expect(
      page.getByText('● 学習中：コントローラーを動かしてください…'),
    ).toBeVisible();
    expect(midi.learning()).toBe(true);
    midi.press({ kind: 'cc', number: 65, channel: 1 }, 'FS-6 Footswitch');
    const row = page.getByTestId('midi-row-session.nextSection');
    expect(await within(row).findByText('CC 65 · ch1')).toBeVisible();
    await waitFor(() =>
      expect(page.getByTestId('midi-live')).toHaveTextContent(
        '「次のセクション」を CC 65 · ch1 に割り当てました',
      ),
    );
    await userEvent.click(
      page.getByRole('button', { name: '「次のセクション」の割り当てを外す' }),
    );
    expect(await within(row).findByText('未割り当て')).toBeVisible();
  },
};

/** やめる stops learning; nothing is mapped. */
export const CancelLearning: Story = {
  args: { midi: createFakeMidi({ inputs: ['FS-6 Footswitch'] }) },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const page = await pageOf(canvasElement);
    await userEvent.click(page.getByRole('tab', { name: 'すべての画面' }));
    await userEvent.click(
      await page.findByRole('button', {
        name: '「次へ（譜めくり・スクロール）」を学習',
      }),
    );
    await userEvent.click(page.getByRole('button', { name: 'やめる' }));
    await waitFor(() => expect(midi.learning()).toBe(false));
    expect(
      await within(page.getByTestId('midi-row-viewer.next')).findByText(
        '未割り当て',
      ),
    ).toBeVisible();
    expect(page.getByTestId('midi-live')).toHaveTextContent('学習をやめました');
  },
};

/** No MIDI device: 機器を探す finds one plugged in afterwards. */
export const NoDeviceThenScan: Story = {
  args: { midi: createFakeMidi() },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const page = await pageOf(canvasElement);
    expect(await page.findByText('見つかりません')).toBeVisible();
    midi.setInputs(['FS-6 Footswitch']);
    await userEvent.click(page.getByRole('button', { name: '機器を探す' }));
    expect(await page.findByText('FS-6 Footswitch')).toBeVisible();
  },
};

/** MIDI could not be opened: the reason is shown. */
export const OpenError: Story = {
  args: { midi: createFakeMidi({ error: 'MIDI ドライバーがありません' }) },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    expect(await page.findByRole('alert')).toHaveTextContent(
      'MIDI ドライバーがありません',
    );
  },
};
