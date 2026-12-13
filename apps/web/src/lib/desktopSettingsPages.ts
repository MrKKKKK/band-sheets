/**
 * The desktop settings' pages (#216 D1-2; canvas 「ICE デスクトップUI案」 ›
 * 設定). `DesktopSettingsDialog` shows them in this order.
 */

import type { MessageKey } from './i18n/i18n';

export type DesktopSettingsPage =
  | 'general'
  | 'sheet'
  | 'audio'
  | 'midi'
  | 'sync'
  | 'ai'
  | 'plugins'
  | 'shortcuts';

export type DesktopSettingsPageInfo = {
  id: DesktopSettingsPage;
  label: MessageKey;
  /** Not built yet: the stage that builds it, and what it will hold. */
  later?: { stage: MessageKey; what: MessageKey };
};

/** The pages in the canvas' order (「ICE デスクトップUI案」 › 設定). */
export const DESKTOP_SETTINGS_PAGES: readonly DesktopSettingsPageInfo[] = [
  {
    id: 'general',
    label: 'settings.page.general',
    later: {
      stage: 'settings.stage.general',
      what: 'settings.what.general',
    },
  },
  { id: 'sheet', label: 'settings.page.sheet' },
  {
    id: 'audio',
    label: 'settings.page.audio',
    later: {
      stage: 'settings.stage.d5',
      what: 'settings.what.audio',
    },
  },
  { id: 'midi', label: 'settings.page.midi' },
  { id: 'sync', label: 'settings.page.sync' },
  {
    id: 'ai',
    label: 'settings.page.ai',
    later: {
      stage: 'settings.stage.d3',
      what: 'settings.what.ai',
    },
  },
  {
    id: 'plugins',
    label: 'settings.page.plugins',
    later: {
      stage: 'settings.stage.d7',
      what: 'settings.what.plugins',
    },
  },
  {
    id: 'shortcuts',
    label: 'settings.page.shortcuts',
    later: {
      stage: 'settings.stage.later',
      what: 'settings.what.shortcuts',
    },
  },
];
