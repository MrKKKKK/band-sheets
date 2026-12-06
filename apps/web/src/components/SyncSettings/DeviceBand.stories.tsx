import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { DeviceBand } from './DeviceBand';

const meta = {
  title: 'Sync/DeviceBand',
  component: DeviceBand,
  parameters: { a11y: { test: 'error' } },
} satisfies Meta<typeof DeviceBand>;

export default meta;
type Story = StoryObj<typeof meta>;

const work = {
  device: 'dwork',
  code: 'D-9WQ1-HC',
  name: '仕事部屋のPC',
  owner: 'MrK',
};

export const Unregistered: Story = {
  args: {
    kind: 'unregistered',
    devices: [work],
    onRegister: fn(),
    onLater: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('device-band-unregistered')).toHaveTextContent(
      '未登録の端末が 1 台見つかりました：「仕事部屋のPC」（D-9WQ1-HC）',
    );
    await userEvent.click(c.getByRole('button', { name: '確かめて登録する' }));
    if (args.kind === 'unregistered')
      expect(args.onRegister).toHaveBeenCalledWith(work);
  },
};

export const Waiting: Story = {
  args: { kind: 'waiting', code: 'D-9WQ1-HC', onOpenSettings: fn() },
};

/** #162 (the web app): songs received from a linked desktop. */
export const Received: Story = {
  args: {
    kind: 'received',
    count: 2,
    from: '自宅のデスクトップ',
    onClose: fn(),
  },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('device-band-received')).toHaveTextContent(
      '「自宅のデスクトップ」から 2 曲を受け取りました。',
    );
    await userEvent.click(c.getByRole('button', { name: '閉じる' }));
    if (args.kind === 'received') expect(args.onClose).toHaveBeenCalled();
  },
};
