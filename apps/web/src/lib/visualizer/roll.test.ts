import { describe, expect, it } from 'vitest';
import { shownKeys } from './drawRoll';
import { endOf, newRoll, press, rolling, type Roll } from './roll';
import type { Played } from './visualizer';

/** Plays `[ms, event]`s, heard at once. */
function play(...events: [number, Played][]): Roll {
  const roll = newRoll();
  for (const [ms, event] of events)
    press(roll, { ...event, seq: 1, at: ms * 1000 }, ms);
  return roll;
}
const on = (key: number, velocity = 80): Played => ({
  type: 'noteOn',
  key,
  velocity,
});
const off = (key: number): Played => ({ type: 'noteOff', key });
const damper = (depth: number): Played => ({ type: 'sustain', depth });

describe('roll', () => {
  it('ends a note when its key is let go', () => {
    const roll = play([0, on(60)], [10, on(64)], [500, off(60)]);
    expect(roll.notes).toMatchObject([
      { key: 60, at: 0, off: 500, end: 500 },
      { key: 64, at: 10, off: null, end: null },
    ]);
    expect(endOf(roll.notes[1], 900)).toBe(900);
  });

  it('holds what was let go while the damper is down', () => {
    const roll = play(
      [0, damper(1)],
      [0, on(60)],
      [100, off(60)],
      [200, on(64)],
      [300, damper(0.58)],
    );
    expect(roll.notes[0]).toMatchObject({ off: 100, end: null });
    expect(endOf(roll.notes[0], 350)).toBe(350);
    press(roll, { ...damper(0.3), seq: 1, at: 400_000 }, 400);
    // The key still down goes on.
    expect(roll.notes).toMatchObject([
      { off: 100, end: 400 },
      { off: null, end: null },
    ]);
  });

  it('does not bring back what was silent when the damper came', () => {
    const roll = play([0, on(60)], [100, off(60)], [150, damper(1)]);
    expect(roll.notes[0].end).toBe(100);
  });

  it('begins the same key anew', () => {
    const roll = play(
      [0, damper(1)],
      [0, on(60)],
      [100, off(60)],
      [300, on(60)],
      [350, on(60)],
    );
    expect(roll.notes).toMatchObject([
      { at: 0, off: 100, end: 300 },
      { at: 300, off: 350, end: 350 },
      { at: 350, off: null, end: null },
    ]);
  });

  it('lets a held string die away, so the picture comes to rest', () => {
    const o = { width: 900, height: 640, flow: 128 };
    const roll = play([0, damper(1)], [0, on(60)], [1000, off(60)]);
    expect(rolling(roll, 25_900, o)).toBe(true);
    expect(rolling(roll, 26_100, o)).toBe(false);
    press(roll, { ...damper(0), seq: 1, at: 60_000_000 }, 60_000);
    expect(roll.notes[0].end).toBe(21_000);
    // A key still down never rests.
    press(roll, { ...on(40), seq: 1, at: 60_000_000 }, 60_000);
    expect(rolling(roll, 600_000, o)).toBe(true);
    expect(rolling(roll, 600_000, { ...o, width: 0 })).toBe(false);
  });

  it('keeps a string that died away silent, and forgets it', () => {
    const roll = play([0, damper(1)], [0, on(60)], [1000, off(60)]);
    press(roll, { ...on(60), seq: 1, at: 50_000_000 }, 50_000);
    expect(roll.notes[0].end).toBe(21_000);
    const other = play([0, damper(1)], [0, on(60)], [1000, off(60)]);
    press(other, { ...on(62), seq: 1, at: 90_000_000 }, 90_000);
    expect(other.notes.map((n) => n.key)).toEqual([62]);
  });

  it('forgets what is long over, not what is still down', () => {
    const roll = play([0, on(30)], [1, on(60)], [2, off(60)]);
    press(roll, { ...on(62), seq: 1, at: 90_000_000 }, 90_000);
    press(roll, { ...off(62), seq: 1, at: 90_001_000 }, 90_001);
    expect(roll.notes.map((n) => n.key)).toEqual([30, 62]);
    press(roll, { ...off(30), seq: 1, at: 90_002_000 }, 90_002);
    press(roll, { ...on(64), seq: 1, at: 200_000_000 }, 200_000);
    expect(roll.notes.map((n) => n.key)).toEqual([64]);
  });
});

describe('shownKeys', () => {
  it('is a piano, wider for keys beyond it', () => {
    expect(shownKeys(newRoll(), 'all')).toEqual([21, 108]);
    expect(shownKeys(newRoll(), 'played')).toEqual([21, 108]);
    expect(shownKeys(play([0, on(13)]), 'all')).toEqual([12, 108]);
    expect(shownKeys(play([0, on(126)]), 'all')).toEqual([21, 127]);
  });

  it('is the octaves played, three at least', () => {
    expect(shownKeys(play([0, on(60)]), 'played')).toEqual([48, 83]);
    expect(shownKeys(play([0, on(30)], [0, on(80)]), 'played')).toEqual([
      24, 83,
    ]);
    expect(shownKeys(play([0, on(0)]), 'played')).toEqual([0, 35]);
    // The highest octave ends at 127, a white key (G).
    expect(shownKeys(play([0, on(127)]), 'played')).toEqual([96, 127]);
    expect(shownKeys(play([0, on(120)]), 'played')).toEqual([96, 127]);
  });
});
