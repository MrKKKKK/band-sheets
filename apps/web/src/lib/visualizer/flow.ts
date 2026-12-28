/**
 * What the flowing pictures share (#315): the lanes and the piano roll. Marks
 * are placed by the time they were played at (µs of the app's clock), so they
 * stand apart as played however late the page hears of them.
 */
import { KIT_HEIGHT, KIT_WIDTH } from './kit';

/** Older ones are above any window. */
export const KEEP_MS = 60_000;
export const MAX_KEPT = 2000;
/** The page's clock against the app's is the least of the last 10–20 s. */
const CLOCK_MS = 10_000;

/** How far up a mark goes in a second (the picture is about 640 high). */
export const FLOW = { slow: 120, normal: 185, fast: 280 };

/** Heard − played (ms): the least of this period and of the last one. */
export interface Clock {
  least: number;
  last: number;
  since: number;
}

/** The clock after an event played at `at` (ms) was heard at `now`. */
export function followClock(c: Clock | null, at: number, now: number): Clock {
  const late = now - at;
  if (!c) return { least: late, last: late, since: now };
  if (now - c.since > CLOCK_MS)
    return {
      least: late,
      last: now - c.since > 2 * CLOCK_MS ? late : c.least,
      since: now,
    };
  return late < c.least ? { ...c, least: late } : c;
}

/** `now` on the app's clock (ms). */
export function appTime(c: Clock | null, now: number): number {
  return c ? now - Math.min(c.least, c.last) : now;
}

export interface Size {
  /** The canvas's size in CSS pixels. */
  width: number;
  height: number;
}

/** The window in units: at least 900 × 640, wider or higher as it is. */
export function unitsIn({ width, height }: Size) {
  const scale = Math.min(width / KIT_WIDTH, height / KIT_HEIGHT);
  return { scale, w: width / scale, h: height / scale };
}
