import { describe, expect, it } from 'vitest';
import {
  arrangeModel,
  framesToTicks,
  movedShape,
  shapeLine,
  stepTick,
  trimmedShape,
  type ArrangeClip,
} from './arrange';
import {
  clipEdges,
  duplicateClip,
  edgeAt,
  fadeGain,
  fadeLine,
  fadePath,
  longestFade,
  madeId,
  normalGain,
  onBeatLine,
  overlapAt,
  reverseLine,
  seamClips,
  songOverlaps,
  splitClip,
  type EdgeClip,
} from './clipEdit';
import { resolveClips } from './engine/timeline';
import { songToEngine } from './engine/songParts';
import { parseSong } from './parseSong';
import { replaceWithLines } from './timeline';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;
const OTHER = `${'cd'.repeat(32)}.wav`;
const MID = `${'ef'.repeat(32)}.mid`;
const NONE: ReadonlySet<string> = new Set();

/** A (2 bars), サビ (3 bars), then the lines; a beat at ♩120 = 24000 frames. */
function read(lines: string[], tempo = 120) {
  const text = [
    `{tempo: ${tempo}}`,
    '{start_of_verse: A}',
    '[C]a [G]b',
    '{end_of_verse}',
    '{start_of_chorus: サビ}',
    '[F]x [C]y [G]z',
    '{end_of_chorus}',
    '{x_track: t1 | 歌 | audio}',
    '{x_track: m1 | 鍵盤 | midi}',
    ...lines,
  ].join('\n');
  const song = parseSong(text);
  const engine = songToEngine(song);
  const clips = arrangeModel(song, engine).tracks.flatMap((t) => t.clips);
  return { text, song, engine, clips };
}

/** `{x_clip:}` on t1 with the fields. */
const line = (id: string, fields: string, blob = BLOB) =>
  `{x_clip: ${id} | t1 | ${blob} | ${fields} | rate: 48000}`;

/** The one clip of a line, and the song. */
function one(text: string, tempo = 120) {
  const { clips, engine } = read([text], tempo);
  return { c: clips[0], engine };
}

const again = (text: string, tempo = 120): ArrangeClip => one(text, tempo).c;

describe('the lines (D14)', () => {
  it('reads the offset, the fades and the direction', () => {
    const { clip } = again(
      line(
        'a',
        'bar: 1.2 | tick: 480 | in: 0 | len: 9 | fadein: 4 | fadeout: 0 | reverse: 1',
      ),
    ).place;
    expect(clip).toMatchObject({
      tick: 480,
      fadeIn: { frames: 4, curve: 'line' },
      fadeOut: { frames: 0, curve: 'line' },
      reverse: true,
    });
  });

  it('takes what does not read as not written, and keeps it', () => {
    const { c, engine } = one(
      line(
        'a',
        'bar: 1.2 | tick: -3 | in: 0 | len: 96000 | fadein: 4 wavy | fadeout: -1 | reverse: yes',
      ),
    );
    const { clip } = c.place;
    expect(clip.tick).toBeUndefined();
    expect(clip.fadeIn).toBeUndefined();
    expect(clip.fadeOut).toBeUndefined();
    expect(clip.reverse).toBeUndefined();
    expect(shapeLine(c, engine, movedShape(c, engine, BAR, 't1'))).toContain(
      'fadein: 4 wavy | fadeout: -1 | reverse: yes',
    );
  });

  it('plays a clip that much behind its beat', () => {
    const { song, engine } = read([
      line('a', 'bar: 2.2 | tick: 480 | in: 0 | len: 9'),
    ]);
    expect(resolveClips(song, engine)[0].tick).toBe(BAR + Q + 480);
  });

  it('puts two lines in the place of one, with the song’s line ends', () => {
    expect(replaceWithLines('a\r\nb\r\nc', 'b', ['x', 'y'])).toBe(
      'a\r\nx\r\ny\r\nc',
    );
    expect(replaceWithLines('a\nb', 'z', ['x'])).toBeNull();
  });
});

