/**
 * What the drum kit shows now (#315): the lights of the last hits, the
 * hi-hat's opening and the notes the kit does not know. Changed in place by
 * `hear` for each event (no React state: fast rolls at 60 fps) and read by
 * `drawKit`. Times are the page's clock (`performance.now()`), in ms.
 */
import type { Pad, Played, Zone } from './visualizer';

/** A hit weaker than this is a ghost note: a dot and a thin ring only. */
export const GHOST = 20;
/** Lights of one pad at once; the oldest give way. */
const MAX_LIGHTS = 4;
/** How long a note the kit does not know shows its 「?」. */
export const UNKNOWN_MS = 900;
/** How fast the hi-hat's plates follow the pedal (time constant). */
const PLATE_MS = 35;

export interface Light {
  zone: Zone;
  /** 1–127. */
  velocity: number;
  start: number;
}

export interface UnknownNote {
  note: number;
  velocity: number;
  count: number;
  at: number;
}

export interface Stage {
  lights: Map<Pad, Light[]>;
  /** The hi-hat's opening; null = the instrument has not told it. */
  open: { from: number; to: number; since: number } | null;
  /** The last note no pad has. */
  unknown: UnknownNote | null;
  /** A pad few kits have is drawn once it was hit. */
  china: boolean;
}

export function newStage(): Stage {
  return { lights: new Map(), open: null, unknown: null, china: false };
}

/** How long a hit stays lit: 0.35 s, up to 0.5 s for the strongest. */
export function lightMs(velocity: number): number {
  return 350 + (150 * velocity) / 127;
}

export function openingAt(stage: Stage, now: number): number | null {
  const o = stage.open;
  if (!o) return null;
  return o.to + (o.from - o.to) * Math.exp(-(now - o.since) / PLATE_MS);
}

export function hear(stage: Stage, played: Played, now: number): void {
  switch (played.type) {
    case 'pedal':
      stage.open = {
        from: openingAt(stage, now) ?? played.open,
        to: played.open,
        since: now,
      };
      return;
    case 'choke':
      stage.lights.delete(played.pad);
      return;
    case 'hit': {
      const { pad, velocity, note } = played;
      if (!pad) {
        stage.unknown = {
          note,
          velocity,
          count: stage.unknown?.note === note ? stage.unknown.count + 1 : 1,
          at: now,
        };
        return;
      }
      if (pad === 'china') stage.china = true;
      if (pad === 'hiHat' && played.open !== undefined) {
        // Drawn as open as it was when hit, at once.
        stage.open = { from: played.open, to: played.open, since: now };
      }
      const lit = (stage.lights.get(pad) ?? []).filter(
        (l) => now - l.start < lightMs(l.velocity),
      );
      const last = played.replaces ? lit.pop() : undefined;
      lit.push({
        zone: played.zone ?? 'head',
        velocity,
        start: last?.start ?? now,
      });
      stage.lights.set(pad, lit.slice(-MAX_LIGHTS));
      return;
    }
    default:
      // Keys: the piano roll's.
      return;
  }
}

/** `note` was given a pad (or is ignored): it is not unknown any more. */
export function known(stage: Stage, note: number): void {
  if (stage.unknown?.note === note) stage.unknown = null;
}

/** Something still moves: another frame is needed. */
export function moving(stage: Stage, now: number): boolean {
  for (const lit of stage.lights.values())
    if (lit.some((l) => now - l.start < lightMs(l.velocity))) return true;
  if (stage.unknown && now - stage.unknown.at < UNKNOWN_MS) return true;
  const o = stage.open;
  return o !== null && o.from !== o.to && now - o.since < PLATE_MS * 6;
}
