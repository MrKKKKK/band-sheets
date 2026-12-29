import { describe, expect, it } from 'vitest';
import { GATHER_MS, LATEST_MS, SHORT_MS } from './chord';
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
    // A key moved at that moment: 40 ms later.
    expect(said[0]).toEqual([LATEST_MS + 40, 'C']);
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

  it('goes on while only the damper holds the chord', () => {
    const { said } = names(
      2000,
      [0, damper(1)],
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [300, off(k)]),
      ...[54, 58, 61].map((k): [number, Played] => [310, on(k)]),
      ...[54, 58, 61].map((k): [number, Played] => [700, off(k)]),
      [1500, damper(0)],
    );
    expect(said).toEqual([
      [GATHER_MS, 'C'],
      [310 + GATHER_MS, 'F#'],
      [1500 + GATHER_MS, null],
    ]);
  });

  it('shows a chord let go at once, for a moment', () => {
    const { said } = names(
      1000,
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [90, off(k)]),
    );
    expect(said).toEqual([
      [90 + GATHER_MS, 'C'],
      [90 + GATHER_MS + SHORT_MS, null],
    ]);
    // Also over what the damper still holds.
    const held = names(
      1000,
      [0, damper(1)],
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [200, off(k)]),
      ...[54, 58, 61].map((k): [number, Played] => [300, on(k)]),
      ...[54, 58, 61].map((k): [number, Played] => [380, off(k)]),
    );
    expect(held.said.map(([, name]) => name)).toEqual(['C', 'F#']);
  });

  it('reads keys pressed again under the damper', () => {
    const strike = (ms: number, ...keys: number[]): [number, Played][] => [
      ...keys.map((k): [number, Played] => [ms, on(k)]),
      ...keys.map((k): [number, Played] => [ms + 250, off(k)]),
    ];
    const { said } = names(
      1500,
      [0, damper(1)],
      ...strike(0, 48, 52, 55),
      ...strike(400, 54, 58, 61),
      // All of them sound already.
      ...strike(900, 48, 52, 55),
    );
    expect(said.map(([, name]) => name)).toEqual(['C', 'F#', 'C']);
  });

  it('gathers the chord after a short one as any other', () => {
    const { said } = names(
      1500,
      ...[48, 52, 55].map((k): [number, Played] => [0, on(k)]),
      ...[48, 52, 55].map((k): [number, Played] => [90, off(k)]),
      [610, on(53)],
      [680, on(57)],
      [750, on(60)],
    );
    expect(said).toEqual([
      [90 + GATHER_MS, 'C'],
      [750 + GATHER_MS, 'F'],
    ]);
  });

  it('does not read a chord whose fingers still land', () => {
    const { said } = names(
      1000,
      [0, on(72)],
      [130, off(72)],
      [130, on(74)],
      [260, off(74)],
      [260, on(76)],
      [380, off(76)],
      [390, on(48)],
      [400, on(52)],
      [410, on(55)],
    );
    expect(said.map(([, name]) => name)).toEqual(['C']);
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
