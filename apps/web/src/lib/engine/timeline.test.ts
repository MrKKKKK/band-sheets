import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from './songParts';
import { createFakeEngine } from './fakeEngine';
import {
  atOfPlace,
  clipParams,
  engineClips,
  followSection,
  keepPlace,
  loadClips,
  placeOfAt,
  removeGoneClips,
  resolveClips,
  tickOf,
} from './timeline';
import { readEngineSong } from './readSong';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;
const MID = `${'ab'.repeat(32)}.mid`;

/** A (2 bars), サビ (3 bars), A (2 bars), then the clips. */
function song(clips: string[], time = '4/4') {
  return parseSong(
    [
      `{time: ${time}}`,
      '{start_of_verse: A}',
      '[C]a [G]b',
      '{end_of_verse}',
      '{start_of_chorus: サビ}',
      '[F]x [C]y [G]z',
      '{end_of_chorus}',
      '{start_of_verse: A}',
      '[C]a [G]b',
      '{end_of_verse}',
      '{x_track: t1 | 録音 | audio}',
      '{x_track: m1 | MIDI | midi}',
      ...clips,
    ].join('\n'),
  );
}

const clip = (id: string, rest: string, blob = BLOB) =>
  `{x_clip: ${id} | t1 | ${blob} | ${rest} | in: 0 | len: 48000}`;

describe('places', () => {
  const s = songToEngine(song([]));

  it('counts the viewer sections', () => {
    expect(s.sections.map((x) => [x.label, x.firstBar, x.bars])).toEqual([
      ['A', 1, 2],
      ['サビ', 3, 3],
      ['A', 6, 2],
    ]);
    expect(s.barSizes).toHaveLength(7);
  });

  it('turns bar.beat into ticks, also past the end', () => {
    expect(tickOf(s, { bar: 1, beat: 1 })).toBe(0);
    expect(tickOf(s, { bar: 3, beat: 2 })).toBe(2 * BAR + Q);
    expect(tickOf(s, { bar: 9, beat: 1 })).toBe(8 * BAR);
  });

  it('uses the beat of the time signature', () => {
    const six = songToEngine(song([], '6/8'));
    expect(tickOf(six, { bar: 2, beat: 4 })).toBe(6 * 480 + 3 * 480);
  });

  it('finds at and back', () => {
    expect(placeOfAt(s, { label: 'A', n: 2, bar: 2, beat: 3 })).toEqual({
      bar: 7,
      beat: 3,
    });
    expect(placeOfAt(s, { label: 'A', n: 3, bar: 1, beat: 1 })).toBeUndefined();
    expect(
      placeOfAt(s, { label: 'サビ', n: 1, bar: 4, beat: 1 }),
    ).toBeUndefined();
    expect(placeOfAt(s, { label: 'B', n: 1, bar: 1, beat: 1 })).toBeUndefined();
    expect(atOfPlace(s, { bar: 6, beat: 2 })).toEqual({
      label: 'A',
      n: 2,
      bar: 1,
      beat: 2,
    });
    expect(atOfPlace(s, { bar: 8, beat: 1 })).toBeUndefined();
  });
});

describe('sections without a label and changing time signatures', () => {
  it('counts sections without a label as #n of the label ""', () => {
    const doc = parseSong(
      [
        '[C]a [G]b',
        '',
        '{start_of_verse: A}',
        '[C]a',
        '{end_of_verse}',
        '',
        '[F]x [C]y [G]z',
        clip('loose', 'at: #2 3.1 | bar: 6.1'),
        clip('short', 'at: #2 4.1 | bar: 7.1'),
      ].join('\n'),
    );
    const engine = songToEngine(doc);
    expect(engine.sections.map((x) => [x.label, x.firstBar, x.bars])).toEqual([
      ['', 1, 2],
      ['A', 3, 1],
      ['', 4, 3],
    ]);
    const [loose, short] = resolveClips(doc, engine);
    expect([loose.tick, loose.check, loose.canFollow]).toEqual([
      5 * BAR,
      false,
      true,
    ]);
    // The section is shorter than `at` says: only 「この位置のままにする」.
    expect([short.tick, short.check, short.canFollow]).toEqual([
      6 * BAR,
      true,
      false,
    ]);
  });

  it('adds up bars of different sizes', () => {
    const engine = {
      ...songToEngine(song([])),
      barSizes: [
        { num: 4, den: 4 },
        { num: 3, den: 4 },
        { num: 6, den: 8 },
      ],
    };
    expect(tickOf(engine, { bar: 3, beat: 2 })).toBe(BAR + 3 * Q + Q / 2);
    // Past the end: the last bar's size.
    expect(tickOf(engine, { bar: 5, beat: 1 })).toBe(
      BAR + 3 * Q + 2 * 6 * (Q / 2),
    );
  });
});

