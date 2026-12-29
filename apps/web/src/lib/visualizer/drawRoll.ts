/**
 * Draws the piano roll (#315; canvas 「ICE デスクトップUI案」 › VizPiano): the
 * keyboard below, and for every note a band that grows out of its key while
 * it is down and then flows upwards. What only the damper still holds goes on
 * hatched inside an outline. How hard it was hit shows by brightness.
 */
import { degreeOf, showChord } from '../engine/chordName';
import { displayKey } from '../transpose';
import { AFTER_CARD, drawBassMark, drawChordCard } from './drawChord';
import { appTime, unitsIn, type Size } from './flow';
import { BACKGROUNDS, EDGE, isSmall, mix, Pen, type PenOptions } from './pen';
import { endOf, type Note, type Roll } from './roll';

const KEYS = 100;
const BLACK_KEYS = 62;
const COLOR = '#7ee0ff';
const DAMPER = '#ffd166';
/** A piano's 88 keys. */
const LOWEST = 21;
const HIGHEST = 108;
/** The one of key 127. */
const HIGHEST_OCTAVE = 10;

export interface RollOptions extends PenOptions, Size {
  /** Units a second (`FLOW`). */
  flow: number;
  /** The whole keyboard, or the octaves played. */
  range: 'all' | 'played';
  /** Over the damper's gauge. */
  damper: string;
  /** The chord's name; null = not shown. */
  chord: ChordOptions | null;
}

export interface ChordOptions {
  /** The open song's key (`parseKey`); null = not known. */
  key: string | null;
  /** The root's degree in that key, too. */
  degree: boolean;
  /** 「キー {key}」, 「ベース ▲」 and 「コードとして読めない」. */
  keyName(key: string): string;
  bass: string;
  unreadable: string;
}

const isBlack = (key: number) => [1, 3, 6, 8, 10].includes(key % 12);
/** How many white keys lie below `key` (from C −1). */
const whites = (key: number) =>
  Math.floor(key / 12) * 7 + [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6][key % 12];

/** The keys shown: from a white one to a white one. */
export function shownKeys(
  roll: Roll,
  range: RollOptions['range'],
): [number, number] {
  const played = roll.range;
  if (range === 'all' || !played) {
    let low = Math.min(LOWEST, played?.[0] ?? LOWEST);
    let high = Math.max(HIGHEST, played?.[1] ?? HIGHEST);
    if (isBlack(low)) low -= 1;
    if (isBlack(high)) high += 1;
    return [low, high];
  }
  // Whole octaves, three at least, so the picture seldom changes.
  let low = Math.floor(played[0] / 12);
  let high = Math.floor(played[1] / 12);
  while (high - low < 2) {
    const below = (played[0] + played[1]) / 12 < low + high + 1;
    if (low > 0 && (below || high >= HIGHEST_OCTAVE)) low--;
    else high++;
  }
  return [low * 12, Math.min(127, high * 12 + 11)];
}

/** Where a key is: its left side and width. */
function placeOf(key: number, low: number, white: number): [number, number] {
  const x = (whites(key) - whites(low)) * white;
  return isBlack(key)
    ? [x - white * 0.32, white * 0.64]
    : [x + white * 0.03, white * 0.94];
}

