import { describe, expect, it } from 'vitest';
import type { BlobNote } from '../engine/engine';
import {
  isMidiClip,
  keptWith,
  midiVersions,
  versionPictures,
  withKept,
} from './midiVersions';
import type { SyncConflict } from './syncTypes';

const line = (file: string, rest = 'bar: 1.1 | in: 0 | len: 3840') =>
  `{x_clip: midi-1 | m1 | ${file.repeat(64)}.mid | ${rest}}`;
const conflict = (...candidates: string[]): SyncConflict => ({
  id: 'x',
  place: 'clip',
  label: 'midi-1',
  candidates,
});

describe('midiVersions', () => {
  it('is only for MIDI clips with different files', () => {
    expect(midiVersions(conflict(line('a'), line('b')))).toHaveLength(2);
    const moved = conflict(line('a'), line('a', 'bar: 2.1'));
    expect(midiVersions(moved)).toBeNull();
    expect(isMidiClip(moved)).toBe(true);
    const audio = conflict(
      line('a').replace('.mid', '.wav'),
      line('b').replace('.mid', '.wav'),
    );
    expect(midiVersions(audio)).toBeNull();
    expect(isMidiClip(audio)).toBe(false);
  });

  it('keeps one version of each other file', () => {
    const c = conflict(line('a'), line('b'), line('b', 'bar: 2.1'), line('d'));
    expect(keptWith(c, 0)).toEqual([line('b'), line('d')]);
    expect(keptWith(c, 2)).toEqual([line('a'), line('d')]);
  });
});

describe('withKept', () => {
  it('puts them muted after the clip, with ids nobody has', () => {
    const other = line('e').replace('midi-1', 'midi-2');
    const text = `{title: S}\r\n${line('a')}\r\n${other}\r\n`;
    const { text: out, ids } = withKept(text, [
      `${line('b', 'bar: 1.1 | mute: 0 | later: x')}\n`,
      `${line('d')}\n`,
    ]);
    expect(ids).toEqual(['midi-3', 'midi-4']);
    expect(out).toBe(
      [
        '{title: S}',
        line('a'),
        line('b', 'bar: 1.1 | mute: 1 | later: x').replace('midi-1', 'midi-3'),
        line('d', 'bar: 1.1 | in: 0 | len: 3840 | mute: 1').replace(
          'midi-1',
          'midi-4',
        ),
        other,
        '',
      ].join('\r\n'),
    );
  });
});

describe('withKept at the edges', () => {
  it('leaves a last line without a line break as it is', () => {
    const { text } = withKept(`{title: S}\n${line('a')}`, [line('b')]);
    expect(text.split('\n')).toEqual([
      '{title: S}',
      expect.stringContaining('midi-2'),
      line('a'),
    ]);
  });

  it('takes no id the mainline still has', () => {
    const { ids } = withKept(
      line('a'),
      [line('b')],
      line('e').replace('midi-1', 'midi-2'),
    );
    expect(ids).toEqual(['midi-3']);
  });
});

describe('versionPictures', () => {
  const clips = midiVersions(
    conflict(
      line('a', 'bar: 3.1 | in: 960 | len: 1920'),
      line('b', 'bar: 2.1 | in: 0 | len: 3840'),
    ),
  )!;
  const files: Record<string, BlobNote[]> = {
    // The first note is cut away.
    a: [
      [0, 100, 90, 80],
      [960, 480, 60, 80],
      [960, 480, 60, 80],
    ],
    b: [
      [0, 480, 72, 80],
      [2880, 480, 60, 80],
    ],
  };
  const read = (blob: string) => files[blob[0]] ?? null;

  it('lines the versions up and marks what the other lacks', () => {
    const p = versionPictures(clips, read, '3/4');
    expect(p.ticks).toBe(4800);
    expect(p.bars).toEqual([
      { bar: 2, tick: 0 },
      { bar: 3, tick: 2880 },
    ]);
    expect(p.versions[0]).toEqual({
      notes: [
        { tick: 2880, ticks: 480, y: 1, changed: false },
        // Twice here, once there.
        { tick: 2880, ticks: 480, y: 1, changed: true },
      ],
      changed: 1,
    });
    expect(p.versions[1].notes?.map((n) => [n.y, n.changed])).toEqual([
      [0, true],
      [1, false],
    ]);
  });

  it('numbers the bar of a clip within one', () => {
    const [clip] = midiVersions(
      conflict(line('a', 'bar: 5.2 | len: 960'), line('b')),
    )!;
    const p = versionPictures([clip], read, '4/4');
    expect(p.bars).toEqual([{ bar: 5, tick: 0 }]);
  });

  it('says nothing of differences until both are read', () => {
    const p = versionPictures(
      clips,
      (blob) => (blob[0] === 'a' ? files.a : null),
      undefined,
    );
    expect(p.versions[0].changed).toBeNull();
    expect(p.versions[0].notes?.some((n) => n.changed)).toBe(false);
    expect(p.versions[1]).toEqual({ notes: null, changed: null });
  });
});
