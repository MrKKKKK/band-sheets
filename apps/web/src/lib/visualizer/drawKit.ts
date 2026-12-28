/**
 * Draws the drum kit from above on a 2D canvas (#315; canvas 「ICE
 * デスクトップUI案」 › VizHits / VizDetail / VizChroma): lines and flat faces
 * only, no blur. A hit shows its strength by the face's brightness, by how
 * many ripples (drums), frames (kick) or sparks (cymbals) there are and by
 * how wide the lines are; where it landed by shape (a dot = the face, a wide
 * arc = the edge, a filled circle = the cup, a line = the side stick).
 *
 * On green or blue (chroma key) nothing is translucent and every line lies
 * on a dark one, so no green stays at the edges.
 */
import {
  isCymbal,
  KICK_SHAPE,
  KIT_HEIGHT,
  KIT_WIDTH,
  PAD_COLORS,
  PADS,
  type KitLayout,
  type Place,
} from './kit';
import {
  GHOST,
  lightMs,
  openingAt,
  UNKNOWN_MS,
  type Light,
  type Stage,
} from './stage';
import {
  arc,
  BACKGROUNDS,
  circle,
  EDGE,
  isSmall,
  mix,
  Pen as BasePen,
  TAU,
  type PenOptions,
} from './pen';
import type { Pad } from './visualizer';

const UNKNOWN = '#ffb347';

type Pen = BasePen<KitOptions>;

export interface KitOptions extends PenOptions {
  /** The canvas's size in CSS pixels. */
  width: number;
  height: number;
  layout: KitLayout;
  /** The kit is mirrored: the gauge stands on the hi-hat's other side. */
  mirrored: boolean;
  names: Record<Pad, string>;
  /** Beside the hi-hat's gauge, from open to closed. */
  gauge: [string, string, string];
  /** The system asks for less motion: no ripples, sparks or shaking. */
  still: boolean;
}

/** How many ripples or frames (1–3). */
export function ripples(velocity: number): number {
  return velocity < 50 ? 1 : velocity < 100 ? 2 : 3;
}

const easeOut = (p: number) => 1 - (1 - p) * (1 - p);

/** `n` short lines around, from `from` to `to` away from the middle. */
const rays =
  (x: number, y: number, n: number, from: number, to: number, turn: number) =>
  (c: CanvasRenderingContext2D) => {
    for (let i = 0; i < n; i++) {
      const angle = turn + (TAU * i) / n;
      c.moveTo(x + Math.cos(angle) * from, y + Math.sin(angle) * from);
      c.lineTo(x + Math.cos(angle) * to, y + Math.sin(angle) * to);
    }
  };

/** The kick from above, `grow` wider on every side. */
const kickBox = (p: Place, grow: number) => (c: CanvasRenderingContext2D) => {
  const w = p.r * KICK_SHAPE + grow;
  const h = p.r + grow;
  c.roundRect(p.x - w, p.y - h, w * 2, h * 2, Math.max(0, p.r * 0.257 + grow));
};

/** How far the hi-hat's upper plate stands off the lower one. */
function gap(p: Place, open: number | null): number {
  return (p.r / 66) * (4 + 22 * (open ?? 0));
}

function drawPad(pen: Pen, pad: Pad, p: Place, open: number | null) {
  const color = PAD_COLORS[pad];
  const a = pen.options.dim ? 0.3 : 1;
  if (pad === 'kick') {
    pen.stroke(color, 3, kickBox(p, 0), { a });
    pen.stroke(
      color,
      2,
      (c) => {
        c.moveTo(p.x - p.r * 0.59, p.y + p.r * 0.82);
        c.lineTo(p.x + p.r * 0.59, p.y + p.r * 0.82);
      },
      { a },
    );
    return;
  }
  if (pad === 'hiHat') {
    const y = p.y - gap(p, open);
    pen.stroke(color, 3, circle(p.x, p.y, p.r), { a, dash: [4, 4] });
    pen.stroke(color, 3, circle(p.x, y, p.r), { a });
    pen.stroke(color, 3, circle(p.x, y, p.r * 0.2), { a });
    return;
  }
  pen.stroke(color, 3, circle(p.x, p.y, p.r), { a });
  if (!isCymbal(pad)) {
    pen.stroke(color, 1, circle(p.x, p.y, p.r - 7), { a });
    return;
  }
  pen.stroke(color, 1, circle(p.x, p.y, p.r * 0.55), { a, dash: [2, 5] });
  pen.stroke(color, 3, circle(p.x, p.y, p.r * 0.18), { a });
  pen.stroke(color, 1, rays(p.x, p.y, 8, p.r * 0.78, p.r * 0.92, 0), { a });
}

