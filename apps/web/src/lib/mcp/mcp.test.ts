import { describe, expect, it, vi } from 'vitest';
import { accessTime, claudeAddCommand, desktopMcp } from './mcp';
import { fakeStatus } from './fakeMcp';

describe('mcp (#218)', () => {
  it('asks the desktop app for its status', async () => {
    const invoke = vi.fn(async () => fakeStatus());
    const status = await desktopMcp(invoke).status();
    expect(invoke).toHaveBeenCalledWith('mcp_status');
    expect(status.url).toBe('http://127.0.0.1:37321/mcp');
  });

  it('writes the claude mcp add command, quoting paths with spaces', () => {
    expect(claudeAddCommand(fakeStatus({ command: 'C:\\Apps\\bs.exe' }))).toBe(
      'claude mcp add band-sheets -- C:\\Apps\\bs.exe mcp',
    );
    expect(
      claudeAddCommand(fakeStatus({ command: 'C:\\Program Files\\bs.exe' })),
    ).toBe('claude mcp add band-sheets -- "C:\\Program Files\\bs.exe" mcp');
  });

  it('shows the time alone for today', () => {
    const now = new Date(2026, 11, 13, 22, 0).getTime();
    expect(accessTime(new Date(2026, 11, 13, 21, 42).getTime(), now)).toBe(
      '21:42',
    );
    expect(accessTime(new Date(2026, 11, 8, 9, 5).getTime(), now)).toBe(
      '12/08 09:05',
    );
  });
});
