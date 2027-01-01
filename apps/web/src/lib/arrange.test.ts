import { describe, expect, it } from 'vitest';
import {
  ARRANGE_ZOOMS,
  arrangeBars,
  arrangeModel,
  audible,
  barsAndBeats,
  beatStart,
  chooseTake,
  clipNotes,
  followScroll,
  framesToTicks,
  gainValue,
  movedShape,
  shapeLine,
  shapeOf,
  snapTick,
  stepTick,
  takeGroups,
  ticksToFrames,
  trimmedShape,
  noteMarks,
  partKey,
  presentSolo,
  silentTracks,
  soundingPartMutes,
  tickOfX,
  trackKey,
  waveformPath,
  xOfTick,
  zoomStep,
} from './arrange';
import { parseSong } from './parseSong';
import { songToEngine, type EnginePart } from './engine/songParts';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;

/** A (2 bars), サビ (3 bars), A (2 bars) at ♩120, then the timeline lines. */
function song(lines: string[], time = '4/4') {
  const text = [
    `{time: ${time}}`,
    '{tempo: 120}',
    '{start_of_verse: A}',
    '[C]a [G]b',
    '{end_of_verse}',
    '{start_of_chorus: サビ}',
    '[F]x [C]y [G]z',
    '{end_of_chorus}',
    '{start_of_verse: A}',
    '[C]a [G]b',
    '{end_of_verse}',
    ...lines,
  ].join('\n');
  const parsed = parseSong(text);
  return { parsed, engine: songToEngine(parsed) };
}

describe('zoom and places', () => {
  it('steps the zoom within its steps', () => {
    expect(zoomStep(12, 1)).toBe(16);
    expect(zoomStep(12, -1)).toBe(8);
    expect(zoomStep(10, 1)).toBe(12);
    expect(zoomStep(10, -1)).toBe(8);
    expect(zoomStep(ARRANGE_ZOOMS.at(-1)!, 1)).toBe(ARRANGE_ZOOMS.at(-1));
    expect(zoomStep(ARRANGE_ZOOMS[0], -1)).toBe(ARRANGE_ZOOMS[0]);
  });

  it('turns ticks into pixels and back', () => {
    expect(xOfTick(BAR, 12)).toBe(48);
    expect(tickOfX(48, 12)).toBe(BAR);
    expect(tickOfX(-5, 12)).toBe(0);
  });

  it('seeks to the start of the beat', () => {
    const { engine } = song([]);
    expect(beatStart(engine, BAR + Q + 100)).toBe(BAR + Q);
  });

  it('lays out bars past the song when something is there', () => {
    const { engine } = song([], '3/4');
    const bars = arrangeBars(engine, 0);
    expect(bars).toHaveLength(7);
    expect(bars[1]).toEqual({
      bar: 2,
      tick: 3 * Q,
      ticks: 3 * Q,
      beatTicks: Q,
    });
    expect(arrangeBars(engine, 7 * 3 * Q + 1)).toHaveLength(8);
  });

  it('turns frames into ticks at the song tempo', () => {
    // 1 s at ♩120 = 2 quarters.
    expect(framesToTicks(48000, 48000, 120)).toBe(2 * Q);
  });
});