function drawLight(
  pen: Pen,
  pad: Pad,
  place: Place,
  light: Light,
  open: number | null,
  now: number,
) {
  const life = lightMs(light.velocity);
  const p = (now - light.start) / life;
  if (p < 0 || p >= 1) return;
  const color = PAD_COLORS[pad];
  const v = light.velocity / 127;
  const still = pen.options.still;
  const left = 1 - p;
  // Bright at first, then gone quickly.
  const a = left * (2 - left);
  const spread = still ? 0 : easeOut(p);
  const ghost = light.velocity < GHOST;
  const { x, r } = place;
  const y = pad === 'hiHat' ? place.y - gap(place, open) : place.y;
  // An opaque face closes at the end instead of turning into a dark disc.
  const shut = pen.opaque ? Math.min(1, left / 0.4) : 1;
  const face = (0.2 + 0.6 * v) * a;

  if (pad === 'kick') {
    pen.fill(color, face, kickBox(place, -r * (1 - shut) * 0.7));
    if (ghost) {
      pen.stroke(color, 1, kickBox(place, -7), { a });
      return;
    }
    pen.stroke(color, 3 + 2 * v * left, kickBox(place, 0));
    if (still) return;
    for (let i = 0; i < ripples(light.velocity); i++)
      pen.stroke(
        color,
        (3.2 - i) * left,
        kickBox(place, 6 + i * 11 + (6 + i * 5) * spread),
        { a },
      );
    return;
  }

  const cymbal = isCymbal(pad);
  const dot = (dx: number, dy: number) =>
    pen.fill(color, a, circle(x + r * dx, y + r * dy, 4 + 5 * v));
  if (ghost) {
    if (light.zone === 'edge') dot(0, -1);
    else if (light.zone === 'rim') dot(0, 1);
    else if (light.zone === 'sideStick') dot(-0.9, 0.25);
    else if (light.zone === 'cup' || !cymbal) dot(0, 0);
    else if (light.zone === 'foot') dot(0, 1);
    else dot(0.5, -0.15);
    pen.stroke(color, 1, circle(x, y, r + 8), { a });
    return;
  }

  // What lies on the outline ends as wide as the outline, still lit.
  switch (light.zone) {
    case 'rim':
      pen.stroke(color, 3 + 5 * v * left, circle(x, y, r));
      pen.stroke(
        color,
        2,
        rays(x, y, 12, r + 6, r + 10 + 12 * v * (still ? 1 : left), 0),
        {
          a,
        },
      );
      break;
    case 'sideStick':
      pen.stroke(color, 3 + 5 * v * left, arc(x, y, r, 110, 200), {
        cap: 'round',
      });
      pen.stroke(
        color,
        4,
        (c) => {
          c.moveTo(x - r * 0.95, y + r * 0.25);
          c.lineTo(x + r * 0.37, y - r * 0.05);
        },
        { cap: 'round', a },
      );
      break;
    case 'edge':
      pen.stroke(color, 3 + 8 * v * left, arc(x, y, r, 200, 340), {
        cap: 'round',
      });
      break;
    case 'cup':
      pen.fill(color, a, circle(x, y, r * 0.2));
      pen.stroke(color, 2, circle(x, y, r * 0.27), { a });
      break;
    case 'foot': {
      const under = place.y + r + 8;
      pen.stroke(
        color,
        4,
        (c) => {
          for (const side of [-1, 1]) {
            c.moveTo(x + side * (r - 6), y);
            c.lineTo(x + side * (r + 9), y);
          }
          c.moveTo(x - 11, under);
          c.lineTo(x, under + 11);
          c.lineTo(x + 11, under);
        },
        { cap: 'round', a },
      );
      break;
    }
    default:
      pen.fill(color, face, circle(x, y, (r - 2) * shut));
      if (cymbal) dot(0.5, -0.15);
      else dot(0, 0);
  }
  if (still) {
    if (light.zone !== 'rim')
      pen.stroke(color, 3 + 3 * v * left, circle(x, y, r));
    return;
  }

  if (!cymbal) {
    const n = light.zone === 'sideStick' ? 1 : ripples(light.velocity);
    for (let i = 0; i < n; i++)
      pen.stroke(
        color,
        (3.4 - i) * left,
        circle(x, y, r + 6 + i * 11 + (6 + i * 8) * spread),
        { a },
      );
    return;
  }
  // Two outlines swing against each other for 0.3 s.
  const t = now - light.start;
  if (t < 300) {
    const swing = (3 + 8 * v) * (1 - t / 300) * Math.cos((t / 1000) * TAU * 11);
    for (const side of [-1, 1])
      pen.stroke(
        color,
        1.2,
        circle(x + side * swing, y - side * swing * 0.4, r),
        { a },
      );
  }
  const n = light.velocity < 50 ? 5 : light.velocity < 100 ? 9 : 13;
  const from = r + 8 + (6 + 10 * v) * spread;
  pen.stroke(
    color,
    2,
    rays(x, y, n, from, from + (6 + 20 * v) * (1 - 0.6 * spread), 0.17),
    { cap: 'round', a },
  );
}

