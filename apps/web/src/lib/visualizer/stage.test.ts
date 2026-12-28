import { describe, expect, it } from 'vitest';
import { ripples } from './drawKit';
import { mix } from './pen';
import { hear, lightMs, moving, newStage, openingAt } from './stage';

const hit = (velocity: number, more = {}) =>
  ({
    type: 'hit',
    pad: 'snare',
    zone: 'head',
    note: 38,
    velocity,
    ...more,
  }) as const;

describe('stage', () => {
  it('lights a pad until its light is over', () => {
    const s = newStage();
    expect(moving(s, 0)).toBe(false);
    hear(s, hit(100), 1000);
    expect(moving(s, 1000)).toBe(true);
    expect(moving(s, 1000 + lightMs(100) - 1)).toBe(true);
    expect(moving(s, 1000 + lightMs(100))).toBe(false);
  });

  it('keeps a roll to a few lights and drops the ones that are over', () => {
    const s = newStage();
    for (let i = 0; i < 10; i++) hear(s, hit(100), i * 30);
    expect(s.lights.get('snare')).toHaveLength(4);
    hear(s, hit(20), 5000);
    expect(s.lights.get('snare')).toHaveLength(1);
  });

  it('puts what a hit really was in its place, at its time', () => {
    const s = newStage();
    hear(s, hit(30, { pad: 'hiHat', zone: 'bow', note: 46 }), 100);
    hear(
      s,
      hit(50, { pad: 'hiHat', zone: 'foot', note: 44, replaces: true }),
      106,
    );
    expect(s.lights.get('hiHat')).toEqual([
      { zone: 'foot', velocity: 50, start: 100 },
    ]);
  });

  it('puts a choked cymbal out at once, and no other', () => {
    const s = newStage();
    hear(s, hit(100, { pad: 'crash1', zone: 'edge' }), 0);
    hear(s, hit(100), 0);
    hear(s, { type: 'choke', pad: 'crash1' }, 10);
    expect([...s.lights.keys()]).toEqual(['snare']);
  });

  it('follows the pedal smoothly and a hit at once', () => {
    const s = newStage();
    expect(openingAt(s, 0)).toBeNull();
    hear(s, { type: 'pedal', open: 1 }, 0);
    expect(openingAt(s, 0)).toBe(1);
    hear(s, { type: 'pedal', open: 0 }, 100);
    expect(openingAt(s, 100)).toBe(1);
    expect(openingAt(s, 130)).toBeGreaterThan(0.2);
    expect(openingAt(s, 400)).toBeLessThan(0.01);
    expect(moving(s, 130)).toBe(true);
    expect(moving(s, 400)).toBe(false);
    hear(s, hit(80, { pad: 'hiHat', zone: 'bow', open: 0.5 }), 500);
    expect(openingAt(s, 500)).toBe(0.5);
  });

  it('counts a note no pad has', () => {
    const s = newStage();
    hear(s, { type: 'hit', note: 47, velocity: 88 }, 0);
    hear(s, { type: 'hit', note: 47, velocity: 60 }, 10);
    expect(s.unknown).toEqual({ note: 47, velocity: 60, count: 2, at: 10 });
    hear(s, { type: 'hit', note: 90, velocity: 60 }, 20);
    expect(s.unknown?.count).toBe(1);
    expect(s.lights.size).toBe(0);
  });
});

describe('drawKit', () => {
  it('shows strength in three steps', () => {
    expect([35, 80, 120].map(ripples)).toEqual([1, 2, 3]);
  });

  it('mixes opaque colours', () => {
    expect(mix('#ffffff', '#000000', 0.5)).toBe('rgb(128, 128, 128)');
    expect(mix('#ff9f43', '#0b0c10', 1)).toBe('rgb(255, 159, 67)');
  });
});