describe('arrangeModel', () => {
  it('puts the clips on their tracks and the rest in others', () => {
    const { parsed, engine } = song([
      '{x_track: a1 | 歌 | audio}',
      '{x_track: m1 | 謎 | hologram}',
      '{x_track: rv | リバーブ | return}',
      `{x_clip: c1 | a1 | ${BLOB} | at: サビ#1 1.1 | bar: 3.1 | in: 0 | len: 96000}`,
      `{x_clip: c2 | m1 | ${BLOB} | bar: 1.1 | in: 0 | len: 100}`,
      `{x_clip: c3 | a1 | ${BLOB} | in: 0 | len: 100}`,
      `{x_clip: c4 | a1 | ${BLOB} | bar: 9.1 | in: 0 | len: 48000 | rate: 24000}`,
    ]);
    const model = arrangeModel(parsed, engine);
    expect(model.tracks.map((t) => t.id)).toEqual(['a1']);
    // A return (D7-1) is no audio row, and not unused either.
    expect(model.otherTracks.map((t) => t.id)).toEqual(['m1']);
    const [c1, c4] = model.tracks[0].clips;
    expect(c1.place.clip.id).toBe('c1');
    expect(c1.tick).toBe(2 * BAR);
    // 2 s at ♩120 = 4 quarters.
    expect(c1.ticks).toBe(BAR);
    // A rate on the line wins: 2 s.
    expect(c4.ticks).toBe(BAR);
    expect(c4.rate).toBe(24000);
    expect(model.others.map((p) => [p.clip.id, p.problem])).toEqual([
      ['c2', 'notAudio'],
      ['c3', 'noPlace'],
    ]);
    // The drawing goes on to the last clip's end.
    expect(model.endTick).toBe(9 * BAR);
    expect(model.bars).toHaveLength(9);
  });

  it('draws, moves and trims a MIDI clip in ticks (D11)', () => {
    const mid = `${'ab'.repeat(32)}.mid`;
    const { parsed, engine } = song([
      '{x_track: m1 | ドラム | midi | sound: drums}',
      '{x_track: m2 | ピアノ | midi}',
      `{x_clip: c1 | m1 | ${mid} | bar: 2.1 | in: 480 | len: ${2 * BAR + Q}}`,
    ]);
    const { tracks, otherTracks, others } = arrangeModel(parsed, engine);
    expect(tracks.map((t) => t.sound)).toEqual(['drums', 'chords']);
    expect([...otherTracks, ...others]).toEqual([]);
    const [c1] = tracks[0].clips;
    expect(c1).toMatchObject({ midi: true, tick: BAR, ticks: 2 * BAR + Q });
    expect(barsAndBeats(engine, c1.tick, c1.ticks)).toEqual({
      bars: 2,
      beats: 1,
    });
    // Longer than its notes: silence.
    const longer = trimmedShape(c1, engine, 'end', 5 * BAR, Infinity);
    expect(shapeLine(c1, engine, longer)).toContain(
      `in: 480 | len: ${4 * BAR}`,
    );
    // A beat on, exactly.
    const later = trimmedShape(c1, engine, 'start', BAR + Q);
    expect(shapeLine(c1, engine, later)).toContain(
      `bar: 2.2 | in: ${480 + Q} | len: ${2 * BAR}`,
    );
    expect(shapeLine(c1, engine, movedShape(c1, engine, 0, 'm2'))).toMatch(
      /c1 \| m2 \| .* \| bar: 1\.1/,
    );
  });

  it('keeps a trimmed MIDI clip’s length exact at any tempo', () => {
    const mid = `${'ab'.repeat(32)}.mid`;
    const { parsed, engine } = song([
      '{x_track: m1 | ピアノ | midi}',
      `{x_clip: c1 | m1 | ${mid} | bar: 1.1 | in: 0 | len: ${3 * BAR}}`,
    ]);
    for (let tempo = 60; tempo <= 200; tempo++) {
      const at = { ...engine, tempo };
      const [c1] = arrangeModel(parsed, at).tracks[0].clips;
      expect(trimmedShape(c1, at, 'end', BAR, Infinity)).toMatchObject({
        len: BAR,
        ticks: BAR,
      });
    }
  });

  it('counts lengths that end early in a bar', () => {
    const { engine } = song([]);
    expect(barsAndBeats(engine, 3 * Q, 2 * Q)).toEqual({ bars: 0, beats: 2 });
    expect(barsAndBeats(engine, 0, 3 * Q)).toEqual({ bars: 0, beats: 3 });
    expect(barsAndBeats(engine, 0, BAR)).toEqual({ bars: 1, beats: 0 });
  });

  it('gives a MIDI clip the notes that begin in it', () => {
    expect(
      clipNotes(
        [
          [0, 960, 60, 100],
          [480, 100, 62, 90],
          [900, 400, 64, 80],
          [960, 10, 65, 70],
        ],
        480,
        480,
      ),
    ).toEqual([
      [0, 100, 62, 90],
      [420, 60, 64, 80],
    ]);
  });

  it('takes the rate of the peaks when the line has none', () => {
    const { parsed, engine } = song([
      '{x_track: a1 | 歌 | audio}',
      `{x_clip: c1 | a1 | ${BLOB} | bar: 1.1 | in: 0 | len: 44100}`,
    ]);
    const model = arrangeModel(parsed, engine, () => 44100);
    expect(model.tracks[0].clips[0].ticks).toBe(2 * Q);
  });

  it('marks the section a clip to check is tied to', () => {
    // The second A is at bar 6: a clip still at bar 7 is to check.
    const { parsed, engine } = song([
      '{x_track: a1 | 歌 | audio}',
      `{x_clip: c1 | a1 | ${BLOB} | at: A#2 1.1 | bar: 7.1 | in: 0 | len: 10}`,
      `{x_clip: c2 | a1 | ${BLOB} | at: サビ#1 1.1 | bar: 3.1 | in: 0 | len: 10}`,
    ]);
    const model = arrangeModel(parsed, engine);
    expect(model.sections.map((s) => [s.label, s.n, s.check])).toEqual([
      ['A', 1, false],
      ['サビ', 1, false],
      ['A', 2, true],
    ]);
    expect(model.sections[1]).toMatchObject({
      startTick: 2 * BAR,
      endTick: 5 * BAR,
    });
  });

  it('does not mark a section for a clip that does not play', () => {
    const { parsed, engine } = song([
      '{x_track: a1 | 歌 | audio}',
      `{x_clip: c1 | a1 | bad.wav | at: A#2 1.1 | bar: 7.1 | in: 0 | len: 10}`,
    ]);
    const model = arrangeModel(parsed, engine);
    expect(model.others.map((p) => p.problem)).toEqual(['blobName']);
    expect(model.sections.some((s) => s.check)).toBe(false);
  });

  it('marks the section holding the clip when its own is gone', () => {
    const { parsed, engine } = song([
      '{x_track: a1 | 歌 | audio}',
      `{x_clip: c1 | a1 | ${BLOB} | at: Bridge#1 1.1 | bar: 4.1 | in: 0 | len: 10}`,
    ]);
    const model = arrangeModel(parsed, engine);
    expect(model.sections.map((s) => s.check)).toEqual([false, true, false]);
  });
});

