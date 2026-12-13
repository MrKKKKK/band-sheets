import { describe, expect, it } from 'vitest';
import { DESKTOP_SETTINGS_PAGES } from './desktopSettingsPages';

describe('DESKTOP_SETTINGS_PAGES', () => {
  it("keeps the canvas' order with 譜面の表示 after 一般・言語", () => {
    expect(DESKTOP_SETTINGS_PAGES.map((p) => p.id)).toEqual([
      'general',
      'sheet',
      'audio',
      'midi',
      'sync',
      'ai',
      'plugins',
      'shortcuts',
    ]);
  });

  it('names the stage of every page not built yet', () => {
    const later = Object.fromEntries(
      DESKTOP_SETTINGS_PAGES.flatMap((p) =>
        p.later ? [[p.id, p.later.stage]] : [],
      ),
    );
    expect(later).toEqual({
      general: 'settings.stage.general',
      audio: 'settings.stage.d5',
      ai: 'settings.stage.d3',
      plugins: 'settings.stage.d7',
      shortcuts: 'settings.stage.later',
    });
  });
});
