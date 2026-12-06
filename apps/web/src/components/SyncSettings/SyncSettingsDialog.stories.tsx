import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import type {
  DesktopDevices,
  DesktopSettings,
} from '../../lib/sync/desktopSync';
import { SyncSettingsDialog } from './SyncSettingsDialog';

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
  title: 'Sync/SyncSettingsDialog',
  component: SyncSettingsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    settings,
    devices,
    folder: { songs: 12, mainlineOf: () => 12, waiting: false },
    onPickFolder: fn(),
    onStopSync: fn(),
    onSaveProfile: fn(),
    onIncludeOwnChange: fn(),
    onRegister: fn(),
    onUnregister: fn(),
    onClose: fn(),
  },
} satisfies Meta<typeof SyncSettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = (el: HTMLElement) =>
  within(el.ownerDocument.body).findByRole('dialog');

export const WithFolder: Story = {
  play: async ({ canvasElement, args }) => {
    const dialog = within(await dialogOf(canvasElement));
    expect(
      dialog.getByText('Google ドライブ（パソコン版）のフォルダ'),
    ).toBeVisible();
    await userEvent.click(
      dialog.getByRole('button', { name: '確かめて登録する' }),
    );
    expect(args.onRegister).toHaveBeenCalledWith(devices.unregistered[0]);

    // 「本線から外す」 asks first.
    await userEvent.click(dialog.getByRole('button', { name: '本線から外す' }));
    const confirm = within(await dialogOf(canvasElement));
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
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByTestId('sync-folder-path')).toHaveTextContent(
      '選ばれていません',
    );
    expect(dialog.queryByRole('button', { name: '同期をやめる' })).toBeNull();
    await userEvent.click(
      dialog.getByRole('button', { name: 'フォルダを選ぶ…' }),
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
    const dialog = within(await dialogOf(canvasElement));
    expect(dialog.getByTestId('sync-waiting')).toBeVisible();
    // It cannot register others yet.
    expect(
      dialog.queryByRole('button', { name: '確かめて登録する' }),
    ).toBeNull();
    expect(dialog.getByTestId('sync-my-code')).toHaveTextContent('D-9WQ1-HC');
    const owner = dialog.getByLabelText('持ち主の名前');
    await userEvent.clear(owner);
    await userEvent.type(owner, 'けい');
    await userEvent.click(dialog.getByRole('button', { name: '名前を保存' }));
    expect(args.onSaveProfile).toHaveBeenCalledWith('仕事部屋のPC', 'けい');
  },
};

export const Failed: Story = {
  args: { error: '同期フォルダを変えられませんでした。', busy: false },
};
