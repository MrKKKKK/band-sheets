/**
 * Where the pads of an instrument are (#315, 「配置を直す」): pure changes of
 * a layout, in the units of the 900 × 640 picture. Kept per instrument on
 * this device (`VisualizerSettings.layouts`).
 */
import {
  DEFAULT_LAYOUT,
  KICK_SHAPE,
  KIT_HEIGHT,
  KIT_WIDTH,
  PADS,
  type KitLayout,
  type Place,
} from './kit';
import type { Pad } from './visualizer';

export interface SavedLayout {
  places: KitLayout;
  /** Left and right are swapped (the hi-hat's gauge goes along). */
  mirrored: boolean;
}

export const FIRST_LAYOUT: SavedLayout = {
  places: DEFAULT_LAYOUT,
  mirrored: false,
};

const MIN_SIZE = 0.5;
const MAX_SIZE = 2;

/** A pad's size against the first layout's, in percent. */
export function sizeOf(layout: SavedLayout, pad: Pad): number {
  return Math.round((layout.places[pad].r / DEFAULT_LAYOUT[pad].r) * 100);
}

/** Half the width of a pad with radius `r`. */
export function halfWidth(pad: Pad, r: number): number {
  return pad === 'kick' ? r * KICK_SHAPE : r;
}

const clamp = (v: number, low: number, high: number) =>
  Math.min(high, Math.max(low, v));

/** A place of a sane size whose pad lies inside the picture. */
export function fit(pad: Pad, { x, y, r }: Place): Place {
  const first = DEFAULT_LAYOUT[pad].r;
  const radius = clamp(r, first * MIN_SIZE, first * MAX_SIZE);
  const w = halfWidth(pad, radius);
  return {
    x: clamp(x, w, KIT_WIDTH - w),
    y: clamp(y, radius, KIT_HEIGHT - radius),
    r: radius,
  };
}

export function placePad(
  layout: SavedLayout,
  pad: Pad,
  change: Partial<Place>,
): SavedLayout {
  const place = fit(pad, { ...layout.places[pad], ...change });
  return { ...layout, places: { ...layout.places, [pad]: place } };
}

/** For a left-handed player. */
export function mirror(layout: SavedLayout): SavedLayout {
  const places = { ...layout.places };
  for (const pad of PADS)
    places[pad] = { ...places[pad], x: KIT_WIDTH - places[pad].x };
  return { places, mirrored: !layout.mirrored };
}

/** The lanes from left to right, as the pads stand (the kick has none). */
export function laneOrder(places: KitLayout, china: boolean): Pad[] {
  return PADS.filter(
    (pad) => pad !== 'kick' && (pad !== 'china' || china),
  ).sort((a, b) => places[a].x - places[b].x);
}

/** A layout read from storage; a pad it lacks or has wrong is where it was first. */
export function readLayout(value: unknown): SavedLayout {
  const v = (value ?? {}) as { places?: unknown; mirrored?: unknown };
  const mirrored = v.mirrored === true;
  const first = mirrored ? mirror(FIRST_LAYOUT).places : DEFAULT_LAYOUT;
  const saved = (v.places ?? {}) as Partial<Record<Pad, Partial<Place>>>;
  const places = { ...first };
  for (const pad of PADS) {
    const p = saved[pad];
    if ([p?.x, p?.y, p?.r].every((n) => Number.isFinite(n)))
      places[pad] = fit(pad, p as Place);
  }
  return { places, mirrored };
}
