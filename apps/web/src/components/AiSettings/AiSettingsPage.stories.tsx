import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { createFakeMcp, FAKE_EXE } from '../../lib/mcp/fakeMcp';
import { AiSettingsPage } from './AiSettingsPage';

const meta = {
  title: 'Desktop/AiSettingsPage',
  component: AiSettingsPage,
  parameters: { a11y: { test: 'error' }, layout: 'padded' },
  args: {
    mcp: createFakeMcp(),
    copy: fn(async () => {}),
  },
} satisfies Meta<typeof AiSettingsPage>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The page as the settings dialog shows it (its subsections are h4). */
const pageOf = async (el: HTMLElement) => within(el);

const now = Date.now();

/** Running, with what Claude Code and Gemini did lately. */
export const Running: Story = {
  args: {
    mcp: createFakeMcp({
      recent: [
        {
          at: now - 60_000,
          client: 'claude-code',
          text: '「曲A」の下書き「サビのベース 案1」を作成（1 か所）',
          failed: false,
        },
        {
          at: now - 120_000,
          client: 'claude-code',
          text: '「曲A」を読む',
          failed: false,
        },
        {
          at: now - 300_000,
          client: 'gemini-cli',
          text: 'write_draft が失敗：the mainline has changed since it was read',
          failed: true,
        },
      ],
    }),
  },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    expect(
      within(await page.findByTestId('ai-state')).getByText('動作中'),
    ).toBeVisible();
    expect(page.getByText(`${FAKE_EXE} mcp`)).toBeVisible();
    expect(page.getByText('http://127.0.0.1:37321/mcp')).toBeVisible();
    const recent = page.getByTestId('ai-recent');
    expect(within(recent).getByText('「曲A」を読む')).toBeVisible();
    expect(within(recent).getAllByText('claude-code')).toHaveLength(2);
  },
};

/** 設定をコピー puts the mcpServers JSON on the clipboard and says so. */
export const CopyConfig: Story = {
  play: async ({ canvasElement, args }) => {
    const page = await pageOf(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: '設定をコピー' }),
    );
    expect(args.copy).toHaveBeenCalledWith(
      expect.stringContaining('"mcpServers"'),
    );
    await waitFor(() =>
      expect(page.getByTestId('ai-live')).toHaveTextContent(
        '設定をコピーしました',
      ),
    );
    await userEvent.click(
      page.getByRole('button', { name: 'Claude Code のコマンドをコピー' }),
    );
    expect(args.copy).toHaveBeenLastCalledWith(
      `claude mcp add band-sheets -- ${FAKE_EXE} mcp`,
    );
  },
};

/** The clipboard refused: the text stays on the page to select. */
export const CopyFailed: Story = {
  args: {
    copy: fn(async () => {
      throw new Error('denied');
    }),
  },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    await userEvent.click(
      await page.findByRole('button', { name: '設定をコピー' }),
    );
    await waitFor(() =>
      expect(page.getByTestId('ai-live')).toHaveTextContent(
        'コピーできませんでした',
      ),
    );
    expect(page.getByTestId('ai-config')).toHaveTextContent('mcpServers');
  },
};

/** 37321 was taken: running on a free port, and the page says so. */
export const OtherPort: Story = {
  args: {
    mcp: createFakeMcp({
      url: 'http://127.0.0.1:52345/mcp',
      note: 'ポート 37321 を使えなかったため、ポート 52345 で動いています。URL は起動のたびに変わることがあります（stdio の設定はそのまま使えます）。',
    }),
  },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    expect(await page.findByText('動作中')).toBeVisible();
    expect(page.getByText('http://127.0.0.1:52345/mcp')).toBeVisible();
    expect(page.getByTestId('ai-note')).toHaveTextContent('52345');
  },
};

/** No port at all could be bound: said plainly. */
export const PortTaken: Story = {
  args: {
    mcp: createFakeMcp({
      running: false,
      error:
        'ポートを使えません（37321: Address in use / 0: Address in use）。ほかのアプリが使っていないか確かめてください。',
    }),
  },
  play: async ({ canvasElement }) => {
    const page = await pageOf(canvasElement);
    expect(await page.findByText('止まっています')).toBeVisible();
    expect(page.getByRole('alert')).toHaveTextContent('37321');
    expect(page.getByText('まだありません')).toBeVisible();
  },
};
