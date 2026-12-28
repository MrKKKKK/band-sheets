/**
 * The marks the hits leave in the lanes (#315): each hit with the time it was
 * played at, so the marks stand apart as it was played however late the page
 * hears of it. Changed in place, like the stage.
 */
import { appTime, followClock, KEEP_MS, MAX_KEPT, type Clock } from './flow';
import type { Pad, PlayedEvent, Zone } from './visualizer';

/** A hit that says what the last one really was comes within some 10 ms. */
const SAME_HIT_MS = 100;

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
  clock: Clock | null;
}

export function newTrails(): Trails {
  return { list: [], clock: null };
}

export function trace(trails: Trails, event: PlayedEvent, now: number): void {
  const at = event.at / 1000;
  trails.clock = followClock(trails.clock, at, now);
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
  list.splice(0, Math.max(gone, list.length - MAX_KEPT));
}

/** How long ago a mark was played, on the page's clock. */
export function ageOf(trails: Trails, trail: Trail, now: number): number {
  return appTime(trails.clock, now) - trail.at;
}
