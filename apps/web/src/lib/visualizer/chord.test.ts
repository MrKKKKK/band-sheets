import { describe, expect, it } from 'vitest';
import { GATHER_MS, LATEST_MS } from './chord';
import { newRoll, press, readChord } from './roll';
import type { Played } from './visualizer';

const on = (key: number): Played => ({ type: 'noteOn', key, velocity: 80 });
const off = (key: number): Played => ({ type: 'noteOff', key });
const damper = (depth: number): Played => ({ type: 'sustain', depth });

/** A name at every change, `[ms, name]`, looked at every 10 ms. */
function names(until: number, ...events: [number, Played][]) {
  const roll = newRoll();
  const said: [number, string | null][] = [];
  for (let now = 0; now <= until; now += 10) {
    for (const [ms, event] of events)
      if (ms === now) press(roll, { ...event, seq: 1, at: ms * 1000 }, now);
    readChord(roll, now);
    const name = roll.naming.chord?.symbol ?? null;
    if (name !== (said.at(-1)?.[1] ?? null)) said.push([now, name]);
  }
  return { said, roll };
}

describe('nameChord', () => {
  it('names a chord once its keys have settled', () => {
    const { said } = names(
      1000,
      [0, on(60)],
      [20, on(64)],
      [30, on(67)],
      [600, off(60)],
      [610, off(64)],
      [630, off(67)],
    );
    expect(said).toEqual([
      [30 + GATHER_MS, 'C'],
      [630 + GATHER_MS, null],
    ]);
  });

  it('does not flicker through an arpeggio or a change of chord', () => {
    const { said } = names(
      1500,
      [0, on(53)],
      [80, on(57)],
      [160, on(60)],
      [240, on(64)],
      // The hand moves: a moment with nothing down.
      [800, off(53)],
      [800, off(57)],
      [800, off(60)],
      [800, off(64)],
      [880, on(48)],
      [890, on(52)],
      [900, on(55)],
    );
    expect(said).toEqual([
      [240 + GATHER_MS, 'F△7'],
      [900 + GATHER_MS, 'C'],
    ]);
  });

  it('is read all the same while the keys never rest', () => {
    const run: [number, Played][] = [];
    for (let i = 0; i < 10; i++)
      run.push([200 + i * 100, i % 2 ? off(72) : on(72)]);
    const { said } = names(
      1300,
      [0, on(48)],
      [0, on(52)],
      [0, on(55)],
      [100, on(60)],
      ...run,
    );
    expect(said[0]).toEqual([LATEST_MS, 'C']);
  });

  it('counts what the damper holds', () => {
    const { said, roll } = names(
      900,
      [0, damper(1)],
      [0, on(48)],
      [50, off(48)],
      [60, on(64)],
      [100, off(64)],
      [110, on(67)],
      [600, damper(0)],
    );
    expect(said).toEqual([
      [110 + GATHER_MS, 'C'],
      [600 + GATHER_MS, null],
    ]);
    // The G alone is still down.
    expect(roll.naming.sounding).toBe(true);
  });

  it('takes the keys down when the held ones make no chord with them', () => {
    const { said } = names(
      900,
      [0, damper(1)],
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [300, off(k)]),
      ...[54, 58, 61].map((k): [number, Played] => [310, on(k)]),
    );
    expect(said).toEqual([
      [GATHER_MS, 'C'],
      [310 + GATHER_MS, 'F#'],
    ]);
  });

  it('forgets a chord whose strings died away', () => {
    const { said, roll } = names(
      21_000,
      [0, damper(1)],
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [100, off(k)]),
    );
    expect(said.map(([, name]) => name)).toEqual(['C', null]);
    expect(roll.naming.sounding).toBe(false);
  });
});