describe('mute and solo', () => {
  const parts = [
    { id: 'p1' },
    { id: 'p2' },
    { id: 'p3' },
  ] as unknown as EnginePart[];

  it('sounds what is not muted, and only the soloed when any is', () => {
    expect(audible(partKey('p1'), false, [])).toBe(true);
    expect(audible(partKey('p1'), true, [])).toBe(false);
    expect(audible(partKey('p1'), false, [trackKey('a1')])).toBe(false);
    expect(audible(trackKey('a1'), false, [trackKey('a1')])).toBe(true);
    // M wins over S.
    expect(audible(trackKey('a1'), true, [trackKey('a1')])).toBe(false);
  });

  it('gives the engine every part with what a solo leaves out', () => {
    expect(soundingPartMutes(parts, { p2: true }, [])).toEqual({
      p1: false,
      p2: true,
      p3: false,
    });
    expect(soundingPartMutes(parts, {}, [partKey('p3')])).toEqual({
      p1: true,
      p2: true,
      p3: false,
    });
  });

  it('keeps only the solos of rows the song still has', () => {
    expect(
      presentSolo(
        [partKey('p1'), trackKey('gone'), trackKey('a1')],
        ['p1'],
        ['a1'],
      ),
    ).toEqual([partKey('p1'), trackKey('a1')]);
  });

  it('finds the audio tracks that do not sound', () => {
    expect([...silentTracks(['a1', 'a2'], { a1: true }, [])]).toEqual(['a1']);
    expect([...silentTracks(['a1', 'a2'], {}, [partKey('p1')])]).toEqual([
      'a1',
      'a2',
    ]);
  });
});

describe('drawing', () => {
  it('draws the largest peak of each column, mirrored', () => {
    const peaks = new Uint8Array([0, 255, 51, 51, 0, 0, 0, 0]);
    // 8 peaks of 10 frames; the clip is frames 10–50 in 2 columns.
    expect(waveformPath(peaks, 10, 10, 40, 2, 20)).toBe(
      'M0.5 0.0V20.0M1.5 8.0V12.0',
    );
    expect(waveformPath(peaks, 10, 0, 0, 2, 20)).toBe('');
    // Past the peaks: a hairline.
    expect(waveformPath(peaks, 10, 100, 10, 1, 20)).toBe('M0.5 9.5V10.5');
  });

  it('puts the highest note on top', () => {
    const part = {
      notes: [
        [0, 480, 60, 100],
        [480, 480, 72, 100],
        [960, 480, 66, 100],
      ],
    } as unknown as EnginePart;
    expect(noteMarks(part).map((m) => m.y)).toEqual([1, 0, 0.5]);
    const one = { notes: [[0, 480, 40, 100]] } as unknown as EnginePart;
    expect(noteMarks(one)[0].y).toBe(0.5);
  });

  it('follows the playhead a page at a time', () => {
    expect(followScroll(0, 1000, 500)).toBeNull();
    expect(followScroll(0, 1000, 990)).toBe(890);
    expect(followScroll(2000, 1000, 100)).toBe(0);
  });
});

