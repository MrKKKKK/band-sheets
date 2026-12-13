import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import type {
  DesktopDevices,
  DesktopSettings,
} from '../../lib/sync/desktopSync';
import { SyncSettingsPage } from './SyncSettingsPage';

const settings: DesktopSettings = {
  root: 'G:\\マイドライブ\\ICE',
  device: 'dhome',
  person: 'p1',
  name: '自宅のデスクトップ',
  owner: 'MrK',
  own: ['dstudio'],
  includeOwnInNew: true,
};

const devices: DesktopDevices = {
  me: {
    device: 'dhome',
    code: 'D-7F3K-Q9',
    name: '自宅のデスクトップ',
    owner: 'MrK',
  },
  own: [
    {
      device: 'dstudio',
      code: 'D-2M8P-LX',
      name: 'スタジオのノートPC',
      owner: 'MrK',
    },
  ],
  unregistered: [
    { device: 'dwork', code: 'D-9WQ1-HC', name: '仕事部屋のPC', owner: 'MrK' },
  ],
};

const meta = {
  title: 'Sync/SyncSettingsPage',
  component: SyncSettingsPage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: {
    settings,
    devices,
    folder: { songs: 12, mainlineOf: () => 12, waiting: false },
    onPickFolder: fn(),
    onStopSync: fn(),
    onSaveProfile: fn(),
    onIncludeOwnChange: fn(),
    onRegister: fn(),
    onUnregister: fn(),
  },
} satisfies Meta<typeof SyncSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

const pageOf = (el: HTMLElement) => within(el);

export const WithFolder: Story = {
  play: async ({ canvasElement, args }) => {
    const page = pageOf(canvasElement);
    expect(
      page.getByText('Google ドライブ（パソコン版）のフォルダ'),
    ).toBeVisible();
    await userEvent.click(
      page.getByRole('button', { name: '確かめて登録する' }),
    );
    expect(args.onRegister).toHaveBeenCalledWith(devices.unregistered[0]);

    // 「本線から外す」 asks first.
    await userEvent.click(page.getByRole('button', { name: '本線から外す' }));
    // The confirm opens over the page (over the settings dialog in the app).
    const confirm = within(
      await within(canvasElement.ownerDocument.body).findByRole('dialog', {
        name: '「スタジオのノートPC」を本線から外しますか？',
      }),
    );
    await userEvent.click(
      confirm.getByRole('button', { name: '本線から外す' }),
    );
    expect(args.onUnregister).toHaveBeenCalledWith(devices.own[0]);
  },
};

export const NoFolder: Story = {
  args: {
    settings: { ...settings, root: null, own: [] },
    devices: { ...devices, own: [], unregistered: [] },
    folder: null,
  },
  play: async ({ canvasElement, args }) => {
    const page = pageOf(canvasElement);
    expect(page.getByTestId('sync-folder-path')).toHaveTextContent(
      '選ばれていません',
    );
    expect(page.queryByRole('button', { name: '同期をやめる' })).toBeNull();
    await userEvent.click(
      page.getByRole('button', { name: 'フォルダを選ぶ…' }),
    );
    expect(args.onPickFolder).toHaveBeenCalled();
  },
};

/** A new device: no song lists it as a mainline writer yet. */
export const WaitingForRegistration: Story = {
  args: {
    settings: { ...settings, device: 'dwork', name: '仕事部屋のPC', own: [] },
    devices: {
      me: devices.unregistered[0],
      own: [],
      unregistered: [devices.me],
    },
    folder: { songs: 3, mainlineOf: () => 0, waiting: true },
  },
  play: async ({ canvasElement, args }) => {
    const page = pageOf(canvasElement);
    expect(page.getByTestId('sync-waiting')).toBeVisible();
    // It cannot register others yet.
    expect(page.queryByRole('button', { name: '確かめて登録する' })).toBeNull();
    expect(page.getByTestId('sync-my-code')).toHaveTextContent('D-9WQ1-HC');
    const owner = page.getByLabelText('持ち主の名前');
    await userEvent.clear(owner);
    await userEvent.type(owner, 'けい');
    await userEvent.click(page.getByRole('button', { name: '名前を保存' }));
    expect(args.onSaveProfile).toHaveBeenCalledWith('仕事部屋のPC', 'けい');
  },
};

export const Failed: Story = {
  args: { error: '同期フォルダを変えられませんでした。', busy: false },
};

/** A song is open in the workspace: the folder stays as it is. */
export const FolderLocked: Story = {
  args: {
    folderLocked:
      '曲を開いているあいだは、同期フォルダを変えられません。一覧に戻ってから変えてください。',
  },
  play: async ({ canvasElement }) => {
    const page = pageOf(canvasElement);
    expect(
      page.getByRole('button', { name: 'フォルダを変える…' }),
    ).toBeDisabled();
    expect(page.getByRole('button', { name: '同期をやめる' })).toBeDisabled();
    expect(page.getByTestId('sync-folder-locked')).toBeVisible();
  },
};
