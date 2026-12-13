import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { createMemoryStorage, loadDeviceSettings } from '../../lib/storage';
import type {
  DesktopDevices,
  DesktopSettings,
} from '../../lib/sync/desktopSync';
import { MidiSettingsPage } from '../MidiSettings/MidiSettingsPage';
import { SyncSettingsPage } from '../SyncSettings/SyncSettingsPage';
import { DesktopSettingsDialog } from './DesktopSettingsDialog';

const settings: DesktopSettings = {
  root: 'G:\\マイドライブ\\ICE',
  device: 'dhome',
  person: 'p1',
  name: '自宅のデスクトップ',
  owner: 'MrK',
  own: [],
  includeOwnInNew: true,
};

const devices: DesktopDevices = {
  me: {
    device: 'dhome',
    code: 'D-7F3K-Q9',
    name: '自宅のデスクトップ',
    owner: 'MrK',
  },
  own: [],
  unregistered: [],
};

const sync = (
  <SyncSettingsPage
    settings={settings}
    devices={devices}
    folder={{ songs: 12, mainlineOf: () => 12, waiting: false }}
    onPickFolder={fn()}
    onStopSync={fn()}
    onSaveProfile={fn()}
    onIncludeOwnChange={fn()}
    onRegister={fn()}
    onUnregister={fn()}
  />
);

const storage = createMemoryStorage();

const meta = {
  title: 'Desktop/DesktopSettingsDialog',
  component: DesktopSettingsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    onClose: fn(),
    storage,
    sync,
    midi: (
      <MidiSettingsPage
        midi={createFakeMidi({ inputs: ['FS-6 Footswitch'] })}
      />
    ),
  },
} satisfies Meta<typeof DesktopSettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = async (el: HTMLElement) =>
  within(
    await within(el.ownerDocument.body).findByRole('dialog', { name: '設定' }),
  );

/** Opens on 同期・端末; the list follows the canvas. */
export const Sync: Story = {
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    const nav = dialog.getByRole('navigation', { name: '設定の項目' });
    expect(
      within(nav)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      '一般・言語準備中',
      '譜面の表示',
      'オーディオ準備中',
      'MIDI・操作の割り当て',
      '同期・端末',
      'AI 連携（MCP）準備中',
      'プラグイン準備中',
      'ショートカット準備中',
    ]);
    expect(
      within(nav).getByRole('button', { name: '同期・端末' }),
    ).toHaveAttribute('aria-current', 'true');
    expect(dialog.getByTestId('sync-folder-path')).toHaveTextContent(
      'G:\\マイドライブ\\ICE',
    );
  },
};

/** The MIDI page: D2's mappings. */
export const Midi: Story = {
  args: { initialPage: 'midi' },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    expect(await dialog.findByText('FS-6 Footswitch')).toBeVisible();
  },
};

/** 譜面の表示: saved on this device at once. */
export const Sheet: Story = {
  args: { initialPage: 'sheet' },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    await userEvent.click(
      dialog.getByRole('button', { name: '再生と一緒に始める' }),
    );
    expect(loadDeviceSettings(storage).autoStart).toBe('auto');
  },
};

/** A page of a later stage says which stage builds it. */
export const LaterStage: Story = {
  args: { initialPage: 'ai' },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    expect(dialog.getByTestId('settings-later')).toHaveTextContent(
      'この項目は D3 で作ります。',
    );
  },
};
