import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { createFakePlugins, SAMPLE_FILES } from '../../lib/plugins/fakePlugins';
import { PluginSettingsPage } from './PluginSettingsPage';

const meta = {
  title: 'Desktop/PluginSettingsPage',
  component: PluginSettingsPage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: {
    plugins: createFakePlugins({ files: SAMPLE_FILES }),
  },
} satisfies Meta<typeof PluginSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The canvas: usable plugins, one that got stuck loading, a VST2 file. */
export const Found: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    const table = await page.findByTestId('plugins-table');
    expect(page.getByText('見つかったプラグイン 4')).toBeVisible();
    expect(within(table).getAllByText('使える')).toHaveLength(2);
    expect(within(table).getByText('読み込みで止まった')).toBeVisible();
    expect(within(table).getByText('非対応（VST2）')).toBeVisible();
    expect(within(table).getByText('音源')).toBeVisible();
  },
};

/** 詳細 opens the vendor, id and file under the row. */
export const Details: Story = {
  args: { plugins: createFakePlugins({ files: SAMPLE_FILES }) },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: '「SYNCROOM VST」の詳細' }),
    );
    expect(page.getByText('Yamaha')).toBeVisible();
    expect(page.getByText('0123456789ABCDEF0123456789ABCDEF')).toBeVisible();
  },
};

/** The first search on this device, still running. */
export const Searching: Story = {
  args: {
    plugins: createFakePlugins({
      files: SAMPLE_FILES,
      scannedAt: null,
      manual: true,
    }),
  },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    expect(await page.findByText('探しています（0 / 4）')).toBeVisible();
    expect(page.getByRole('button', { name: 'もう一度探す' })).toBeDisabled();
  },
};

/** A folder added by hand can be taken off; the standard ones cannot. */
export const AddedFolder: Story = {
  args: { plugins: createFakePlugins({ files: SAMPLE_FILES }) },
  play: async ({ canvasElement, args }) => {
    const page = within(canvasElement);
    (args.plugins as ReturnType<typeof createFakePlugins>).nextPick =
      'D:\\Plugins\\CLAP';
    await userEvent.click(
      await page.findByRole('button', { name: 'CLAP の探す場所を足す' }),
    );
    await waitFor(() =>
      expect(
        page.getByRole('button', {
          name: 'D:\\Plugins\\CLAP を探す場所から外す',
        }),
      ).toBeVisible(),
    );
  },
};

/** Nothing found. */
export const NoneFound: Story = {
  args: { plugins: createFakePlugins({ files: [] }) },
  play: async ({ canvasElement }) => {
    const page = within(canvasElement);
    expect(await page.findByTestId('plugins-none')).toHaveTextContent(
      'プラグインは見つかりませんでした',
    );
  },
};