describe('editing clips (D6-3b)', () => {
  const TRACK = '{x_track: t1 | 歌 | audio}';
  // At ♩120 a beat is 0.5 s = 24000 frames; the clip is a bar long.
  const CLIP = `{x_clip: c1 | t1 | ${BLOB} | at: サビ#1 1.1 | bar: 3.1 | in: 48000 | len: 96000 | rate: 48000 | note: kept}`;
  const setup = () => {
    const { parsed, engine } = song([
      TRACK,
      '{x_track: t2 | Gt | audio}',
      CLIP,
    ]);
    const clip = arrangeModel(parsed, engine).tracks[0].clips[0];
    return { engine, clip };
  };

  it('snaps to the nearest beat and steps by beats and bars', () => {
    const { engine } = song([]);
    expect(snapTick(engine, Q * 0.4)).toBe(0);
    expect(snapTick(engine, Q * 0.6)).toBe(Q);
    expect(snapTick(engine, -50)).toBe(0);
    expect(stepTick(engine, BAR, 1)).toBe(BAR + Q);
    expect(stepTick(engine, BAR, -1)).toBe(BAR - Q);
    expect(stepTick(engine, Q * 1.5, -1)).toBe(Q);
    expect(stepTick(engine, 0, -1)).toBe(0);
    expect(stepTick(engine, BAR + Q, 1, true)).toBe(2 * BAR + Q);
    expect(stepTick(engine, Q, -1, true)).toBe(Q);
  });

  it('keeps a bar step within a shorter bar', () => {
    const { engine } = song([], '3/4');
    expect(stepTick(engine, 0, 1, true)).toBe(3 * Q);
    expect(ticksToFrames(Q, 48000, 120)).toBe(24000);
  });

  it('moves a clip to another beat and track, writing its place again', () => {
    const { engine, clip } = setup();
    const moved = movedShape(clip, engine, 5 * BAR + Q * 1.2, 't2');
    expect(moved.tick).toBe(5 * BAR + Q);
    const line = shapeLine(clip, engine, moved);
    expect(line).toBe(
      `{x_clip: c1 | t2 | ${BLOB} | at: A#2 1.2 | bar: 6.2 | in: 48000 | len: 96000 | rate: 48000 | note: kept}`,
    );
    expect(shapeLine(clip, engine, shapeOf(clip))).toBeUndefined();
  });

  it('takes `at` off past the last section', () => {
    const { engine, clip } = setup();
    expect(
      shapeLine(clip, engine, movedShape(clip, engine, 9 * BAR, 't1')),
    ).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | bar: 10.1 | in: 48000 | len: 96000 | rate: 48000 | note: kept}`,
    );
  });

  it('trims the end on beats, a beat at least, never past the blob', () => {
    const { engine, clip } = setup();
    const start = clip.tick;
    expect(trimmedShape(clip, engine, 'end', start + 2.2 * Q).len).toBe(48000);
    expect(trimmedShape(clip, engine, 'end', start).len).toBe(24000);
    // Unknown blob length: it can only get shorter.
    expect(trimmedShape(clip, engine, 'end', start + 8 * Q).len).toBe(96000);
    expect(
      trimmedShape(clip, engine, 'end', start + 8 * Q, 48000 + 120000).len,
    ).toBe(120000);
    expect(
      trimmedShape(clip, engine, 'end', start + 5 * Q, 48000 + 500000).len,
    ).toBe(120000);
  });

  it('trims the start, moving in and the place together', () => {
    const { engine, clip } = setup();
    const later = trimmedShape(clip, engine, 'start', clip.tick + Q);
    expect(later).toMatchObject({ tick: clip.tick + Q, in: 72000, len: 72000 });
    expect(shapeLine(clip, engine, later)).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | at: サビ#1 1.2 | bar: 3.2 | in: 72000 | len: 72000 | rate: 48000 | note: kept}`,
    );
    // Not before the blob's first frame (in 48000 = two beats).
    expect(
      trimmedShape(clip, engine, 'start', clip.tick - 3 * Q),
    ).toMatchObject({ tick: clip.tick - 2 * Q, in: 0, len: 144000 });
    // A beat before the end at least.
    expect(
      trimmedShape(clip, engine, 'start', clip.tick + 9 * Q),
    ).toMatchObject({ tick: clip.tick + 3 * Q, len: 24000 });
  });

  it('trims the start back and down to a beat at a tempo whose beat is no whole number of frames', () => {
    const text = [
      '{tempo: 140}',
      '{start_of_verse: A}',
      '[C]a [G]b [F]c [C]d',
      '{end_of_verse}',
      TRACK,
      // Three beats at ♩140 (a beat = 20571.43 frames), from the blob's start.
      `{x_clip: c1 | t1 | ${BLOB} | bar: 2.1 | in: 0 | len: 61714 | rate: 48000}`,
    ].join('\n');
    const parsed = parseSong(text);
    const engine = songToEngine(parsed);
    const clip = arrangeModel(parsed, engine).tracks[0].clips[0];
    const shorter = trimmedShape(clip, engine, 'start', clip.tick + 2 * Q);
    expect(shorter).toMatchObject({
      tick: clip.tick + 2 * Q,
      in: 41143,
      len: 20571,
    });
    const later = parseSong(
      text.replace(
        'bar: 2.1 | in: 0 | len: 61714',
        'bar: 2.2 | in: 20571 | len: 41143',
      ),
    );
    const moved = arrangeModel(later, songToEngine(later)).tracks[0].clips[0];
    expect(
      trimmedShape(moved, songToEngine(later), 'start', moved.tick - Q),
    ).toMatchObject({ tick: moved.tick - Q, in: 0, len: 61714 });
  });

  it('keeps a gain within −60…+24 dB in tenths, 0 unwritten', () => {
    expect(gainValue(-3.26)).toBe('-3.3');
    expect(gainValue(-100)).toBe('-60');
    expect(gainValue(30)).toBe('24');
    expect(gainValue(0)).toBeUndefined();
    expect(gainValue(Number.NaN)).toBeUndefined();
  });
});

