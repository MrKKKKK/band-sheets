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
    const notes = take.notes();
    expect(notes.get('m1')).toEqual([
      [960, 960, 60, 90],
      [2880, 960, 64, 80],
    ]);
    expect(notes.get('m3')).toEqual(notes.get('m1'));
    expect(notes.get('m2')).toEqual([]);
  });

  it('shows the pass that is on, or with overdub all of them', () => {
    // A lap of one bar: two seconds.
    const hear = (overdub: boolean) => {
      const take = createLiveTake(3840, 120, { lap: 3840, overdub });
      const notes: [number, number, number, number][] = [
        [0, 500_000, 60, 90],
        [0, 1_000_000, 60, 0],
        // Just before the second pass: its first.
        [0, 1_980_000, 62, 90],
        [0, 2_500_000, 62, 0],
        [0, 3_000_000, 64, 90],
      ];
      take.hear({ now: 0, next: 0, tracks, notes: [] }, 3840);
      // The pass counted before the playhead went back: not believed.
      take.hear({ now: 1_000_000, next: 0, tracks, notes: [] }, 3840 + 5760);
      take.hear({ now: 3_500_000, next: 5, tracks, notes }, 3840 + 6720);
      return take;
    };
    expect(
      hear(false)
        .notes()
        .get('m1')
        ?.map((n) => n.map(Math.round)),
    ).toEqual([
      [0, 998, 62, 90],
      [1920, 960, 64, 90],
    ]);
    expect(
      hear(true)
        .notes()
        .get('m1')
        ?.map((n) => [n[0], n[2]]),
    ).toEqual([
      [960, 60],
      [0, 62],
      [1920, 64],
    ]);
    // Held over the end of the pass: cut there, and gone in the next. At
    // its edge the playhead went back before the pass was counted.
    const take = hear(true);
    take.hear({ now: 4_500_000, next: 5, tracks, notes: [] }, 3840 + 960);
    const at = (t: typeof take) =>
      t
        .notes()
        .get('m1')
        ?.map((n) => n.map(Math.round));
    expect(at(take)?.at(-1)).toEqual([1920, 1920, 64, 90]);
    const alone = hear(false);
    alone.hear({ now: 4_500_000, next: 5, tracks, notes: [] }, 3840 + 960);
    expect(at(alone)).toEqual([]);
  });
});
