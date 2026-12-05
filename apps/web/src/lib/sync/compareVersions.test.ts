import { describe, expect, it } from 'vitest';
import { compareView, pairLines } from './compareVersions';
import type { SyncConflict } from './syncTypes';

const chorus = (body: string) =>
  `{start_of_chorus: サビ}\n${body}\n{end_of_chorus}\n`;

describe('pairLines', () => {
  it('pairs equal lines and the changed lines between them in order', () => {
    expect(pairLines(['a', 'x', 'c'], ['a', 'y', 'c'])).toEqual([
      { other: 0, same: true },
      { other: 1, same: false },
      { other: 2, same: true },
    ]);
  });

  it('leaves an added line without a partner', () => {
    expect(pairLines(['a', 'new', 'b'], ['a', 'b'])).toEqual([
      { other: 0, same: true },
      { other: null, same: false },
      { other: 1, same: true },
    ]);
  });
});

describe('compareView', () => {
  const chart: SyncConflict = {
    id: 'c',
    place: 'chart',
    label: 'サビ',
    candidates: [
      chorus('[F]いつまでも [G]歌って\n[Am]この [G]先で'),
      chorus('[F]いつまでも [G7]歌って\n[Am]この [G]先へ'),
    ],
  };

  it('shows a chart section as chords over lyrics, without its start and end', () => {
    const v = compareView(chart, 0);
    expect(v.kind).toBe('chart');
    if (v.kind !== 'chart') return;
    expect(v.lines).toHaveLength(2);
    expect(v.lines[0]).toEqual({
      kind: 'chords',
      changed: true,
      segments: [
        {
          chord: 'F',
          lyrics: 'いつまでも ',
          chordChanged: false,
          lyricsChanged: false,
        },
        {
          chord: 'G',
          lyrics: '歌って',
          chordChanged: true,
          lyricsChanged: false,
        },
      ],
    });
  });

  it('marks the other candidate against the shown one', () => {
    const v = compareView(chart, 1);
    if (v.kind !== 'chart') throw new Error(v.kind);
    const second = v.lines[1];
    if (second.kind !== 'chords') throw new Error(second.kind);
    expect(second.segments.map((s) => s.lyricsChanged)).toEqual([false, true]);
    expect(second.segments.map((s) => s.chordChanged)).toEqual([false, false]);
  });

  it('keeps a changed section name as a marked line', () => {
    const v = compareView(
      {
        ...chart,
        candidates: [
          chorus('[C]a'),
          '{start_of_chorus: B}\n[C]a\n{end_of_chorus}\n',
        ],
      },
      1,
    );
    if (v.kind !== 'chart') throw new Error(v.kind);
    expect(v.lines[0]).toEqual({
      kind: 'text',
      text: '{start_of_chorus: B}',
      changed: true,
    });
  });

  it('shows song info as a table row', () => {
    const v = compareView(
      {
        id: 'm',
        place: 'meta',
        candidates: ['{tempo: 120}\n', '{tempo: 126}\n'],
      },
      1,
    );
    expect(v).toEqual({
      kind: 'meta',
      rows: [{ label: 'テンポ', value: '126', changed: true }],
    });
  });

  it('shows a part section as text with the changed lines marked', () => {
    const v = compareView(
      {
        id: 'p',
        place: 'section',
        part: 'メロディ',
        label: 'A',
        candidates: ['\\section "A"\n:4 C4 D4\n', '\\section "A"\n:4 C4 E4\n'],
      },
      0,
    );
    expect(v).toEqual({
      kind: 'text',
      lines: [
        { kind: 'text', text: '\\section "A"', changed: false },
        { kind: 'text', text: ':4 C4 D4', changed: true },
      ],
    });
  });
});