describe('moving and trimming off the beat', () => {
  const at = line('a', 'at: A#1 1.1 | bar: 1.1 | in: 48000 | len: 96000');

  it('moves to the very tick, and back onto a beat', () => {
    const { c, engine } = one(at);
    const fine = shapeLine(
      c,
      engine,
      movedShape(c, engine, 1300.4, 't1', true),
    );
    expect(fine).toBe(
      line('a', 'at: A#1 1.2 | bar: 1.2 | in: 48000 | len: 96000').replace(
        '}',
        ' | tick: 340}',
      ),
    );
    const moved = again(fine!);
    expect(moved.tick).toBe(1300);
    expect(onBeatLine(moved, engine)).toContain('bar: 1.2 |');
    expect(onBeatLine(moved, engine)).not.toContain('tick');
    expect(onBeatLine(c, engine)).toBeUndefined();
    expect(stepTick(engine, 1300, -1)).toBe(Q);
    expect(stepTick(engine, 1300, 1)).toBe(2 * Q);
  });

  it('trims both ends finely, within the file and 10 ms at least', () => {
    const { c, engine } = one(at);
    const cut = (edge: 'start' | 'end', tick: number, frames?: number) =>
      trimmedShape(c, engine, edge, tick, frames, true);
    expect(cut('end', 1000)).toMatchObject({ tick: 0, in: 48000, len: 25000 });
    expect(cut('end', 1)).toMatchObject({ len: 480 });
    expect(cut('end', 99999, 150000)).toMatchObject({ len: 102000 });
    expect(cut('start', 100)).toMatchObject({
      tick: 100,
      in: 50500,
      len: 93500,
    });
    expect(cut('start', 99999).len).toBeGreaterThanOrEqual(480);
  });

  it('keeps a clip off the beat where its side has no beat to go to', () => {
    const { c, engine } = one(
      line('a', 'bar: 1.1 | tick: 480 | in: 100 | len: 30000'),
    );
    expect(trimmedShape(c, engine, 'start', 0)).toMatchObject({
      tick: 480,
      in: 100,
    });
    expect(trimmedShape(c, engine, 'start', Q)).toMatchObject({ tick: 480 });
  });

  it('leaves a beat at least of a clip just before one', () => {
    const { c, engine } = one(
      line('a', 'bar: 1.1 | tick: 959 | in: 0 | len: 96000'),
    );
    expect(trimmedShape(c, engine, 'end', 0).len).toBe(24025);
  });

  it('trims a clip played backwards at the other end of its range', () => {
    const { c, engine } = one(
      line('a', 'bar: 1.3 | in: 48000 | len: 96000 | reverse: 1'),
    );
    expect(trimmedShape(c, engine, 'start', 3 * Q)).toMatchObject({
      tick: 3 * Q,
      in: 48000,
      len: 72000,
    });
    expect(trimmedShape(c, engine, 'end', 5 * Q)).toMatchObject({
      in: 72000,
      len: 72000,
    });
    // Longer: more of the file before its range, no more than there is.
    expect(trimmedShape(c, engine, 'end', 20 * Q)).toMatchObject({
      in: 0,
      len: 144000,
    });
    expect(trimmedShape(c, engine, 'start', Q)).toMatchObject({ tick: 2 * Q });
    expect(trimmedShape(c, engine, 'start', Q, 168000)).toMatchObject({
      tick: Q,
      in: 48000,
      len: 120000,
    });
  });
});

