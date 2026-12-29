/**
 * The chord's name over the piano roll (#342; canvas 「ICE デスクトップUI案」
 * › VizChord): an opaque dark card at the top left, so nothing of a green
 * background stays at its edges, and a ▲ inside the bass's key.
 */
import { BACKGROUNDS, EDGE, type Pen } from './pen';

/** The damper's gauge stands right of the card. */
export const AFTER_CARD = 336;
const LEFT = 34;
const RIGHT = 300;
const NAME_SIZE = 50;
/** The degree is not wider. */
const DEGREE = 140;
const SANS = "'Noto Sans JP', system-ui, sans-serif";
export const CHORD_FONT = `600 ${NAME_SIZE}px 'JetBrains Mono', ${SANS}`;

export interface ChordCard {
  /** As shown (`C♯m7/G♯`); null = no name. */
  name: string | null;
  /** 「Ⅰ · キー C」; '' = not shown. */
  degree: string;
  /** Under the name; '' = nothing. */
  note: string;
}

export function drawChordCard(
  ctx: CanvasRenderingContext2D,
  pen: Pen,
  card: ChordCard,
  small: boolean,
): void {
  const box = (c: CanvasRenderingContext2D) =>
    c.roundRect(16, 16, 300, small ? 78 : 104, 12);
  pen.fill(pen.options.background === 'dark' ? '#1c1f26' : EDGE, 1, box);
  pen.stroke('#2e3340', 1, box);
  ctx.textBaseline = 'alphabetic';
  let room = RIGHT - LEFT;
  if (card.degree && !small) {
    ctx.font = `16px ${SANS}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#a9c3fa';
    ctx.fillText(card.degree, RIGHT, 46, DEGREE);
    room -= Math.min(ctx.measureText(card.degree).width, DEGREE) + 10;
  }
  const name = card.name ?? '—';
  ctx.textAlign = 'left';
  ctx.font = CHORD_FONT;
  const wide = ctx.measureText(name).width;
  if (wide > room)
    ctx.font = CHORD_FONT.replace(
      `${NAME_SIZE}px`,
      `${Math.floor((NAME_SIZE * room) / wide)}px`,
    );
  ctx.fillStyle = card.name === null ? '#596170' : '#e6e8ee';
  ctx.fillText(name, LEFT, small ? 73 : 78);
  if (card.note && !small) {
    ctx.font = `13px ${SANS}`;
    ctx.fillStyle = '#9aa3b2';
    ctx.fillText(card.note, LEFT, 106, RIGHT - LEFT);
  }
}

/** The ▲ near the lower end of a key `wide` units wide, its middle `x`. */
export function drawBassMark(
  ctx: CanvasRenderingContext2D,
  x: number,
  bottom: number,
  wide: number,
): void {
  const half = Math.min(6, wide * 0.42);
  ctx.beginPath();
  ctx.moveTo(x - half, bottom);
  ctx.lineTo(x, bottom - 10);
  ctx.lineTo(x + half, bottom);
  ctx.closePath();
  ctx.setLineDash([]);
  ctx.fillStyle = '#ffd166';
  ctx.fill();
  ctx.strokeStyle = BACKGROUNDS.dark;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