describe('resolveClips', () => {
  it('places clips and marks what needs a look', () => {
    const doc = song([
      clip('ok', 'at: サビ#1 2.1 | bar: 4.1'),
      clip('moved', 'at: A#2 1.1 | bar: 9.1'),
      clip('gone', 'at: B#1 1.1 | bar: 2.1'),
      clip('bar-only', 'bar: 2.3'),
      clip('at-only', 'at: A#1 2.1'),
      clip('nowhere', 'gain: -3'),
      clip('bad-blob', 'bar: 1.1', '../x.wav'),
      clip('ok', 'bar: 1.1'),
    ]);
    const places = resolveClips(doc, songToEngine(doc));
    const view = places.map((p) => [
      p.clip.id,
      p.tick,
      p.check,
      p.canFollow,
      p.problem,
    ]);
    expect(view).toEqual([
      ['ok', 3 * BAR, false, true, undefined],
      ['moved', 8 * BAR, true, true, undefined],
      ['gone', BAR, true, false, undefined],
      ['bar-only', BAR + 2 * Q, false, false, undefined],
      ['at-only', BAR, false, true, undefined],
      ['nowhere', undefined, false, false, 'noPlace'],
      ['bad-blob', 0, false, false, 'blobName'],
      ['ok', 0, false, false, 'duplicate'],
    ]);
  });

  it('gives nothing for a song without clips', () => {
    const doc = song([]);
    expect(resolveClips(doc, songToEngine(doc))).toEqual([]);
  });

  it('writes the two choices as one line each', () => {
    const doc = song([
      clip('moved', 'at: A#2 1.1 | bar: 9.1 | gain: -3'),
      clip('past', 'at: A#1 1.1 | bar: 12.1'),
      clip('gone', 'at: B#1 1.1 | bar: 2.1'),
    ]);
    const engine = songToEngine(doc);
    const [moved, past, gone] = resolveClips(doc, engine);
    expect(followSection(moved)).toBe(
      clip('moved', 'at: A#2 1.1 | bar: 6.1 | gain: -3'),
    );
    // Past the song's end there is no section: `at` is taken off.
    expect(keepPlace(moved, engine)).toBe(clip('moved', 'bar: 9.1 | gain: -3'));
    expect(keepPlace(past, engine)).toBe(clip('past', 'bar: 12.1'));
    expect(followSection(gone)).toBeUndefined();
    expect(keepPlace(gone, engine)).toBe(
      clip('gone', 'at: A#1 2.1 | bar: 2.1'),
    );
  });
});

