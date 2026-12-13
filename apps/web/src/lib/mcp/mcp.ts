/**
 * AI 連携 (#218, D3): the desktop app's MCP server, as the settings page
 * shows it. `mcp_status` (apps/desktop/src/mcp.rs) answers what it is
 * doing, how an AI client connects and what AIs did lately.
 */
import type { DesktopInvoke } from '../sync/desktopSync';

/** One line of 「最近のアクセス」. `at` is ms since the epoch. */
export interface McpAccess {
  at: number;
  client: string;
  text: string;
  failed: boolean;
}

export interface McpStatus {
  running: boolean;
  /** Why it is not running (no port could be bound). */
  error: string | null;
  /** Running on another port than 37321 (it was taken): the URL may change. */
  note: string | null;
  /** `http://127.0.0.1:37321/mcp`, or the free port taken instead. */
  url: string;
  /** The stdio command (this app's exe) and its arguments (`mcp`). */
  command: string;
  args: string[];
  /** The `mcpServers` JSON Claude Code and Gemini CLI both read. */
  config: string;
  recent: McpAccess[];
}

export interface McpCommands {
  status(): Promise<McpStatus>;
}

export function desktopMcp(invoke: DesktopInvoke): McpCommands {
  return {
    status: () => invoke('mcp_status') as Promise<McpStatus>,
  };
}

/** What an AI may do (the server has only these tools so far). */
export const MCP_PERMISSIONS: readonly { label: string; allowed: string }[] = [
  { label: '曲の一覧と譜面を読む', allowed: '常に許可' },
  {
    label:
      '下書きを作る（受信箱に「AI の下書き」として届く。本線とあなたのレイヤーは変えない）',
    allowed: '常に許可',
  },
];

/** `claude mcp add` for the stdio command, quoted for a shell. */
export function claudeAddCommand(status: McpStatus): string {
  const quote = (s: string) => (/[\s"]/.test(s) ? `"${s}"` : s);
  return `claude mcp add band-sheets -- ${[status.command, ...status.args].map(quote).join(' ')}`;
}

/** `at` (ms) as 「21:42」 today, else 「12/08 21:42」. */
export function accessTime(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const n = new Date(now);
  const two = (v: number) => String(v).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  return sameDay
    ? time
    : `${two(d.getMonth() + 1)}/${two(d.getDate())} ${time}`;
}
