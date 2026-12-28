/**
 * What the visualizer's pictures are drawn with (#315): lines, faces and
 * text for a dark background, and for green or blue (chroma key), where
 * nothing is translucent and every line lies on a dark one, so no green stays
 * at the edges.
 */
export type Background = 'dark' | 'green' | 'blue';

export const BACKGROUNDS: Record<Background, string> = {
  dark: '#0e1014',
  green: '#00b140',
  blue: '#0047bb',
};

export const EDGE = '#0b0c10';
const NAME = '#9aa3b2';
export const TAU = Math.PI * 2;

export interface PenOptions {
  background: Background;
  /** No instrument: the picture is dim. */
  dim: boolean;
}

/** Too small for names and gauges. */
export function isSmall(width: number, height: number): boolean {
  return width < 560 || height < 420;
}

/** `color` over `under`, `a` = 0 … 1 (opaque). */
export function mix(color: string, under: string, a: number): string {
  const part = (hex: string, i: number) =>
    parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  const c = [0, 1, 2].map((i) =>
    Math.round(part(under, i) + (part(color, i) - part(under, i)) * a),
  );
  return `rgb(${c.join(', ')})`;
}

export class Pen<O extends PenOptions = PenOptions> {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly o: O;
  private readonly keyed: boolean;

  constructor(ctx: CanvasRenderingContext2D, o: O) {
    this.ctx = ctx;
    this.o = o;
    this.keyed = o.background !== 'dark';
  }

  private path(build: (ctx: CanvasRenderingContext2D) => void) {
    this.ctx.beginPath();
    build(this.ctx);
  }

  /** `a` = how lit it is (1 = the full colour). */
  stroke(
    color: string,
    width: number,
    build: (ctx: CanvasRenderingContext2D) => void,
    { a = 1, dash = [] as number[], cap = 'butt' as CanvasLineCap } = {},
  ) {
    const { ctx } = this;
    if (width <= 0 || a <= 0) return;
    ctx.setLineDash(dash);
    ctx.lineCap = cap;
    this.path(build);
    if (this.keyed) {
      // Going out it gets thinner, not darker (the line under it is lit);
      // only a kit without its instrument is dark.
      const thin = this.o.dim ? 1 : a;
      ctx.strokeStyle = EDGE;
      ctx.lineWidth = (width + 3) * thin;
      ctx.stroke();
      ctx.strokeStyle = this.o.dim ? mix(color, EDGE, a) : color;
      ctx.lineWidth = width * thin;
      ctx.stroke();
      return;
    }
    ctx.globalAlpha = a;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  fill(
    color: string,
    a: number,
    build: (ctx: CanvasRenderingContext2D) => void,
  ) {
    const { ctx } = this;
    if (a <= 0) return;
    this.path(build);
    if (this.keyed) {
      ctx.fillStyle = mix(color, EDGE, a);
      ctx.fill();
      return;
    }
    // Over the lines below: they stay seen as it fades.
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  text(
    text: string,
    x: number,
    y: number,
    size: number,
    align: CanvasTextAlign,
  ) {
    const { ctx } = this;
    ctx.font = `${size}px 'Noto Sans JP', system-ui, sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    if (this.keyed) {
      const w = ctx.measureText(text).width + size;
      const left =
        align === 'center'
          ? x - w / 2
          : align === 'right'
            ? x - w + size / 2
            : x - size / 2;
      this.path((c) => c.roundRect(left, y - size * 0.8, w, size * 1.6, size));
      ctx.fillStyle = EDGE;
      ctx.fill();
    }
    ctx.fillStyle = this.keyed ? '#ffffff' : NAME;
    ctx.fillText(text, x, y);
  }

  /**
   * A small opaque face, `shade` = how bright (0 … 1): what flows over lines
   * and other marks.
   */
  mark(
    color: string,
    shade: number,
    build: (ctx: CanvasRenderingContext2D) => void,
  ) {
    const { ctx } = this;
    this.path(build);
    if (this.keyed) {
      ctx.setLineDash([]);
      ctx.strokeStyle = EDGE;
      ctx.lineWidth = 3;
      ctx.stroke();
    }
    ctx.fillStyle = mix(color, BACKGROUNDS.dark, shade);
    ctx.fill();
  }

  /** Text on a face of its own, not wider than `room`. */
  label(
    text: string,
    x: number,
    y: number,
    size: number,
    color: string,
    room: number,
  ) {
    const { ctx } = this;
    ctx.font = `500 ${size}px 'Noto Sans JP', system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, x, y, room);
  }

  /** Nothing drawn before shows through a face on green or blue. */
  get opaque(): boolean {
    return this.keyed;
  }

  get options(): O {
    return this.o;
  }
}

export const circle =
  (x: number, y: number, r: number) => (c: CanvasRenderingContext2D) => {
    c.moveTo(x + r, y);
    c.arc(x, y, Math.max(r, 0), 0, TAU);
  };

export const arc =
  (x: number, y: number, r: number, from: number, to: number) =>
  (c: CanvasRenderingContext2D) =>
    c.arc(x, y, r, (from * Math.PI) / 180, (to * Math.PI) / 180);
