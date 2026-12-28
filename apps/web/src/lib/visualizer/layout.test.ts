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

  it('moves a lane, and stays inside', () => {
    const lanes = moveLane(standing, 'splash', 2);
    expect(lanes.slice(0, 4)).toEqual(['hiHat', 'crash1', 'splash', 'snare']);
    expect(moveLane(lanes, 'splash', 4)).toEqual(standing);
    expect(moveLane(standing, 'hiHat', 99).at(-1)).toBe('hiHat');
    expect(moveLane(standing, 'hiHat', -1)).toBe(standing);
    expect(moveLane(standing, 'kick', 3)).toBe(standing);
  });

  it('keeps an order of its own, wherever the pads go', () => {
    const lanes = moveLane(standing, 'ride', 0);
    const own = { ...FIRST_LAYOUT, lanes };
    expect(laneOrder(placePad(own, 'ride', { x: 100 }), false)).toEqual(lanes);
    // A china hit later comes last.
    expect(laneOrder(own, true)).toEqual([...lanes, 'china']);
    expect(laneOrder(mirror(own), false)).toEqual(lanes.toReversed());
    expect(firstPlaces(mirror(own))).toEqual(own);
    expect(firstPlaces(mirror(FIRST_LAYOUT))).toEqual(FIRST_LAYOUT);
  });

  it('is read as written; what is broken is as the pads stand', () => {
    const own = { ...FIRST_LAYOUT, lanes: moveLane(standing, 'ride', 0) };
    expect(readLayout(JSON.parse(JSON.stringify(own)))).toEqual(own);
    expect(readLayout({ lanes: ['ride', 'ride', 'kick', 7] }).lanes).toEqual([
      'ride',
    ]);
    expect(readLayout({ lanes: 'ride' })).toEqual(FIRST_LAYOUT);
    expect(readLayout({ lanes: [] })).toEqual(FIRST_LAYOUT);
  });
});
