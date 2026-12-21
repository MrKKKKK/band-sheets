import { describe, expect, it } from 'vitest';
import {
  ARRANGE_ZOOMS,
  arrangeBars,
  arrangeModel,
  audible,
  beatStart,
  followScroll,
  framesToTicks,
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
      '{x_track: m1 | MIDI | midi}',
      `{x_clip: c1 | a1 | ${BLOB} | at: サビ#1 1.1 | bar: 3.1 | in: 0 | len: 96000}`,
      `{x_clip: c2 | m1 | ${BLOB} | bar: 1.1 | in: 0 | len: 100}`,
      `{x_clip: c3 | a1 | ${BLOB} | in: 0 | len: 100}`,
      `{x_clip: c4 | a1 | ${BLOB} | bar: 9.1 | in: 0 | len: 48000 | rate: 24000}`,
    ]);
    const model = arrangeModel(parsed, engine);
    expect(model.tracks.map((t) => t.id)).toEqual(['a1']);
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
