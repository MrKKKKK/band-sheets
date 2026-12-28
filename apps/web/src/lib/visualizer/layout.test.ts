import { describe, expect, it } from 'vitest';
import { DEFAULT_LAYOUT, PADS } from './kit';
import {
  FIRST_LAYOUT,
  fit,
  mirror,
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
