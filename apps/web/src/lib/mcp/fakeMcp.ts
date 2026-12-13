/** The `mcp_status` command in memory, for tests and stories. */
import type { McpAccess, McpCommands, McpStatus } from './mcp';

export const FAKE_EXE =
  'C:\\Users\\me\\AppData\\Local\\band-sheets\\band-sheets.exe';

export function fakeStatus(over: Partial<McpStatus> = {}): McpStatus {
  return {
    running: true,
    error: null,
    note: null,
    url: 'http://127.0.0.1:37321/mcp',
    command: FAKE_EXE,
    args: ['mcp'],
    config: JSON.stringify(
      { mcpServers: { 'band-sheets': { command: FAKE_EXE, args: ['mcp'] } } },
      null,
      2,
    ),
    recent: [],
    ...over,
  };
}

export interface FakeMcp extends McpCommands {
  /** An AI did something (newest first, like the app's log). */
  access(entry: McpAccess): void;
}

export function createFakeMcp(over: Partial<McpStatus> = {}): FakeMcp {
  const state = fakeStatus(over);
  return {
    status: async () => ({ ...state, recent: [...state.recent] }),
    access: (entry) => {
      state.recent = [entry, ...state.recent];
    },
  };
}
