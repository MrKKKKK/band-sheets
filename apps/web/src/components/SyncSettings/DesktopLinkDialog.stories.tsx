import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { useState } from 'react';
import type { DesktopLink, LinkProgress } from '../../lib/sync/desktopLink';
import { DesktopLinkDialog } from './DesktopLinkDialog';

const waiting: DesktopLink = {
  fileId: 'f1',
  code: 'D-H2RT-6C',
  state: 'waiting',
  songs: [],
};
const answered: DesktopLink = {
  fileId: 'f2',
  code: 'D-7K3M-Q2',
  state: 'answered',
  device: 'd1234abcd5678',
  name: '自宅のデスクトップ',
  owner: 'けい',
  songs: [
    { song: 's1' },
    { song: 's2', project: '{}' },
    { song: 's3', project: '{}' },
  ],
};
const linked: DesktopLink = {
  ...answered,
  fileId: 'f3',
  code: 'D-P4WX-8N',
  state: 'linked',
  name: '仕事部屋のPC',
};

const meta = {
  title: 'Sync/DesktopLinkDialog',
  component: DesktopLinkDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    links: [],
    songCount: 14,
    checkedAt: new Date(2026, 11, 6, 14, 32, 10),
    onCreate: fn(async () => true),
    onConfirm: fn(async () => true),
    onRemove: fn(async () => true),
    onPoll: fn(),
    onClose: fn(),
  },
} satisfies Meta<typeof DesktopLinkDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = (el: HTMLElement) =>
  within(el.ownerDocument.body).findByRole('dialog');

/** No link yet: it starts on the code; a code is read however typed. */
export const EnterTheCode: Story = {
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByRole('heading', { name: 'デスクトップ版とつなぐ' }));
    const input = dialog.getByLabelText('デスクトップのコード');
    await waitFor(() => expect(input).toHaveFocus());
    await userEvent.type(input, '7k3m0q');
    await userEvent.click(dialog.getByRole('button', { name: 'つなぐ' }));
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(args.onCreate).not.toHaveBeenCalled();
    await userEvent.clear(input);
    await userEvent.type(input, '7k3mq2{Enter}');
    expect(args.onCreate).toHaveBeenCalledWith('D-7K3M-Q2');
  },
};

/** Created: waits for the desktop's answer, polling every 10 s. */
export const Waiting: Story = {
  args: { links: [waiting] },
  play: async ({ canvasElement }) => {
    const dialog = within(await dialogOf(canvasElement));
    // Opened again: the list first.
    await userEvent.click(
      dialog.getByRole('button', { name: 'ほかのデスクトップとつなぐ…' }),
    );
    const code = within(await dialogOf(canvasElement));
    await userEvent.type(code.getByLabelText('デスクトップのコード'), 'H2RT6C');
    await userEvent.click(code.getByRole('button', { name: 'つなぐ' }));
    const w = within(await dialogOf(canvasElement));
    expect(
      await w.findByRole('heading', {
        name: 'デスクトップ版の返事を待っています',
      }),
    ).toBeVisible();
    expect(w.getByRole('status')).toHaveTextContent('14:32:10');
  },
};

/** Answered: name and code are checked before 「つなぐ」. */
export const ConfirmTheDesktop: Story = {
  args: { links: [answered] },
  play: async ({ canvasElement, args }) => {
    const list = within(await dialogOf(canvasElement));
    await userEvent.click(list.getByRole('button', { name: '確かめてつなぐ' }));
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByText('自宅のデスクトップ')).toBeVisible();
    expect(dialog.getByText('デスクトップで作った 2 曲')).toBeVisible();
    expect(dialog.getByTestId('link-code')).toHaveTextContent('D-7K3M-Q2');
    const go = dialog.getByRole('button', { name: 'つなぐ' });
    expect(go).toBeDisabled();
    await userEvent.click(dialog.getByRole('checkbox'));
    await userEvent.click(go);
    expect(args.onConfirm).toHaveBeenCalledWith(answered);
    await waitFor(() => expect(args.onClose).toHaveBeenCalled());
  },
};

/** Linked desktops: 「つなぐのをやめる」 asks first. */
export const LinkedDesktops: Story = {
  args: { links: [linked, answered, waiting] },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(
      dialog.getByText(/つながっています（14 曲に書けます）/),
    ).toBeVisible();
    await userEvent.click(
      dialog.getByRole('button', { name: 'つなぐのをやめる…' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    const ask = await body.findByRole('dialog', {
      name: '「仕事部屋のPC」とつなぐのをやめますか？',
    });
    await userEvent.click(
      within(ask).getByRole('button', { name: 'つなぐのをやめる' }),
    );
    expect(args.onRemove).toHaveBeenCalledWith(linked);
  },
};

/** While 「つなぐ」 runs, the dialog says which step and how many songs. */
export const LinkingShowsProgress: Story = {
  args: { links: [answered], songCount: 36 },
  render: function Render(args) {
    const [busy, setBusy] = useState(false);
    const [progress, setProgress] = useState<LinkProgress | null>(null);
    return (
      <DesktopLinkDialog
        {...args}
        busy={busy}
        progress={progress}
        onConfirm={async () => {
          setBusy(true);
          setProgress({ step: 'prepare', done: 12, total: 36 });
          return new Promise<boolean>(() => {});
        }}
      />
    );
  },
  play: async ({ canvasElement }) => {
    const list = within(await dialogOf(canvasElement));
    await userEvent.click(list.getByRole('button', { name: '確かめてつなぐ' }));
    const dialog = within(await dialogOf(canvasElement));
    await userEvent.click(dialog.getByRole('checkbox'));
    await userEvent.click(dialog.getByRole('button', { name: 'つなぐ' }));
    expect(
      await dialog.findByText('曲の同期を準備しています（12 / 36 曲）'),
    ).toBeVisible();
    expect(
      dialog.getByRole('button', { name: 'つないでいます…' }),
    ).toBeDisabled();
  },
};

/** While 「つなぐのをやめる」 runs, the same count; cancel waits. */
export const UnlinkingShowsProgress: Story = {
  args: { links: [linked], songCount: 36 },
  render: function Render(args) {
    const [busy, setBusy] = useState(false);
    const [progress, setProgress] = useState<LinkProgress | null>(null);
    return (
      <DesktopLinkDialog
        {...args}
        busy={busy}
        progress={progress}
        onRemove={async () => {
          setBusy(true);
          setProgress({ step: 'unregister', done: 18, total: 36 });
          return new Promise<boolean>(() => {});
        }}
      />
    );
  },
  play: async ({ canvasElement }) => {
    const dialog = within(await dialogOf(canvasElement));
    await userEvent.click(
      dialog.getByRole('button', { name: 'つなぐのをやめる…' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    const ask = within(
      await body.findByRole('dialog', {
        name: '「仕事部屋のPC」とつなぐのをやめますか？',
      }),
    );
    await userEvent.click(
      ask.getByRole('button', { name: 'つなぐのをやめる' }),
    );
    expect(
      await ask.findByText(
        'デスクトップを本線の書き手から外しています（18 / 36 曲）',
      ),
    ).toBeVisible();
    await userEvent.keyboard('{Escape}');
    expect(ask.getByRole('status')).toBeVisible();
  },
};

export const WithError: Story = {
  args: {
    links: [answered],
    error: 'Drive に書けませんでした。接続を確かめて、もう一度試してください。',
  },
};
