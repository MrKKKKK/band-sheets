import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { createMemoryStorage, loadDeviceSettings } from '../../lib/storage';
import { SettingsDialog } from './SettingsDialog';

const meta = {
  title: 'Sync/SettingsDialog',
  component: SettingsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    onClose: fn(),
    storage: createMemoryStorage(),
    account: {
      configured: true,
      signedIn: true,
      signingIn: false,
      onSignIn: fn(),
      onSignOut: fn(),
    },
    desktopLink: {
      summary: 'つないでいるデスクトップはありません。',
      label: 'デスクトップ版とつなぐ…',
      onOpen: fn(),
    },
  },
} satisfies Meta<typeof SettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = (el: HTMLElement) =>
  within(el.ownerDocument.body).findByRole('dialog', { name: '設定' });

/** 譜面の表示: a choice is saved on this device at once. */
export const SheetDisplay: Story = {
  args: { storage: createMemoryStorage() },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(
      dialog.getByRole('heading', { name: '譜面の表示' }),
    ).toBeInTheDocument();
    const turn = dialog.getByRole('group', { name: 'めくり方' });
    expect(
      within(turn).getByRole('button', { name: 'ページごとに譜めくり' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(
      within(turn).getByRole('button', { name: '縦にスクロール' }),
    );
    await userEvent.click(
      within(dialog.getByRole('group', { name: '文字の大きさ' })).getByRole(
        'button',
        { name: '特大' },
      ),
    );
    await userEvent.click(
      within(dialog.getByRole('group', { name: '自動スクロール' })).getByRole(
        'button',
        { name: '再生と一緒に始める' },
      ),
    );
    expect(loadDeviceSettings(args.storage)).toEqual({
      pageTurn: 'scroll',
      autoStart: 'auto',
      fontSize: 'xlarge',
      startScreen: 'first',
    });
  },
};

/** アカウントと起動: the account and the first screen. */
export const AccountAndStart: Story = {
  args: { storage: createMemoryStorage(), initialSection: 'account' },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByText('Google アカウントでログイン中')).toBeVisible();
    await userEvent.click(dialog.getByRole('button', { name: 'ログアウト' }));
    expect(args.account.onSignOut).toHaveBeenCalledTimes(1);
    await userEvent.click(dialog.getByRole('button', { name: 'すぐ曲一覧' }));
    expect(loadDeviceSettings(args.storage).startScreen).toBe('list');
  },
};

/** Signed out: a login button instead of logout. */
export const SignedOut: Story = {
  args: {
    storage: createMemoryStorage(),
    initialSection: 'account',
    account: {
      configured: true,
      signedIn: false,
      signingIn: false,
      onSignIn: fn(),
      onSignOut: fn(),
    },
  },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    await userEvent.click(dialog.getByRole('button', { name: 'ログイン' }));
    expect(args.account.onSignIn).toHaveBeenCalledTimes(1);
  },
};

/** デスクトップ版とつなぐ: moved here from the account menu (#102). */
export const DesktopLink: Story = {
  args: { storage: createMemoryStorage() },
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    await userEvent.click(
      within(dialog.getByRole('navigation', { name: '設定の項目' })).getByRole(
        'button',
        { name: 'デスクトップ版とつなぐ' },
      ),
    );
    expect(dialog.getByTestId('settings-link-summary')).toHaveTextContent(
      'つないでいるデスクトップはありません。',
    );
    await userEvent.click(
      dialog.getByRole('button', { name: 'デスクトップ版とつなぐ…' }),
    );
    expect(args.desktopLink?.onOpen).toHaveBeenCalledTimes(1);
  },
};

/** Tablet (no linking): two sections only. */
export const WithoutDesktopLink: Story = {
  args: { storage: createMemoryStorage(), desktopLink: undefined },
  play: async ({ canvasElement }) => {
    const dialog = within(await dialogOf(canvasElement));
    const nav = within(dialog.getByRole('navigation', { name: '設定の項目' }));
    expect(nav.getAllByRole('button')).toHaveLength(2);
  },
};
