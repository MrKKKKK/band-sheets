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
      general: '言語ファイル（L1）のあと',
      audio: 'D5',
      ai: 'D3',
      plugins: 'D7',
      shortcuts: 'あとの段',
    });
  });
});
