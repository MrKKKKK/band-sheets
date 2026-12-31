import { describe, expect, it } from 'vitest';
import { createLiveTake } from './liveMidi';

describe('createLiveTake (D11)', () => {
  // At 120 a second is 1920 ticks.
  const tracks = [
    { track: 'm1', device: 0 },
    { track: 'm2', device: 1 },
    { track: 'm3', device: 0 },
  ];

  it('puts the notes where they were played, held ones up to now', () => {
    const take = createLiveTake(3840, 120);
    // The playhead was read 0.25 s ago.
    take.hear(
      {
        now: 11_000_000,
        next: 3,
        tracks,
        notes: [
          // In the count-in.
          [0, 9_000_000, 50, 90],
          [0, 9_100_000, 50, 0],
          [0, 10_500_000, 60, 90],
        ],
      },
      3840 + 1440,
    );
    // … and now just now: the first note was in fact at half a second.
    take.hear(
      {
        now: 12_000_000,
        next: 5,
        tracks,
        notes: [
          [0, 11_000_000, 60, 0],
          [0, 11_500_000, 64, 80],
        ],
      },
      3840 + 3840,
    );
    const notes = take.notes(3840 + 3840);
    expect(notes.get('m1')).toEqual([
      [960, 960, 60, 90],
      [2880, 960, 64, 80],
    ]);
    expect(notes.get('m3')).toEqual(notes.get('m1'));
    expect(notes.get('m2')).toEqual([]);
  });
});