function drawGauge(pen: Pen, p: Place, open: number, pedal: number) {
  const color = PAD_COLORS.hiHat;
  const height = 120;
  const side = pen.options.mirrored ? 1 : -1;
  const x = p.x + side * (p.r + 29) - 5;
  const top = p.y - height / 2;
  pen.stroke('#596170', 1.5, (c) => c.roundRect(x, top, 10, height, 5));
  pen.fill(color, 1, (c) => {
    const h = Math.max(6, height * open);
    c.roundRect(x, top + height - h, 10, h, Math.min(5, h / 2));
  });
  pen.options.gauge.forEach((name, i) =>
    pen.text(
      name,
      side < 0 ? x - 6 : x + 16,
      top + 4 + (i * (height - 4)) / 2,
      10,
      side < 0 ? 'right' : 'left',
    ),
  );
  // How far down the pedal is, in quarters.
  for (let i = 0; i < 4; i++) {
    const box = (c: CanvasRenderingContext2D) =>
      c.roundRect(x - 10 + i * 8, top + height + 12, 6, 10, 1);
    pen.stroke(color, 1, box);
    if (i < pedal) pen.fill(color, 1, box);
  }
}

/** 「?」 for a note no pad has. */
export function drawUnknown(
  ctx: CanvasRenderingContext2D,
  pen: BasePen,
  stage: Stage,
  now: number,
  x: number,
  y: number,
): void {
  const unknown = stage.unknown;
  if (unknown && now - unknown.at < UNKNOWN_MS) {
    const a = 1 - (now - unknown.at) / UNKNOWN_MS;
    pen.stroke(UNKNOWN, 3, circle(x, y, 40), { a, dash: [8, 6] });
    // On green or blue it shrinks instead of fading.
    const size = pen.opaque ? 36 * Math.sqrt(a) : 36;
    ctx.font = `700 ${size}px 'Noto Sans JP', system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (pen.opaque) {
      ctx.setLineDash([]);
      ctx.lineJoin = 'round';
      ctx.strokeStyle = EDGE;
      ctx.lineWidth = 5;
      ctx.strokeText('?', x, y + 2);
    }
    ctx.fillStyle = pen.opaque ? UNKNOWN : mix(UNKNOWN, BACKGROUNDS.dark, a);
    ctx.fillText('?', x, y + 2);
  }
}

/** The whole picture. `ctx` is scaled to CSS pixels. */
export function drawKit(
  ctx: CanvasRenderingContext2D,
  stage: Stage,
  now: number,
  o: KitOptions,
): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = BACKGROUNDS[o.background];
  ctx.fillRect(0, 0, o.width, o.height);
  const scale = Math.min(o.width / KIT_WIDTH, o.height / KIT_HEIGHT);
  ctx.translate(
    (o.width - KIT_WIDTH * scale) / 2,
    (o.height - KIT_HEIGHT * scale) / 2,
  );
  ctx.scale(scale, scale);
  const pen = new BasePen(ctx, o);
  const open = openingAt(stage, now);
  const pads = PADS.filter((pad) => pad !== 'china' || stage.china);
  const lights = (pad: Pad) => {
    for (const light of stage.lights.get(pad) ?? [])
      drawLight(pen, pad, o.layout[pad], light, open, now);
  };
  // The kick lies under the others, lit or not.
  drawPad(pen, 'kick', o.layout.kick, open);
  lights('kick');
  const others = pads.filter((pad) => pad !== 'kick');
  for (const pad of others) drawPad(pen, pad, o.layout[pad], open);
  for (const pad of others) lights(pad);

  if (!isSmall(o.width, o.height)) {
    for (const pad of pads) {
      const p = o.layout[pad];
      const above = p.y - p.r - 14;
      const below = p.y + p.r + (pad === 'kick' ? 25 : 18);
      // Above what is far away, below what is near, never off the picture.
      const y =
        (p.y < 330 && above > 8) || below > KIT_HEIGHT - 8 ? above : below;
      pen.text(o.names[pad], p.x, y, 12, 'center');
    }
    if (open !== null)
      drawGauge(
        pen,
        o.layout.hiHat,
        open,
        Math.round((1 - (stage.open?.to ?? open)) * 4),
      );
  }

  drawUnknown(ctx, pen, stage, now, 820, 575);
  ctx.restore();
}