describe('splitting', () => {
  const at = line(
    'a',
    'at: A#1 1.1 | bar: 1.1 | in: 100 | len: 192000 | gain: -3 | fadein: 4800 | fadeout: 9600 slow | color: red',
  );

  it('cuts a clip in two that go on into each other', () => {
    const { c, engine } = one(at);
    const split = splitClip(c, engine, BAR + 480, NONE)!;
    expect(split.rightId).toBe('a-s2');
    const [left, right] = [split.left, split.right].map((l) => again(l).place);
    expect(left.clip).toMatchObject({
      in: 100,
      len: 108000,
      gain: -3,
      fadeIn: { frames: 4800, curve: 'line' },
    });
    expect(left.clip.fadeOut).toBeUndefined();
    expect(right).toMatchObject({ tick: BAR + 480 });
    expect(right.clip).toMatchObject({
      at: { label: 'A', n: 1, bar: 2, beat: 1 },
      bar: { bar: 2, beat: 1 },
      tick: 480,
      in: 108100,
      len: 84000,
      gain: -3,
      fadeOut: { frames: 9600, curve: 'slow' },
    });
    expect(right.clip.fadeIn).toBeUndefined();
    expect(split.right).toContain('color: red');
  });

  it('gives the left the end of a range played backwards', () => {
    const { c, engine } = one(
      line('a', 'bar: 1.1 | in: 100 | len: 192000 | reverse: 1'),
    );
    const split = splitClip(c, engine, Q, NONE)!;
    expect(again(split.left).place.clip).toMatchObject({
      in: 168100,
      len: 24000,
    });
    expect(again(split.right).place.clip).toMatchObject({
      in: 100,
      len: 168000,
      reverse: true,
    });
  });

  it('does nothing outside the clip or at its very ends', () => {
    const { c, engine } = one(at);
    for (const tick of [-5, 0, 10, 8 * Q, 8 * Q - 10, 9 * Q])
      expect(splitClip(c, engine, tick, NONE)).toBeUndefined();
  });

  it('shortens a fade the cut goes through', () => {
    const { c, engine } = one(
      line('a', 'bar: 1.1 | in: 0 | len: 96000 | fadein: 90000 fast'),
    );
    expect(splitClip(c, engine, Q, NONE)!.left).toContain('fadein: 24000 fast');
  });

  it('splits a MIDI clip in ticks', () => {
    const { c, engine } = one(
      `{x_clip: m | m1 | ${MID} | bar: 1.1 | in: 10 | len: 3840}`,
    );
    const split = splitClip(c, engine, 1000, NONE)!;
    expect(split.left).toContain('in: 10 | len: 1000');
    expect(split.right).toContain('tick: 40');
    expect(split.right).toContain('bar: 1.2 | in: 1010 | len: 2840');
  });

  it('names a side after the clip it came from', () => {
    expect(madeId('take-3', 's', new Set(['take-3']))).toBe('take-3-s2');
    expect(madeId('take-3', 's', new Set(['take-3-s2']))).toBe('take-3-s3');
    expect(madeId('take-3-s2', 's', new Set(['take-3-s3']))).toBe(
      'take-3-s2-s2',
    );
    expect(madeId('take-3', 'c', new Set(['take-3-s2']))).toBe('take-3-c2');
    const long = 'a'.repeat(31);
    const made = madeId(`${long}b`, 's', NONE);
    expect(made).toMatch(/^x[0-9a-f]{16}-s2$/);
    expect(made).not.toBe(madeId(`${long}c`, 's', NONE));
    expect(made).toBe(madeId(`${long}b`, 's', NONE));
  });
});

describe('duplicating', () => {
  const copy = (fields: string, tempo = 120) => {
    const { c, engine } = one(line('a', fields), tempo);
    const { id, line: made, tick } = duplicateClip(c, engine, NONE);
    expect(id).toBe('a-c2');
    expect(again(made, tempo).tick).toBe(tick);
    return tick;
  };

  it('puts the copy right behind, on whole beats', () => {
    expect(copy('bar: 1.1 | in: 0 | len: 96000')).toBe(BAR);
    expect(copy('bar: 1.1 | in: 0 | len: 96100')).toBe(BAR + Q);
    expect(copy('bar: 1.2 | in: 0 | len: 24000')).toBe(2 * Q);
  });

  it('takes a frame of rounding for none, and a beat for the least', () => {
    // A bar at ♩140 = 82285.7 frames.
    expect(copy('bar: 1.1 | in: 0 | len: 82286', 140)).toBe(BAR);
    expect(copy('bar: 1.1 | in: 0 | len: 1')).toBe(Q);
  });

  it('keeps the copy as far off the beat', () => {
    expect(copy('bar: 1.1 | tick: 480 | in: 0 | len: 96000')).toBe(BAR + 480);
  });
});

