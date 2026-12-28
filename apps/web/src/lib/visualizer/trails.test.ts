import { describe, expect, it } from 'vitest';
import { flowing } from './drawLanes';
import { DEFAULT_LAYOUT } from './kit';
import { FIRST_LAYOUT, laneOrder, mirror } from './layout';
import { ageOf, newTrails, trace } from './trails';
import type { PlayedEvent } from './visualizer';

/** A hit at `ms` of the app's clock. */
const hit = (ms: number, more = {}): PlayedEvent => ({
  type: 'hit',
  pad: 'snare',
  zone: 'head',
  note: 38,
  velocity: 100,
  seq: 1,
  at: ms * 1000,
  ...more,
});
const ages = (t: ReturnType<typeof newTrails>, now: number) =>
  t.list.map((trail) => ageOf(t, trail, now));

describe('trails', () => {
  it('stand apart as played, however late each was heard', () => {
    const t = newTrails();
    // The page's clock is 1000 ms behind; heard 20, 2 and 30 ms late.
    trace(t, hit(5000), 4020);
    trace(t, hit(5100), 4102);
    trace(t, hit(5200), 4230);
    expect(ages(t, 4302)).toEqual([300, 200, 100]);
  });

  it('forget a clock that no longer fits after a while', () => {
    const t = newTrails();
    trace(t, hit(0), 0);
    for (let s = 1; s <= 30; s++) trace(t, hit(s * 1000), s * 1000 + 50);
    expect(ages(t, 30_050).at(-1)).toBe(0);
  });

  it('never lie ahead of the hit that was just heard', () => {
    const t = newTrails();
    for (let i = 0; i < 200; i++) {
      const now = i * 700 + 5 + ((i * 7) % 13);
      trace(t, hit(i * 700), now);
      expect(ages(t, now).at(-1)).toBeGreaterThanOrEqual(0);
    }
  });

  it('put what a hit really was in its place, at its time', () => {
    const t = newTrails();
    trace(t, hit(100, { pad: 'hiHat', zone: 'bow', open: 0 }), 100);
    trace(t, hit(103), 103);
    trace(
      t,
      hit(106, { pad: 'hiHat', zone: 'foot', open: 0, replaces: true }),
      106,
    );
    expect(t.list).toMatchObject([
      { pad: 'hiHat', zone: 'foot', at: 100 },
      { pad: 'snare', at: 103 },
    ]);
    // Its first half never came: a mark of its own.
    trace(t, hit(900, { pad: 'hiHat', zone: 'foot', replaces: true }), 900);
    expect(t.list).toHaveLength(3);
  });

  it('keep no pedal, choke or unknown note, and nothing old', () => {
    const t = newTrails();
    trace(t, { type: 'pedal', open: 1, seq: 1, at: 0 }, 0);
    trace(t, { type: 'choke', pad: 'ride', seq: 2, at: 0 }, 0);
    trace(t, hit(0, { pad: undefined }), 0);
    expect(t.list).toEqual([]);
    trace(t, hit(0), 0);
    trace(t, hit(70_000), 70_000);
    expect(t.list).toHaveLength(1);
    for (let i = 0; i < 3000; i++) trace(t, hit(70_000 + i), 70_000 + i);
    expect(t.list).toHaveLength(2000);
  });

  it('need frames until the last is above the window', () => {
    const t = newTrails();
    const o = { width: 900, height: 640, flow: 100 };
    expect(flowing(t, 0, o)).toBe(false);
    trace(t, hit(0), 0);
    expect(flowing(t, 6000, o)).toBe(true);
    expect(flowing(t, 6500, o)).toBe(false);
    // A narrow, high window has a longer way.
    expect(flowing(t, 6500, { ...o, height: 1280 })).toBe(true);
    // Hidden: nothing to draw.
    expect(flowing(t, 0, { ...o, width: 0 })).toBe(false);
  });
});

describe('laneOrder', () => {
  it('goes as the pads stand, without the kick', () => {
    const order = laneOrder(DEFAULT_LAYOUT, false);
    expect(order).toEqual([
      'hiHat',
      'crash1',
      'snare',
      'tom1',
      'splash',
      'tom2',
      'tom3',
      'crash2',
      'ride',
    ]);
    expect(laneOrder(mirror(FIRST_LAYOUT).places, false)).toEqual(
      order.toReversed(),
    );
    expect(laneOrder(DEFAULT_LAYOUT, true)).toContain('china');
  });
});
