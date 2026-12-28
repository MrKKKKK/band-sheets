/**
 * Draws a lane per pad (#315; canvas 「ICE デスクトップUI案」 › VizLanes):
 * a hit lights its pad under the line and leaves a mark that flows upwards.
 * What was hit shows by shape: a wide bar = a drum (hollow with spikes = the
 * rim, a short one = the side stick), a diamond = a cymbal (a half circle =
 * the edge, a ringed dot = the cup), a dot = the closed hi-hat, a ring = as
 * far as it is open, a chevron = its pedal, a small dot = a ghost note. The
 * kick is a line across all lanes, behind them.
 *
 * The lanes fill the window; nothing falls from above (what comes is not
 * known).
 */
import { drawUnknown } from './drawKit';
import { isCymbal, KIT_HEIGHT, KIT_WIDTH, PAD_COLORS } from './kit';
import {
  arc,
  BACKGROUNDS,
  circle,
  EDGE,
  isSmall,
  mix,
  Pen,
  type PenOptions,
} from './pen';
import { GHOST, lightMs, openingAt, type Stage } from './stage';
import { ageOf, type Trail, type Trails } from './trails';
import type { Pad } from './visualizer';

/** How far up a mark goes in a second (the picture is about 640 high). */
export const FLOW = { slow: 120, normal: 185, fast: 280 };

/** From the bottom: the line, the pads and the kick. */
const LINE = 92;
const FACE = '#1c1f26';
const GREY = '#596170';
/** Up to here the hi-hat counts as closed. */
const CLOSED = 0.12;

export interface LanesOptions extends PenOptions {
  /** The canvas's size in CSS pixels. */
  width: number;
  height: number;
  /** From left to right, without the kick. */
  lanes: readonly Pad[];
  names: Record<Pad, string>;
  /** Units a second (`FLOW`). */
  flow: number;
}

/** The window in units: at least 900 × 640, wider or higher as it is. */
function sizeIn(o: LanesOptions) {
  const scale = Math.min(o.width / KIT_WIDTH, o.height / KIT_HEIGHT);
  return { scale, w: o.width / scale, h: o.height / scale };
}

/** A mark is still on its way: another frame is needed. */
export function flowing(
  trails: Trails,
  now: number,
  o: Pick<LanesOptions, 'width' | 'height' | 'flow'>,
): boolean {
  const last = trails.list.at(-1);
  if (!last || o.width <= 0 || o.height <= 0) return false;
  const { h } = sizeIn(o as LanesOptions);
  return (ageOf(trails, last, now) / 1000) * o.flow < h;
}

/** 0 … 1: how lit the pad under the line is. */
function litOf(stage: Stage, pad: Pad, now: number): number {
  let lit = 0;
  for (const light of stage.lights.get(pad) ?? []) {
    const left = 1 - (now - light.start) / lightMs(light.velocity);
    if (left <= 0) continue;
    const strength = 0.35 + (0.65 * light.velocity) / 127;
    lit = Math.max(lit, Math.min(1, left * (2 - left)) * strength);
  }
  return lit;
}

function drawPadBox(
  pen: Pen,
  [x, y, w, h]: readonly [number, number, number, number],
  color: string,
  lit: number,
  name: string,
) {
  const box = (c: CanvasRenderingContext2D) => c.roundRect(x, y, w, h, 8);
  const { dim } = pen.options;
  pen.mark(mix2(color, FACE, lit * 0.8), 1, box);
  pen.stroke(color, 1.5 + 2 * lit, box, { a: dim ? 0.3 : 1 });
  if (name)
    pen.label(
      name,
      x + w / 2,
      y + h / 2 + 1,
      12,
      dim ? GREY : lit > 0.45 ? EDGE : '#e6e8ee',
      w - 8,
    );
}

