/**
 * The settings dialog's values (#102, decided 2026-12-12: docs/ice-decisions.md
 * §6 「足りなかった画面」): saved per device, never synced. The sheet settings
 * are the state the viewer and play mode OPEN with; what the toolbar changes
 * afterwards lasts until the song is closed (the per-song viewer settings keep
 * only what depends on the song: parts, transpose, speed, count-in).
 * Pure; persistence lives in `storage.ts`.
 */
import { ZOOM_STEPS, type NavMode } from './viewerSettings';

/** めくり方: one page at a time, or one long sheet. */
export type PageTurn = 'page' | 'scroll';
/** 自動スクロール: open in the page-turn mode, or in auto mode (▶ starts it). */
export type AutoStart = 'stopped' | 'auto';
export type FontSize = 'small' | 'normal' | 'large' | 'xlarge';
/** 開いたときの画面 when not signed in with no songs: the first screen or the list. */
export type StartScreen = 'first' | 'list';

export interface DeviceSettings {
  pageTurn: PageTurn;
  autoStart: AutoStart;
  fontSize: FontSize;
  startScreen: StartScreen;
}

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  pageTurn: 'page',
  autoStart: 'stopped',
  fontSize: 'normal',
  startScreen: 'first',
};

export const FONT_SIZES: readonly FontSize[] = [
  'small',
  'normal',
  'large',
  'xlarge',
];

/** 小 / 標準 / 大 / 特大 as viewer zoom steps (ZOOM_STEPS). */
export const FONT_ZOOM: Record<FontSize, number> = {
  small: 0.9,
  normal: 1,
  large: 1.2,
  xlarge: 1.4,
};

function pick<T extends string>(
  v: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v)
    ? (v as T)
    : fallback;
}

/** Validates stored JSON item by item; anything invalid falls back. */
export function normalizeDeviceSettings(raw: unknown): DeviceSettings {
  const d = DEFAULT_DEVICE_SETTINGS;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  return {
    pageTurn: pick(r.pageTurn, ['page', 'scroll'], d.pageTurn),
    autoStart: pick(r.autoStart, ['stopped', 'auto'], d.autoStart),
    fontSize: pick(r.fontSize, FONT_SIZES, d.fontSize),
    startScreen: pick(r.startScreen, ['first', 'list'], d.startScreen),
  };
}

/** The navigation mode the viewer opens in. */
export function openingNav(s: DeviceSettings): NavMode {
  return s.autoStart === 'auto' ? 'auto' : s.pageTurn;
}

/** The zoom the viewer opens with. */
export function openingZoom(s: DeviceSettings): number {
  return FONT_ZOOM[s.fontSize];
}

/** Play mode shows the sheet one zoom step larger (at most the largest). */
export function playModeZoom(zoom: number): number {
  const i = ZOOM_STEPS.indexOf(zoom);
  if (i < 0) return zoom;
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, i + 1)];
}
