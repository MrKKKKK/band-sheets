import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { createFakeMcp, FAKE_EXE } from '../../lib/mcp/fakeMcp';
import { AiSettingsDialog } from './AiSettingsDialog';

const meta = {
  title: 'Desktop/AiSettingsDialog',
  component: AiSettingsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    open: true,
    onClose: fn(),
    mcp: createFakeMcp(),
    copy: fn(async () => {}),
  },
} satisfies Meta<typeof AiSettingsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const dialogOf = async (el: HTMLElement) =>
  within(
    await within(el.ownerDocument.body).findByRole('dialog', {
      name: 'AI 連携（MCP）',
    }),
  );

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
    const dialog = await dialogOf(canvasElement);
    expect(
      within(await dialog.findByTestId('ai-state')).getByText('動作中'),
    ).toBeVisible();
    expect(dialog.getByText(`${FAKE_EXE} mcp`)).toBeVisible();
    expect(dialog.getByText('http://127.0.0.1:47321/mcp')).toBeVisible();
    const recent = dialog.getByTestId('ai-recent');
    expect(within(recent).getByText('「曲A」を読む')).toBeVisible();
    expect(within(recent).getAllByText('claude-code')).toHaveLength(2);
  },
};

/** 設定をコピー puts the mcpServers JSON on the clipboard and says so. */
export const CopyConfig: Story = {
  play: async ({ canvasElement, args }) => {
    const dialog = await dialogOf(canvasElement);
    await userEvent.click(
      await dialog.findByRole('button', { name: '設定をコピー' }),
    );
    expect(args.copy).toHaveBeenCalledWith(
      expect.stringContaining('"mcpServers"'),
    );
    await waitFor(() =>
      expect(dialog.getByTestId('ai-live')).toHaveTextContent(
        '設定をコピーしました',
      ),
    );
    await userEvent.click(
      dialog.getByRole('button', { name: 'Claude Code のコマンドをコピー' }),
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
    const dialog = await dialogOf(canvasElement);
    await userEvent.click(
      await dialog.findByRole('button', { name: '設定をコピー' }),
    );
    await waitFor(() =>
      expect(dialog.getByTestId('ai-live')).toHaveTextContent(
        'コピーできませんでした',
      ),
    );
    expect(dialog.getByTestId('ai-config')).toHaveTextContent('mcpServers');
  },
};

/** The port is taken by another app: said plainly. */
export const PortTaken: Story = {
  args: {
    mcp: createFakeMcp({
      running: false,
      error:
        'ポート 47321 を使えません（Address in use）。ほかのアプリが使っていないか確かめてください。',
    }),
  },
  play: async ({ canvasElement }) => {
    const dialog = await dialogOf(canvasElement);
    expect(await dialog.findByText('止まっています')).toBeVisible();
    expect(dialog.getByRole('alert')).toHaveTextContent('47321');
    expect(dialog.getByText('まだありません')).toBeVisible();
  },
};
