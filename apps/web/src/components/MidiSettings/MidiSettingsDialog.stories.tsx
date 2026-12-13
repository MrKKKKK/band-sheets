import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { MidiSettingsDialog } from './MidiSettingsDialog';

const pedal = { kind: 'cc', number: 64, channel: 1 } as const;

const meta = {
  title: 'Desktop/MidiSettingsDialog',
  component: MidiSettingsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    onClose: fn(),
    midi: createFakeMidi(),
  },
} satisfies Meta<typeof MidiSettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = async (el: HTMLElement) =>
  within(
    await within(el.ownerDocument.body).findByRole('dialog', {
      name: 'MIDI・操作の割り当て',
    }),
  );

/** Devices found, 次へ already on the footswitch. */
export const Mapped: Story = {
  args: {
    midi: createFakeMidi({
      inputs: ['FS-6 Footswitch', 'nanoKONTROL2'],
      mappings: [
        { action: 'viewer.next', trigger: pedal, device: 'FS-6 Footswitch' },
      ],
    }),
  },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    expect(await dialog.findByText('nanoKONTROL2')).toBeVisible();
    const row = dialog.getByTestId('midi-row-viewer.next');
    expect(within(row).getByText('CC 64 · ch1')).toBeVisible();
    expect(within(row).getByText('FS-6 Footswitch')).toBeVisible();
    expect(
      within(dialog.getByTestId('midi-row-viewer.prev')).getByText(
        '未割り当て',
      ),
    ).toBeVisible();
  },
};

/** 学習 waits for a control, then shows it; × takes it off. */
export const LearnAndClear: Story = {
  args: { midi: createFakeMidi({ inputs: ['FS-6 Footswitch'] }) },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const dialog = await dialogOf(canvasElement);
    await userEvent.click(
      await dialog.findByRole('button', { name: '「前へ」を学習' }),
    );
    expect(
      dialog.getByText('● 学習中：コントローラーを動かしてください…'),
    ).toBeVisible();
    expect(midi.learning()).toBe(true);
    midi.press({ kind: 'cc', number: 65, channel: 1 }, 'FS-6 Footswitch');
    const row = dialog.getByTestId('midi-row-viewer.prev');
    expect(await within(row).findByText('CC 65 · ch1')).toBeVisible();
    await waitFor(() =>
      expect(dialog.getByTestId('midi-live')).toHaveTextContent(
        '「前へ」を CC 65 · ch1 に割り当てました',
      ),
    );
    await userEvent.click(
      dialog.getByRole('button', { name: '「前へ」の割り当てを外す' }),
    );
    expect(await within(row).findByText('未割り当て')).toBeVisible();
  },
};

/** やめる stops learning; nothing is mapped. */
export const CancelLearning: Story = {
  args: { midi: createFakeMidi({ inputs: ['FS-6 Footswitch'] }) },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const dialog = await dialogOf(canvasElement);
    await userEvent.click(
      await dialog.findByRole('button', {
        name: '「次へ（譜めくり・スクロール）」を学習',
      }),
    );
    await userEvent.click(dialog.getByRole('button', { name: 'やめる' }));
    await waitFor(() => expect(midi.learning()).toBe(false));
    expect(
      await within(dialog.getByTestId('midi-row-viewer.next')).findByText(
        '未割り当て',
      ),
    ).toBeVisible();
    expect(dialog.getByTestId('midi-live')).toHaveTextContent(
      '学習をやめました',
    );
  },
};

/** No MIDI device: 機器を探す finds one plugged in afterwards. */
export const NoDeviceThenScan: Story = {
  args: { midi: createFakeMidi() },
  play: async ({ canvasElement, args }) => {
    const midi = args.midi as ReturnType<typeof createFakeMidi>;
    const dialog = await dialogOf(canvasElement);
    expect(await dialog.findByText('見つかりません')).toBeVisible();
    midi.setInputs(['FS-6 Footswitch']);
    await userEvent.click(dialog.getByRole('button', { name: '機器を探す' }));
    expect(await dialog.findByText('FS-6 Footswitch')).toBeVisible();
  },
};

/** MIDI could not be opened: the reason is shown. */
export const OpenError: Story = {
  args: { midi: createFakeMidi({ error: 'MIDI ドライバーがありません' }) },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    expect(await dialog.findByRole('alert')).toHaveTextContent(
      'MIDI ドライバーがありません',
    );
  },
};