export function drawRoll(
  ctx: CanvasRenderingContext2D,
  roll: Roll,
  now: number,
  o: RollOptions,
): void {
  if (o.width <= 0 || o.height <= 0) return;
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = BACKGROUNDS[o.background];
  ctx.fillRect(0, 0, o.width, o.height);
  const { scale, w, h } = unitsIn(o);
  ctx.scale(scale, scale);
  const pen = new Pen(ctx, o);
  const [low, high] = shownKeys(roll, o.range);
  const white = w / (whites(high) - whites(low) + 1);
  const line = h - KEYS;
  const time = appTime(roll.clock, now);
  const up = (at: number) => line - ((time - at) / 1000) * o.flow;

  for (let key = Math.ceil(low / 12) * 12; key <= high; key += 12) {
    const x = (whites(key) - whites(low)) * white;
    if (x > 0) pen.fill('#1c1f26', 1, (c) => c.rect(x - 0.5, 0, 1, line));
  }

  const down = new Set<number>();
  const bandOf = (note: Note): [number, number] => {
    const [x, wide] = placeOf(note.key, low, white);
    const inset = isBlack(note.key) ? 0 : wide * 0.06;
    return [x + inset, wide - inset * 2];
  };
  // A black key's narrow band over its neighbours'.
  const inOrder = [
    ...roll.notes.filter((note) => !isBlack(note.key)),
    ...roll.notes.filter((note) => isBlack(note.key)),
  ];
  for (const note of inOrder) {
    if (note.off === null) down.add(note.key);
    const end = endOf(note, time);
    if (up(end) < -4) continue;
    const [x, wide] = bandOf(note);
    const top = Math.max(-20, up(note.at));
    const shade = 0.45 + (0.55 * note.velocity) / 127;
    const off = Math.min(note.off ?? end, end);
    const cut = Math.max(up(off), up(note.at) + 4);
    if (cut > -4)
      pen.mark(COLOR, shade, (c) =>
        c.roundRect(x, top, wide, cut - top, Math.min(3, wide / 3)),
      );
    if (note.off !== null && up(end) - cut > 2)
      drawHatch(
        ctx,
        pen,
        [x, Math.max(-20, cut), wide, up(end)],
        // The lines go up with the band.
        up(note.at),
        mix(COLOR, BACKGROUNDS.dark, 0.35 + 0.25 * shade),
      );
  }

  // Dark between the keys, also on green or blue.
  pen.fill(EDGE, 1, (c) => c.rect(0, line, w, KEYS));
  const a = o.dim ? 0.35 : 1;
  for (const black of [false, true])
    for (let key = low; key <= high; key++) {
      if (isBlack(key) !== black) continue;
      const [x, wide] = placeOf(key, low, white);
      const lit = down.has(key);
      const shape = (c: CanvasRenderingContext2D) =>
        c.roundRect(x, line, wide, black ? BLACK_KEYS : KEYS, [0, 0, 2, 2]);
      pen.fill(lit ? COLOR : black ? '#1a1d23' : '#d9dde4', a, shape);
      if (black) {
        ctx.strokeStyle = EDGE;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        ctx.stroke();
      }
      if (lit) pen.fill(COLOR, 1, (c) => c.rect(x, line - 5, wide, 4));
    }

  const small = isSmall(o.width, o.height);
  // Without an instrument there is nothing to name.
  const card = o.dim ? null : o.chord;
  if (card) {
    const { chord, sounding } = roll.naming;
    const { key } = card;
    const degree =
      chord && card.degree && key !== null ? degreeOf(chord.root, key) : null;
    drawChordCard(
      ctx,
      pen,
      {
        name: chord && showChord(chord.symbol, key),
        degree:
          degree !== null && key !== null
            ? `${degree} · ${card.keyName(displayKey(key))}`
            : '',
        note: chord ? card.bass : sounding ? card.unreadable : '',
      },
      small,
    );
    if (chord && chord.bass >= low && chord.bass <= high) {
      const [x, wide] = placeOf(chord.bass, low, white);
      const bottom = isBlack(chord.bass) ? line + BLACK_KEYS : h;
      drawBassMark(ctx, x + wide / 2, bottom - 4, white);
    }
  }

  if (roll.depth !== null && !small) {
    const left = card ? AFTER_CARD : 14;
    pen.text(o.damper, left, card ? 30 : 20, 12, 'left');
    const steps = Math.ceil(roll.depth * 4);
    for (let i = 0; i < 4; i++) {
      const box = (c: CanvasRenderingContext2D) =>
        c.roundRect(left + i * 16, card ? 42 : 34, 12, 18, 2);
      if (i < steps) pen.mark(DAMPER, 1, box);
      pen.stroke(DAMPER, 1.5, box);
    }
  }
  ctx.restore();
}

/** An outline with slanted lines, from `y` down to `bottom`. */
function drawHatch(
  ctx: CanvasRenderingContext2D,
  pen: Pen,
  [x, y, wide, bottom]: [number, number, number, number],
  from: number,
  color: string,
) {
  const box = (c: CanvasRenderingContext2D) =>
    c.roundRect(x, y, wide, bottom - y, Math.min(3, wide / 3));
  ctx.save();
  ctx.beginPath();
  box(ctx);
  if (pen.opaque) {
    ctx.fillStyle = EDGE;
    ctx.fill();
  }
  ctx.clip();
  ctx.beginPath();
  const step = 8;
  for (
    let line = from + Math.floor((y - from) / step) * step;
    line < bottom + wide;
    line += step
  ) {
    ctx.moveTo(x, line);
    ctx.lineTo(x + wide, line - wide);
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  box(ctx);
  ctx.setLineDash([]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
