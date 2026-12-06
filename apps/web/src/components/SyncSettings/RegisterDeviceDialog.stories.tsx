import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { RegisterDeviceDialog } from './RegisterDeviceDialog';

const meta = {
  title: 'Sync/RegisterDeviceDialog',
  component: RegisterDeviceDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    device: {
      device: 'dwork',
      code: 'D-9WQ1-HC',
      name: '仕事部屋のPC',
      owner: 'MrK',
    },
    owner: 'MrK',
    songs: 10,
    includeOwnInNew: true,
    onIncludeOwnChange: fn(),
    onRegister: fn(),
    onCancel: fn(),
  },
} satisfies Meta<typeof RegisterDeviceDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = (el: HTMLElement) =>
  within(el.ownerDocument.body).findByRole('dialog');

export const CompareTheCode: Story = {
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    const go = dialog.getByRole('button', { name: '10曲に登録する' });
    // Off until the person ticks that the codes match.
    expect(go).toBeDisabled();
    await userEvent.click(
      dialog.getByRole('checkbox', { name: '同じコードであることを確かめた' }),
    );
    await userEvent.click(go);
    expect(args.onRegister).toHaveBeenCalledTimes(1);
  },
};

export const NoSongsYet: Story = {
  args: {
    songs: 0,
    owner: '',
    device: { device: 'dx', code: 'D-AAAA-AA', name: null, owner: null },
  },
};

/** While registering, it cannot be left. */
export const Registering: Story = {
  args: { busy: true },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByRole('button', { name: '登録しない' })).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(args.onCancel).not.toHaveBeenCalled();
  },
};
