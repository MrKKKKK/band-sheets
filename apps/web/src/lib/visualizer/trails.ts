/**
 * The marks the hits leave in the lanes (#315): each hit with the time it was
 * played at, so the marks stand apart as it was played however late the page
 * hears of it. Changed in place, like the stage.
 */
import type { Pad, PlayedEvent, Zone } from './visualizer';

/** Older ones are above any window. */
const KEEP_MS = 60_000;
const MAX_TRAILS = 2000;
/** A hit that says what the last one really was comes within some 10 ms. */
const SAME_HIT_MS = 100;
/** The page's clock against the app's is the least of the last 10–20 s. */
const CLOCK_MS = 10_000;

export interface Trail {
  pad: Pad;
  zone: Zone;
  velocity: number;
  /** The hi-hat's opening when it was hit, if known. */
  open?: number;
  /** ms of the app's clock. */
  at: number;
}

export interface Trails {
  /** Oldest first. */
  list: Trail[];
  /** Heard − played (ms), the least of this period and of the last one. */
  clock: { least: number; last: number; since: number } | null;
}

export function newTrails(): Trails {
  return { list: [], clock: null };
}

export function trace(trails: Trails, event: PlayedEvent, now: number): void {
  const at = event.at / 1000;
  const late = now - at;
  const c = trails.clock;
  if (!c) trails.clock = { least: late, last: late, since: now };
  else if (now - c.since > CLOCK_MS)
    trails.clock = {
      least: late,
      last: now - c.since > 2 * CLOCK_MS ? late : c.least,
      since: now,
    };
  else c.least = Math.min(c.least, late);

  if (event.type !== 'hit' || !event.pad) return;
  const { pad, velocity, open } = event;
  const { list } = trails;
  const mark = {
    pad,
    zone: event.zone ?? 'head',
    velocity,
    ...(open === undefined ? {} : { open }),
  };
  const last = event.replaces
    ? list.findLastIndex(
        (trail) => trail.pad === pad && at - trail.at < SAME_HIT_MS,
      )
    : -1;
  if (last >= 0) {
    list[last] = { ...mark, at: list[last].at };
    return;
  }
  list.push({ ...mark, at });
  const gone = list.findIndex((trail) => at - trail.at < KEEP_MS);
  list.splice(0, Math.max(gone, list.length - MAX_TRAILS));
}

/** How long ago a mark was played, on the page's clock. */
export function ageOf(trails: Trails, trail: Trail, now: number): number {
  const c = trails.clock;
  return c ? now - trail.at - Math.min(c.least, c.last) : 0;
}