describe('takes of a place (D11)', () => {
  const MID = `${'cd'.repeat(32)}.mid`;
  const clip = (id: string, bar: number, bars: number, more = '') =>
    `{x_clip: ${id} | m1 | ${MID} | bar: ${bar}.1 | in: 0 | len: ${bars * BAR}${more}}`;
  const MUTE = ' | mute: 1';
  const clipsOf = (...lines: string[]) => {
    const { parsed, engine } = song([
      '{x_track: m1 | ピアノ | midi}',
      ...lines,
    ]);
    return arrangeModel(parsed, engine, () => undefined).tracks[0].clips;
  };
  const shown = (...lines: string[]) =>
    takeGroups(clipsOf(...lines)).map((g) => [
      g.top.place.clip.id,
      g.takes.map((c) => c.place.clip.id).join(' '),
      g.passes,
    ]);

  it('puts the muted clips under the one that sounds', () => {
    expect(
      shown(
        clip('a', 1, 2, MUTE),
        clip('b', 1, 2, ' | pass: 1 | mute: 1'),
        clip('c', 2, 2),
        // Only next to it.
        clip('d', 4, 1, MUTE),
      ),
    ).toEqual([['c', 'a b c', false]]);
    expect(
      shown(
        clip('a', 1, 2, ' | pass: 1 | mute: 1'),
        clip('b', 1, 2, ' | pass: 3'),
      ),
    ).toEqual([['b', 'a b', true]]);
    // Two that sound at once are no takes of each other.
    expect(shown(clip('a', 1, 2), clip('b', 1, 2))).toEqual([]);
    // … but one place once a muted one is there.
    expect(
      shown(clip('a', 1, 2), clip('b', 1, 2), clip('c', 1, 1, MUTE)),
    ).toEqual([['b', 'a b c', false]]);
    // A long one is a take of both places it lies under.
    expect(
      shown(clip('a', 1, 4, MUTE), clip('b', 1, 2), clip('c', 3, 2, MUTE)),
    ).toEqual([
      ['b', 'a b', false],
      ['c', 'a c', false],
    ]);
    // All of them muted: the last is on top.
    expect(shown(clip('a', 1, 2, MUTE), clip('b', 1, 2, MUTE))).toEqual([
      ['b', 'a b', false],
    ]);
  });

  it('lets one be heard in place of all it overlaps', () => {
    const lines = [
      clip('a', 1, 3, MUTE),
      clip('b', 1, 1),
      clip('c', 2, 1),
      clip('d', 4, 1),
    ];
    const clips = clipsOf(...lines);
    expect(chooseTake(clips, clips[0])).toEqual([
      [lines[0], clip('a', 1, 3)],
      [lines[1], clip('b', 1, 1, MUTE)],
      [lines[2], clip('c', 2, 1, MUTE)],
    ]);
    expect(chooseTake(clips, clips[1])).toEqual([]);
  });
});