describe('the clips the engine plays (D6-2)', () => {
  it('leaves out clips without a range or an audio track, and muted ones', () => {
    const doc = song([
      clip('ok', 'bar: 2.1 | gain: -3'),
      clip('off', 'bar: 2.1 | mute: 1'),
      `{x_clip: no-len | t1 | ${BLOB} | bar: 1.1 | in: 0}`,
      `{x_clip: no-in | t1 | ${BLOB} | bar: 1.1 | len: 10}`,
      // A MIDI track plays `.mid`s (D11), an audio track the others.
      `{x_clip: wav | m1 | ${BLOB} | bar: 1.1 | in: 0 | len: 10}`,
      clip('mid', 'bar: 1.1', MID),
      `{x_clip: midi | m1 | ${MID} | bar: 1.1 | in: 0 | len: 10}`,
      `{x_clip: lost | t9 | ${BLOB} | bar: 1.1 | in: 0 | len: 10}`,
      clip('nowhere', 'gain: 1'),
    ]);
    const places = resolveClips(doc, songToEngine(doc));
    expect(places.map((p) => p.problem)).toEqual([
      undefined,
      undefined,
      'noRange',
      'noRange',
      'blobName',
      'blobName',
      undefined,
      'notAudio',
      'noPlace',
    ]);
    expect(engineClips(places)).toEqual([
      {
        id: 'ok',
        track: 't1',
        blob: BLOB,
        in: 0,
        len: 48000,
        tick: BAR,
        gain: -3,
        mute: false,
        start: null,
        end: null,
      },
    ]);
  });

  it('says what happens at their ends, and which way they play (D14)', () => {
    const at = (id: string, fields: string, blob = BLOB, track = 't1') =>
      `{x_clip: ${id} | ${track} | ${blob} | ${fields} | rate: 48000}`;
    const read = readEngineSong(
      [
        '{tempo: 120}',
        '{start_of_verse: A}',
        '[C]a [G]b',
        '{end_of_verse}',
        '{x_track: t1 | 歌 | audio}',
        '{x_track: t2 | ギター | audio}',
        // One sound split at 1.3; the second half and `c` overlap a beat.
        at('a', 'bar: 1.1 | in: 0 | len: 48000 | fadein: 480 slow'),
        at('a-s2', 'bar: 1.3 | in: 48000 | len: 72000'),
        at(
          'c',
          'bar: 2.1 | in: 0 | len: 48000 | fadeout: 0',
          `${'cd'.repeat(32)}.wav`,
        ),
        // Neither another track's nor a muted one is a neighbour.
        at('d', 'bar: 1.2 | in: 0 | len: 48000 | reverse: 1', BLOB, 't2'),
        at('e', 'bar: 1.3 | in: 0 | len: 48000 | mute: 1', BLOB, 't2'),
      ].join('\n'),
      null,
    )!;
    const cross = { fade: 24000, curve: 'fast' };
    expect(
      read.clips!.map((c) => {
        const p = clipParams('p', c, false);
        return [p.id, p.reverse, p.start, p.end];
      }),
    ).toEqual([
      ['a', undefined, { fade: 480, curve: 'slow' }, 'join'],
      ['a-s2', undefined, 'join', cross],
      ['c', undefined, cross, null],
      ['d', true, null, null],
    ]);
  });

  const a = {
    id: 'a',
    track: 't1',
    blob: BLOB,
    in: 0,
    len: 10,
    tick: 0,
    gain: 0,
    mute: false,
  };
  const b = { ...a, id: 'b', blob: `${'cd'.repeat(32)}.wav` };

  it('sends only the clips that changed and removes the gone ones', async () => {
    const engine = createFakeEngine({ state: 'running' });
    const first = await loadClips(engine, 'p', [a, b], new Map(), false);
    expect([...first.sent.keys()]).toEqual(['a', 'b']);
    expect(engine.clips.p.a).toMatchObject({ blob: BLOB, mute: false });

    engine.calls.length = 0;
    const moved = { ...a, tick: 960 };
    const second = await loadClips(engine, 'p', [moved], first.sent, false);
    expect(engine.calls.map((c) => [c.method, c.params?.id])).toEqual([
      ['clip.remove', 'b'],
      ['clip.set', 'a'],
    ]);
    expect(engine.clips.p.a.tick).toBe(960);

    // The practice speed mutes every clip.
    const slow = await loadClips(engine, 'p', [moved], second.sent, true);
    expect(engine.clips.p.a.mute).toBe(true);
    engine.calls.length = 0;
    await loadClips(engine, 'p', [moved], slow.sent, true);
    expect(engine.calls).toHaveLength(0);
  });

  it('mutes the clips of a silenced track (M / S) without changing them', async () => {
    const engine = createFakeEngine({ state: 'running' });
    const c = { ...a, id: 'c', track: 't2' };
    const first = await loadClips(
      engine,
      'p',
      [a, c],
      new Map(),
      false,
      new Set(['t2']),
    );
    expect(engine.clips.p.a.mute).toBe(false);
    expect(engine.clips.p.c.mute).toBe(true);
    engine.calls.length = 0;
    await loadClips(engine, 'p', [a, c], first.sent, false);
    expect(
      engine.calls.map((x) => [x.method, x.params?.id, x.params?.mute]),
    ).toEqual([['clip.set', 'c', false]]);
  });

  it('sends a clip again until its file has come', async () => {
    const engine = createFakeEngine({ state: 'running' });
    engine.missingBlobs.add(b.blob);
    const first = await loadClips(engine, 'p', [a, b], new Map(), false);
    expect(first.waiting).toEqual(['b']);
    expect([...first.sent.keys()]).toEqual(['a']);
    engine.missingBlobs.clear();
    const second = await loadClips(engine, 'p', [a, b], first.sent, false);
    expect(second.waiting).toEqual([]);
    expect(Object.keys(engine.clips.p)).toEqual(['a', 'b']);
  });

  it('says which clips could not be read and does not send them again', async () => {
    const engine = createFakeEngine({ state: 'running' });
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'clip.set' && params?.id === 'b') {
        throw new Error('broken.wav: not a WAV file');
      }
      return call(method, params);
    };
    const first = await loadClips(engine, 'p', [a, b], new Map(), false);
    expect(first.failed).toEqual([
      { id: 'b', error: 'Error: broken.wav: not a WAV file' },
    ]);
    const second = await loadClips(engine, 'p', [a, b], first.sent, false);
    expect(second.failed).toEqual([]);
    // A clip that goes (deleted, or muted) makes room: tried again.
    const third = await loadClips(engine, 'p', [b], second.sent, false);
    expect(third.failed.map((f) => f.id)).toEqual(['b']);
  });
});

describe('removeGoneClips (D7-1)', () => {
  it('removes only the clips the song lost, keeping what was sent of the rest', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const sent = new Map([
      ['c1', 'one'],
      ['gone', 'two'],
    ]);
    const kept = await removeGoneClips(
      engine,
      'p',
      [{ id: 'c1' } as Parameters<typeof removeGoneClips>[2][number]],
      sent,
    );
    expect([...kept]).toEqual([['c1', 'one']]);
    expect(engine.calls).toEqual([
      { method: 'clip.remove', params: { project: 'p', id: 'gone' } },
    ]);
  });
});