/** As `mix`, but in the #rrggbb it takes. */
function mix2(color: string, under: string, a: number): string {
  const [r, g, b] = mix(color, under, a).match(/\d+/g)!.map(Number);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

function drawMark(pen: Pen, trail: Trail, x: number, y: number) {
  const { pad, zone } = trail;
  const color = PAD_COLORS[pad];
  const v = trail.velocity / 127;
  const shade = 0.5 + 0.5 * v;
  const bar = (w: number, h: number) => (c: CanvasRenderingContext2D) =>
    c.roundRect(x - w / 2, y - h / 2, w, h, h / 2);
  if (zone === 'foot') {
    const w = 9 + 7 * v;
    pen.stroke(
      color,
      2 + 2 * v,
      (c) => {
        c.moveTo(x - w, y - 5);
        c.lineTo(x, y + 5);
        c.lineTo(x + w, y - 5);
      },
      { cap: 'round' },
    );
    return;
  }
  if (trail.velocity < GHOST) {
    pen.mark(color, 0.6, circle(x, y, 4));
    return;
  }
  if (pad === 'hiHat') {
    const open = trail.open ?? 0;
    if (open <= CLOSED) pen.mark(color, shade, circle(x, y, 5 + 4 * v));
    else pen.stroke(color, 1.5 + 2 * v, circle(x, y, 9 + 13 * open));
    return;
  }
  const wide = 34 + 38 * v;
  switch (zone) {
    case 'rim':
      pen.stroke(color, 3, (c) => {
        bar(wide, 14)(c);
        for (const side of [-1, 1]) {
          c.moveTo(x + (side * wide) / 2, y);
          c.lineTo(x + side * (wide / 2 + 7), y);
        }
      });
      return;
    case 'sideStick':
      pen.mark(color, shade, bar(24, 6));
      return;
    case 'edge':
      pen.stroke(color, 2 + 3 * v, arc(x, y + 11, 14 + 8 * v, 180, 360), {
        cap: 'round',
      });
      return;
    case 'cup':
      pen.mark(color, shade, circle(x, y, 6));
      pen.stroke(color, 2, circle(x, y, 9 + 4 * v));
      return;
    default: {
      if (!isCymbal(pad)) {
        pen.mark(color, shade, bar(wide, 9 + 5 * v));
        return;
      }
      const r = 11 + 11 * v;
      pen.mark(color, shade, (c) => {
        c.moveTo(x, y - r);
        c.lineTo(x + r, y);
        c.lineTo(x, y + r);
        c.lineTo(x - r, y);
        c.closePath();
      });
    }
  }
}

/** The whole picture. `ctx` is scaled to CSS pixels. */
export function drawLanes(
  ctx: CanvasRenderingContext2D,
  stage: Stage,
  trails: Trails,
  now: number,
  o: LanesOptions,
): void {
  if (o.width <= 0 || o.height <= 0) return;
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = BACKGROUNDS[o.background];
  ctx.fillRect(0, 0, o.width, o.height);
  const { scale, w, h } = sizeIn(o);
  ctx.scale(scale, scale);
  const pen = new Pen(ctx, o);
  const small = isSmall(o.width, o.height);
  const line = h - LINE;
  const lane = w / o.lanes.length;
  const middle = new Map(
    o.lanes.map((pad, i) => [pad, (i + 0.5) * lane] as const),
  );

  const shown = trails.list
    .map((trail) => ({
      trail,
      y: line - (ageOf(trails, trail, now) / 1000) * o.flow,
    }))
    .filter(({ y }) => y > -40);
  for (const { trail, y } of shown) {
    if (trail.pad !== 'kick') continue;
    const v = trail.velocity / 127;
    const high = trail.velocity < GHOST ? 2 : 3 + 3 * v;
    pen.mark(PAD_COLORS.kick, 0.35 + 0.4 * v, (c) =>
      c.rect(-4, y - high / 2, w + 8, high),
    );
  }
  for (let i = 1; i < o.lanes.length; i++)
    pen.fill('#22262f', 1, (c) => c.rect(i * lane - 0.5, 0, 1, line + 20));
  pen.fill(GREY, o.dim ? 0.5 : 1, (c) => c.rect(0, line - 1, w, 2));
  for (const { trail, y } of shown) {
    const x = middle.get(trail.pad);
    if (x !== undefined) drawMark(pen, trail, x, y);
  }

  o.lanes.forEach((pad, i) =>
    drawPadBox(
      pen,
      [i * lane + 8, line + 12, lane - 16, 34],
      PAD_COLORS[pad],
      litOf(stage, pad, now),
      small ? '' : o.names[pad],
    ),
  );
  drawPadBox(
    pen,
    [8, line + 52, w - 16, 22],
    PAD_COLORS.kick,
    litOf(stage, 'kick', now),
    small ? '' : o.names.kick,
  );

  const open = openingAt(stage, now);
  const hat = o.lanes.indexOf('hiHat');
  if (open !== null && hat >= 0 && !small) {
    const x = hat * lane + 6;
    const top = line - 130;
    pen.stroke(GREY, 1, (c) => c.roundRect(x, top, 8, 110, 4));
    const high = Math.max(6, 110 * open);
    pen.mark(PAD_COLORS.hiHat, 1, (c) =>
      c.roundRect(x, top + 110 - high, 8, high, Math.min(4, high / 2)),
    );
  }
  drawUnknown(ctx, pen, stage, now, w - 50, line - 50);
  ctx.restore();
}
