import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, PADS } from './kit';
import {
  FIRST_LAYOUT,
  firstPlaces,
  fit,
  laneOrder,
  mirror,
  moveLane,
  placePad,
  readLayout,
  sizeOf,
} from './layout';
import type { Pad } from './visualizer';

describe('layout', () => {
  it('has every pad inside the picture at first', () => {
    for (const pad of PADS)
      expect(fit(pad, DEFAULT_LAYOUT[pad])).toEqual(DEFAULT_LAYOUT[pad]);
  });

  it('moves one pad and keeps it inside', () => {
    const l = placePad(FIRST_LAYOUT, 'snare', { x: -50, y: 300 });
    expect(l.places.snare).toEqual({ x: 60, y: 300, r: 60 });
    expect(l.places.kick).toEqual(DEFAULT_LAYOUT.kick);
  });

  it('keeps the size between half and twice', () => {
    expect(sizeOf(placePad(FIRST_LAYOUT, 'tom1', { r: 1 }), 'tom1')).toBe(50);
    expect(sizeOf(placePad(FIRST_LAYOUT, 'tom1', { r: 999 }), 'tom1')).toBe(
      200,
    );
  });

  it('mirrors there and back', () => {
    const m = mirror(FIRST_LAYOUT);
    expect(m.mirrored).toBe(true);
    expect(m.places.hiHat.x).toBe(720);
    expect(mirror(m)).toEqual(FIRST_LAYOUT);
  });

  it('reads what it wrote, and puts what is broken back', () => {
    const l = mirror(placePad(FIRST_LAYOUT, 'ride', { r: 60 }));
    expect(readLayout(JSON.parse(JSON.stringify(l)))).toEqual(l);
    expect(readLayout(null)).toEqual(FIRST_LAYOUT);
    expect(
      readLayout({ places: { snare: { x: 'a', y: 1, r: 1 } } }).places.snare,
    ).toEqual(DEFAULT_LAYOUT.snare);
  });
});

describe('laneOrder', () => {
  const standing = laneOrder(FIRST_LAYOUT, false);

  it('goes as the pads stand, without the kick', () => {
    expect(standing).toEqual([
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
    expect(laneOrder(mirror(FIRST_LAYOUT), false)).toEqual(
      standing.toReversed(),
    );
    expect(laneOrder(FIRST_LAYOUT, true)).toContain('china');
  });

  const move = (l: typeof FIRST_LAYOUT, pad: Pad, to: number, china = false) =>
    moveLane(l, china, pad, to);

  it('moves a lane, and stays inside', () => {
    const own = move(FIRST_LAYOUT, 'splash', 2);
    expect(laneOrder(own, false).slice(0, 4)).toEqual([
      'hiHat',
      'crash1',
      'splash',
      'snare',
    ]);
    expect(laneOrder(move(own, 'splash', 4), false)).toEqual(standing);
    expect(laneOrder(move(own, 'hiHat', 99), false).at(-1)).toBe('hiHat');
    expect(move(FIRST_LAYOUT, 'hiHat', -1)).toBe(FIRST_LAYOUT);
    expect(move(FIRST_LAYOUT, 'kick', 3)).toBe(FIRST_LAYOUT);
  });

  it('keeps an order of its own, wherever the pads go', () => {
    const own = move(FIRST_LAYOUT, 'ride', 0);
    const lanes = laneOrder(own, false);
    expect(lanes[0]).toBe('ride');
    expect(laneOrder(placePad(own, 'ride', { x: 100 }), false)).toEqual(lanes);
    // A china hit later comes last.
    expect(laneOrder(own, true)).toEqual([...lanes, 'china']);
    expect(laneOrder(mirror(own), false)).toEqual(lanes.toReversed());
    expect(firstPlaces(mirror(own))).toEqual(own);
    expect(firstPlaces(mirror(FIRST_LAYOUT))).toEqual(FIRST_LAYOUT);
  });

  it('keeps the place of a china not hit yet', () => {
    const own = move(FIRST_LAYOUT, 'china', 1, true);
    const right = move(own, 'hiHat', 2);
    expect(laneOrder(right, false).slice(0, 3)).toEqual([
      'crash1',
      'snare',
      'hiHat',
    ]);
    expect(laneOrder(right, true)[0]).toBe('china');
    const left = move(own, 'ride', 0);
    expect(laneOrder(left, true).slice(0, 3)).toEqual([
      'ride',
      'hiHat',
      'china',
    ]);
  });

  it('is read as written; what is broken is as the pads stand', () => {
    const own = move(FIRST_LAYOUT, 'ride', 0);
    expect(readLayout(JSON.parse(JSON.stringify(own)))).toEqual(own);
    expect(readLayout({ lanes: ['ride', 'ride', 'kick', 7] }).lanes).toEqual([
      'ride',
    ]);
    expect(readLayout({ lanes: 'ride' })).toEqual(FIRST_LAYOUT);
    expect(readLayout({ lanes: [] })).toEqual(FIRST_LAYOUT);
  });
});
