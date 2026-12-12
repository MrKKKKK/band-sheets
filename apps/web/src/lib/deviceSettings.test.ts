import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEVICE_SETTINGS,
  normalizeDeviceSettings,
  openingNav,
  openingZoom,
  playModeZoom,
} from './deviceSettings';
import { ZOOM_STEPS } from './viewerSettings';

describe('normalizeDeviceSettings', () => {
  it('falls back to the defaults for anything that does not read', () => {
    expect(normalizeDeviceSettings(undefined)).toEqual(DEFAULT_DEVICE_SETTINGS);
    expect(normalizeDeviceSettings([1])).toEqual(DEFAULT_DEVICE_SETTINGS);
    expect(
      normalizeDeviceSettings({
        pageTurn: 'scroll',
        autoStart: 'later',
        fontSize: 'xlarge',
        startScreen: 'list',
      }),
    ).toEqual({
      pageTurn: 'scroll',
      autoStart: 'stopped',
      fontSize: 'xlarge',
      startScreen: 'list',
    });
  });
});

describe('opening state', () => {
  it('opens in auto mode only when chosen, else in the page turn', () => {
    const s = DEFAULT_DEVICE_SETTINGS;
    expect(openingNav(s)).toBe('page');
    expect(openingNav({ ...s, pageTurn: 'scroll' })).toBe('scroll');
    expect(openingNav({ ...s, pageTurn: 'scroll', autoStart: 'auto' })).toBe(
      'auto',
    );
  });

  it('maps every font size to a zoom step', () => {
    for (const fontSize of ['small', 'normal', 'large', 'xlarge'] as const) {
      expect(ZOOM_STEPS).toContain(
        openingZoom({ ...DEFAULT_DEVICE_SETTINGS, fontSize }),
      );
    }
  });

  it('play mode is one step larger, at most the largest', () => {
    expect(playModeZoom(1)).toBe(1.1);
    expect(playModeZoom(1.4)).toBe(1.4);
    expect(playModeZoom(0.95)).toBe(0.95);
  });
});
