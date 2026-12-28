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
  /** The lanes from left to right; none = as the pads stand. */
  lanes?: readonly Pad[];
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
  return {
    ...layout,
    places,
    mirrored: !layout.mirrored,
    ...(layout.lanes ? { lanes: layout.lanes.toReversed() } : {}),
  };
}

/** The pads as they were first; lanes with an order of their own keep it. */
export function firstPlaces(layout: SavedLayout): SavedLayout {
  const { lanes } = layout.mirrored ? mirror(layout) : layout;
  return { ...FIRST_LAYOUT, ...(lanes ? { lanes } : {}) };
}

/**
 * The lanes from left to right (the kick has none): in the order chosen, else
 * as the pads stand. One the chosen order lacks (a china hit later) comes last.
 */
export function laneOrder(
  { places, lanes }: SavedLayout,
  china: boolean,
): readonly Pad[] {
  const standing = PADS.filter(
    (pad) => pad !== 'kick' && (pad !== 'china' || china),
  ).sort((a, b) => places[a].x - places[b].x);
  if (!lanes) return standing;
  return [
    ...lanes.filter((pad) => standing.includes(pad)),
    ...standing.filter((pad) => !lanes.includes(pad)),
  ];
}

/**
 * `pad` is the lane number `to` of those shown (the same layout when nothing
 * moves). A china that has not been hit yet keeps its place among the others.
 */
export function moveLane(
  layout: SavedLayout,
  china: boolean,
  pad: Pad,
  to: number,
): SavedLayout {
  const shown = laneOrder(layout, china);
  const over = shown[clamp(to, 0, shown.length - 1)];
  if (over === pad || !shown.includes(pad)) return layout;
  const all = laneOrder(layout, china || !!layout.lanes?.includes('china'));
  const lanes = all
    .filter((other) => other !== pad)
    .toSpliced(all.indexOf(over), 0, pad);
  return { ...layout, lanes };
}

/** A layout read from storage; a pad it lacks or has wrong is where it was first. */
export function readLayout(value: unknown): SavedLayout {
  const v = (value ?? {}) as {
    places?: unknown;
    mirrored?: unknown;
    lanes?: unknown;
  };
  const mirrored = v.mirrored === true;
  const first = mirrored ? mirror(FIRST_LAYOUT).places : DEFAULT_LAYOUT;
  const saved = (v.places ?? {}) as Partial<Record<Pad, Partial<Place>>>;
  const places = { ...first };
  for (const pad of PADS) {
    const p = saved[pad];
    if ([p?.x, p?.y, p?.r].every((n) => Number.isFinite(n)))
      places[pad] = fit(pad, p as Place);
  }
  const order: unknown[] = Array.isArray(v.lanes) ? v.lanes : [];
  const lanes = PADS.filter(
    (pad) => pad !== 'kick' && order.includes(pad),
  ).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return { places, mirrored, ...(lanes.length > 0 ? { lanes } : {}) };
}