describe('the ends of clips that play', () => {
  const edgesOf = (lines: string[], tempo = 120) => {
    const clips: EdgeClip[] = read(lines, tempo).clips.map((c) => ({
      clip: c.place.clip,
      tick: c.tick,
      rate: c.place.clip.rate,
    }));
    return clipEdges(clips, tempo);
  };
  const plain = { kind: 'plain' };

  it('leaves clips apart as they are', () => {
    const { edges, overlaps } = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 96000'),
      line('b', 'bar: 2.1 | in: 0 | len: 96000', OTHER),
    ]);
    expect(edges.get('a')).toEqual({ start: plain, end: plain });
    expect(edges.get('b')).toEqual({ start: plain, end: plain });
    expect(overlaps).toEqual([]);
  });

  it('crossfades where two overlap', () => {
    const { edges, overlaps } = edgesOf([
      line('b', 'bar: 1.3 | in: 0 | len: 96000', OTHER),
      line('a', 'bar: 1.1 | in: 0 | len: 96000'),
    ]);
    const fade = { kind: 'cross', frames: 48000, curve: 'fast' };
    expect(edges.get('a')).toEqual({
      start: plain,
      end: { ...fade, with: 'b' },
    });
    expect(edges.get('b')).toEqual({
      start: { ...fade, with: 'a' },
      end: plain,
    });
    expect(overlaps).toEqual([
      { first: 'a', second: 'b', from: 2 * Q, to: BAR, state: 'cross' },
    ]);
  });

  it('fades the same sound evenly, only when it runs the same way', () => {
    const a = line('a', 'bar: 1.1 | in: 0 | len: 96000');
    const curve = (fields: string) => {
      const end = edgesOf([a, line('b', fields)]).edges.get('a')!.end;
      return end.kind === 'cross' && end.curve;
    };
    expect(curve('bar: 1.3 | in: 48000 | len: 96000')).toBe('line');
    expect(curve('bar: 1.3 | in: 47000 | len: 96000')).toBe('fast');
    expect(curve('bar: 1.3 | in: 48000 | len: 96000 | reverse: 1')).toBe(
      'fast',
    );
  });

  it('lets what a line writes win at its end, 0 too', () => {
    const { edges } = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 96000 | fadeout: 0'),
      line('b', 'bar: 1.3 | in: 0 | len: 96000', OTHER),
    ]);
    expect(edges.get('a')!.end).toEqual({
      kind: 'written',
      frames: 0,
      curve: 'line',
    });
    expect(edges.get('b')!.start).toMatchObject({ kind: 'cross', with: 'a' });
  });

  it('crossfades neither one inside another nor three at once', () => {
    const inside = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 192000'),
      line('b', 'bar: 1.3 | in: 0 | len: 24000', OTHER),
    ]);
    expect(inside.overlaps.map((o) => o.state)).toEqual(['inside']);
    expect(inside.edges.get('a')).toEqual({ start: plain, end: plain });
    const three = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 96000'),
      line('b', 'bar: 1.2 | in: 0 | len: 96000', OTHER),
      line('c', 'bar: 1.3 | in: 0 | len: 96000', OTHER),
    ]);
    expect(three.overlaps.map((o) => o.state)).toEqual([
      'many',
      'many',
      'many',
    ]);
    expect([...three.edges.values()].every((e) => e.end.kind === 'plain')).toBe(
      true,
    );
  });

  it.each([97, 120, 133, 140])('sees the seam of a split at ♩%i', (tempo) => {
    for (const reverse of ['', ' | reverse: 1']) {
      const { c, engine } = one(
        line('a', `bar: 1.2 | in: 77 | len: 400000${reverse}`),
        tempo,
      );
      const split = splitClip(c, engine, 2411, NONE)!;
      const { edges, overlaps } = edgesOf([split.left, split.right], tempo);
      expect(overlaps).toEqual([]);
      expect(edges.get('a')!.end).toEqual({ kind: 'join', with: 'a-s2' });
      expect(edges.get('a-s2')!.start).toEqual({ kind: 'join', with: 'a' });
    }
  });

  it('is no seam once a side moved, turned, fades, or a third lies over it', () => {
    const a = line('a', 'bar: 1.1 | in: 0 | len: 96000');
    const startOf = (b: string, more: string[] = []) =>
      edgesOf([a, b, ...more]).edges.get('b')!.start.kind;
    const b = line('b', 'bar: 2.1 | in: 96000 | len: 96000');
    expect(startOf(b)).toBe('join');
    expect(startOf(line('b', 'bar: 2.2 | in: 96000 | len: 96000'))).toBe(
      'plain',
    );
    expect(startOf(line('b', 'bar: 2.1 | in: 96100 | len: 96000'))).toBe(
      'plain',
    );
    expect(
      startOf(line('b', 'bar: 2.1 | in: 96000 | len: 96000 | reverse: 1')),
    ).toBe('plain');
    expect(
      startOf(line('b', 'bar: 2.1 | in: 96000 | len: 96000 | fadein: 0')),
    ).toBe('written');
    expect(startOf(line('b', 'bar: 2.1 | in: 96000 | len: 200'))).toBe('plain');
    expect(
      startOf(b, [line('c', 'bar: 1.3 | in: 0 | len: 96000', OTHER)]),
    ).toBe('cross');
  });

  it('fits two fades into a short clip in proportion', () => {
    const { edges } = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 1000 | fadein: 1500 | fadeout: 500'),
    ]);
    expect(edges.get('a')).toMatchObject({
      start: { frames: 750 },
      end: { frames: 250 },
    });
  });

  it('counts only written fades of a clip whose rate is not known', () => {
    const { edges, overlaps } = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 96000'),
      `{x_clip: b | t1 | ${OTHER} | bar: 1.3 | in: 0 | len: 96000 | fadein: 9}`,
    ]);
    expect(overlaps).toEqual([]);
    expect(edges.get('b')!.start).toMatchObject({ kind: 'written', frames: 9 });
  });

  it('allows a third clip of another rate as much rounding', () => {
    // c begins 1.5 frames (48 kHz) before a ends: 3 of its own.
    const clip = (id: string, blob: string, len: number, rate: number) =>
      again(
        `{x_clip: ${id} | t1 | ${blob} | bar: 1.1 | in: 0 | len: ${len} | rate: ${rate}}`,
      ).place.clip;
    const { overlaps } = clipEdges(
      [
        { clip: clip('a', BLOB, 96000, 48000), tick: 0, rate: 48000 },
        { clip: clip('b', OTHER, 96000, 48000), tick: 2 * Q, rate: 48000 },
        {
          clip: clip('c', OTHER, 192000, 96000),
          tick: BAR - framesToTicks(1.5, 48000, 120),
          rate: 96000,
        },
      ],
      120,
    );
    expect(overlaps.find((o) => o.second === 'b')?.state).toBe('cross');
  });

  it('sees a third clip over an overlap shorter than its own rounding', () => {
    // a and b share 3 frames of 96 kHz; c (44.1 kHz) lies over all of it.
    const clip = (id: string, blob: string, len: number, rate: number) =>
      again(
        `{x_clip: ${id} | t1 | ${blob} | bar: 1.1 | in: 0 | len: ${len} | rate: ${rate}}`,
      ).place.clip;
    const { overlaps } = clipEdges(
      [
        { clip: clip('a', BLOB, 96000, 96000), tick: 0, rate: 96000 },
        {
          clip: clip('b', OTHER, 96000, 96000),
          tick: 2 * Q - framesToTicks(3, 96000, 120),
          rate: 96000,
        },
        { clip: clip('c', OTHER, 88200, 44100), tick: Q, rate: 44100 },
      ],
      120,
    );
    const ab = overlaps.find((o) => o.first === 'a' && o.second === 'b');
    expect(ab?.state).toBe('many');
  });

  it('counts a third clip by what it shares with each, whatever the rates', () => {
    const clip = (id: string, blob: string, len: number, rate: number) =>
      again(
        `{x_clip: ${id} | t1 | ${blob} | bar: 1.1 | in: 0 | len: ${len} | rate: ${rate}}`,
      ).place.clip;
    const state = (c: { from: number; len: number }) =>
      clipEdges(
        [
          // a is 8 kHz (2 frames of rounding = 0.48 ticks), up to tick 1000.08.
          { clip: clip('a', BLOB, 4167, 8000), tick: 0, rate: 8000 },
          { clip: clip('b', OTHER, 48000, 48000), tick: 950, rate: 48000 },
          { clip: clip('c', OTHER, c.len, 48000), tick: c.from, rate: 48000 },
        ],
        120,
      ).overlaps.find((o) => o.first === 'a' && o.second === 'b')?.state;
    // It ends 0.2 ticks (5 frames) after b begins.
    expect(state({ from: 900, len: 1255 })).toBe('many');
    // No sound of its own.
    expect(state({ from: 970, len: 1 })).toBe('cross');
  });

  it('is exact about how long both sound', () => {
    const { overlaps } = edgesOf([
      line('a', 'bar: 1.1 | in: 0 | len: 96100'),
      line('b', 'bar: 2.1 | in: 0 | len: 96000', OTHER),
    ]);
    expect(overlaps[0].to - overlaps[0].from).toBeCloseTo(
      framesToTicks(100, 48000, 120),
    );
  });
});

