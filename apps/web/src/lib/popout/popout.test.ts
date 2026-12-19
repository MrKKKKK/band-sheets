import { describe, expect, it, vi } from 'vitest';
import {
  desktopPopout,
  hostChannel,
  isHostMessage,
  isPanelMessage,
  panelChannel,
  type HostMessage,
  type PanelMessage,
} from './popout';
import { createFakeChannels } from './fakePopout';

describe('popout commands (#231 D5-3c)', () => {
  it('calls the popout_* commands', async () => {
    const invoke = vi.fn(async () => undefined);
    const p = desktopPopout(invoke);
    await p.open();
    await p.setOnTop(true);
    await p.setFullscreen(false);
    await p.isOpen();
    await p.settings();
    await p.close();
    expect(invoke.mock.calls).toEqual([
      ['popout_open', undefined],
      ['popout_set_on_top', { on: true }],
      ['popout_set_fullscreen', { on: false }],
      ['popout_is_open', undefined],
      ['popout_settings', undefined],
      ['popout_close', undefined],
    ]);
  });
});

describe('popout messages', () => {
  it('tells the two ends apart and checks a seek', () => {
    expect(isPanelMessage({ type: 'hello' })).toBe(true);
    expect(isPanelMessage({ type: 'seek', tick: 960 })).toBe(true);
    expect(isPanelMessage({ type: 'seek', tick: -1 })).toBe(false);
    expect(isPanelMessage({ type: 'seek', tick: 'x' })).toBe(false);
    expect(isPanelMessage({ type: 'song' })).toBe(false);
    expect(isPanelMessage(null)).toBe(false);
    expect(isHostMessage({ type: 'viewer', action: 'viewer.next' })).toBe(true);
    expect(isHostMessage({ type: 'hello' })).toBe(false);
  });

  it('carries each end only what the other sends', async () => {
    const channels = createFakeChannels();
    const host = hostChannel(channels);
    const panel = panelChannel(channels);
    const atHost: PanelMessage[] = [];
    const atPanel: HostMessage[] = [];
    host.listen((m) => atHost.push(m));
    panel.listen((m) => atPanel.push(m));
    panel.post({ type: 'hello' });
    host.post({ type: 'viewer', action: 'viewer.prev' });
    await Promise.resolve();
    await Promise.resolve();
    expect(atHost).toEqual([{ type: 'hello' }]);
    expect(atPanel).toEqual([{ type: 'viewer', action: 'viewer.prev' }]);
    host.close();
    panel.close();
  });
});