describe('seamClips (D14)', () => {
  it('finds the clips that go on from the one before, MIDI too', () => {
    const { clips } = read([
      line('a', 'bar: 1.1 | in: 0 | len: 48000'),
      line('b', 'bar: 1.3 | in: 48000 | len: 48000'),
      line('c', 'bar: 2.1 | in: 0 | len: 48000', OTHER),
      `{x_clip: k | m1 | ${MID} | bar: 1.1 | in: 0 | len: ${BAR}}`,
      `{x_clip: l | m1 | ${MID} | bar: 2.1 | in: ${BAR} | len: ${BAR}}`,
      `{x_clip: m | m1 | ${MID} | bar: 3.1 | in: 0 | len: ${BAR}}`,
    ]);
    expect([...seamClips(clips, 120)]).toEqual(['b', 'l']);
  });
});

describe('fades, direction and level as they are edited (D14)', () => {
  it('writes and takes away a fade, and the direction', () => {
    const { c } = one(line('a', 'bar: 1.1 | in: 0 | len: 96000 | fadeout: 50'));
    const { clip } = c.place;
    const faded = fadeLine(clip, 'in', { frames: 480, curve: 'fast' });
    expect(faded).toBe(
      `{x_clip: a | t1 | ${BLOB} | bar: 1.1 | in: 0 | len: 96000 | fadeout: 50 | rate: 48000 | fadein: 480 fast}`,
    );
    expect(longestFade(clip, 'in')).toBe(96000 - 50);
    expect(fadeLine(again(faded).place.clip, 'in', undefined)).toBe(clip.line);
    const turned = reverseLine(clip);
    expect(turned).toContain('| reverse: 1}');
    expect(reverseLine(again(turned).place.clip)).toBe(clip.line);
  });

  it('finds the overlap an end is in', () => {
    const { clips, engine } = read([
      line('a', 'bar: 1.1 | in: 0 | len: 192000'),
      line('b', 'bar: 2.1 | in: 0 | len: 288000'),
      line('c', 'bar: 3.1 | in: 0 | len: 48000'),
    ]);
    const all = songOverlaps(
      clips.map((c) => c.place),
      engine.tempo,
    );
    const [a, b, c] = clips;
    expect(overlapAt(a, 'in', all)).toBeUndefined();
    expect(overlapAt(a, 'out', all)).toMatchObject({ second: 'b' });
    expect(edgeAt(a.place.clip, 'out', all)).toMatchObject({ kind: 'cross' });
    expect(overlapAt(b, 'in', all)).toMatchObject({ state: 'cross' });
    // c is inside b: both its ends, none of b's.
    expect(overlapAt(c, 'in', all)).toMatchObject({ state: 'inside' });
    expect(overlapAt(c, 'out', all)).toMatchObject({ state: 'inside' });
    expect(overlapAt(b, 'out', all)).toBeUndefined();
  });

  it('puts the loudest sample at −1 dBFS, never over it', () => {
    expect(normalGain(-7.3)).toMatchObject({ db: 6.3, capped: false });
    expect(normalGain(-7.34).db).toBe(6.3);
    expect(normalGain(-7.26).db).toBe(6.2);
    expect(normalGain(0).db).toBe(-1);
    const quiet = normalGain(-33.4);
    expect(quiet).toMatchObject({ db: 24, capped: true });
    expect(quiet.top).toBeCloseTo(-9.4);
  });

  it('draws the curves as they play', () => {
    for (const curve of ['line', 'fast', 'slow'] as const) {
      expect(fadeGain(curve, 0)).toBeCloseTo(0);
      expect(fadeGain(curve, 1)).toBeCloseTo(1);
    }
    expect(fadeGain('fast', 0.5)).toBeGreaterThan(0.7);
    expect(fadeGain('slow', 0.5)).toBeLessThan(0.3);
    expect(fadePath('line', 'in', 10, 20, 100)).toBe('M10.0 100.0L30.0 0.0');
    expect(fadePath('line', 'out', 10, 20, 100)).toBe('M10.0 0.0L30.0 100.0');
  });
});
