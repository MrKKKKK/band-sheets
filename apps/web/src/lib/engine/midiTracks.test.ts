import { describe, expect, it } from 'vitest';
import { createFakeEngine } from './fakeEngine';
import {
  forgetMidi,
  loadMidi,
  withPlayedEdit,
  type EngineMidiTrack,
} from './midiTracks';
import { playAs } from './playAs';
import { readEngineSong } from './readSong';

const MID = `${'ab'.repeat(32)}.mid`;
const LATE = `${'cd'.repeat(32)}.mid`;

const TEXT = `{title: x}
{tempo: 120}
{start_of_verse: A}
[C]a [G]b
{end_of_verse}
{x_track: a1 | 歌 | audio}
{x_track: m1 | ドラム | midi | sound: drums | kit: ad5, 31=-}
{x_track: m2 | ピアノ | midi | kit: ad5}
{x_clip: k1 | m1 | ${MID} | bar: 2.1 | in: 480 | len: 3840}
{x_clip: k2 | m1 | ${MID} | bar: 1.1 | in: 0 | len: 960 | mute: 1}
{x_clip: k3 | m2 | ${LATE} | bar: 1.1 | in: 0 | len: 960}
{x_mix: track:m1 | gain: -3}
`;

const read = () => readEngineSong(TEXT, null)!;

describe('the MIDI tracks the engine gets (D11)', () => {
  it('reads each with the clips that sound', () => {
    const song = read();
    expect(song.midi).toEqual([
      {
        id: 'm1',
        sound: 'drums',
        kit: 'ad5, 31=-',
        clips: [{ id: 'k1', blob: MID, tick: 3840, in: 480, len: 3840 }],
      },
      {
        id: 'm2',
        sound: 'chords',
        clips: [{ id: 'k3', blob: LATE, tick: 0, in: 0, len: 960 }],
      },
    ]);
    expect(song.clips).toEqual([]);
    expect(song.trackIds).toEqual(['a1', 'm1', 'm2']);
    expect(song.mix?.channels).toMatchObject([
      { kind: 'track', id: 'm1', gain: -3 },
    ]);
  });

  it('plays the clip that is being edited as it is now', () => {
    const { midi = [] } = read();
    const played = withPlayedEdit(midi, { clip: 'k1', edit: 7, rev: 2 });
    expect(played[0].clips[0]).toMatchObject({ blob: MID, edit: 7, rev: 2 });
    expect(played[1]).toBe(midi[1]);
    expect(withPlayedEdit(midi, null)).toBe(midi);
  });

  it('follows a setlist in key and tempo', () => {
    const at = (as: Parameters<typeof playAs>[1]) =>
      playAs(read(), as).midi?.map((m) => [m.transpose, m.clips.length]);
    expect(at({ transpose: -2 })).toEqual([
      [-2, 1],
      [-2, 1],
    ]);
    expect(at({ tempo: 90 })).toEqual([
      [undefined, 1],
      [undefined, 1],
    ]);
  });
});

describe('loadMidi', () => {
  const tracks = () => read().midi!;

  it('sends what changed, a mute alone, and takes out what went', async () => {
    const engine = createFakeEngine({ state: 'running' });
    const sent = () =>
      engine.calls
        .splice(0)
        .map(({ method, params }) => [
          method,
          params?.track,
          'clips' in params! ? 'notes' : params?.mute,
        ]);
    const first = await loadMidi(engine, 'p', tracks(), new Map());
    expect(sent()).toEqual([
      ['midi.set', 'm1', 'notes'],
      ['midi.set', 'm2', 'notes'],
    ]);
    expect(engine.midi.p.m1).toMatchObject({ kit: 'ad5, 31=-', mute: false });

    const silent = new Set(['m1']);
    const second = await loadMidi(engine, 'p', tracks(), first.sent, silent);
    expect(sent()).toEqual([['midi.set', 'm1', true]]);

    const [m1] = tracks();
    const moved: EngineMidiTrack = { ...m1, sound: 'bass' };
    const third = await loadMidi(engine, 'p', [moved], second.sent, silent);
    expect(sent()).toEqual([
      ['midi.remove', 'm2', undefined],
      ['midi.set', 'm1', 'notes'],
    ]);
    // Not known any more: everything again, and gone ones still go.
    await loadMidi(engine, 'p', [], forgetMidi(third.sent));
    expect(sent()).toEqual([['midi.remove', 'm1', undefined]]);
  });

  it('asks again only for a track whose file has not come', async () => {
    const engine = createFakeEngine({ state: 'running' });
    engine.missingBlobs.add(LATE);
    const first = await loadMidi(engine, 'p', tracks(), new Map());
    expect(first.waiting).toEqual(['k3']);
    engine.calls.length = 0;
    engine.missingBlobs.clear();
    const second = await loadMidi(engine, 'p', tracks(), first.sent);
    expect(engine.calls.map((c) => c.params?.track)).toEqual(['m2']);
    expect(second.waiting).toEqual([]);
    engine.calls.length = 0;
    await loadMidi(engine, 'p', tracks(), second.sent);
    expect(engine.calls).toEqual([]);
  });

  it('says once what cannot be read or is refused', async () => {
    const calls: unknown[] = [];
    const engine = {
      call: async (_: string, params?: Record<string, unknown>) => {
        calls.push(params?.track);
        if (params?.track === 'm2') throw new Error('too many tracks');
        return { waiting: [], failed: [{ id: 'k1', error: 'not MIDI' }] };
      },
    };
    const first = await loadMidi(engine, 'p', tracks(), new Map());
    expect(first.failed.map((f) => [f.id, f.error])).toEqual([
      ['k1', 'not MIDI'],
      ['m2', 'Error: too many tracks'],
    ]);
    expect(first.sent.get('m1')?.notes).toBe(first.failed[0].notes);
    const second = await loadMidi(engine, 'p', tracks(), first.sent);
    expect(calls).toEqual(['m1', 'm2']);
    expect([...second.kept]).toEqual(first.failed.map((f) => f.notes));
    expect(second.failed).toEqual([]);
    // A refused track has nothing to mute.
    const silent = new Set(['m1', 'm2']);
    await loadMidi(engine, 'p', tracks(), second.sent, silent);
    expect(calls).toEqual(['m1', 'm2', 'm1']);
  });

  it('sends the whole track when its mute fails, and stops a refused one', async () => {
    const fake = createFakeEngine({ state: 'running' });
    const fail = { mute: false, all: false };
    const engine = {
      call: async (
        method: Parameters<typeof fake.call>[0],
        params?: Record<string, unknown>,
      ) => {
        const whole = 'clips' in params!;
        if (method === 'midi.set' && (fail.all || (fail.mute && !whole)))
          throw new Error('no');
        return fake.call(method, params);
      },
    };
    const [m1] = tracks();
    const first = await loadMidi(engine, 'p', [m1], new Map());
    fail.mute = true;
    const silent = new Set(['m1']);
    const second = await loadMidi(engine, 'p', [m1], first.sent, silent);
    expect(second.failed).toEqual([]);
    expect([...second.kept]).toEqual([]);
    expect(fake.midi.p.m1).toMatchObject({ mute: true });

    fail.all = true;
    const bass: EngineMidiTrack = { ...m1, sound: 'bass' };
    const third = await loadMidi(engine, 'p', [bass], second.sent, silent);
    expect(third.failed.map((f) => f.id)).toEqual(['m1']);
    expect(fake.midi.p.m1).toBeUndefined();
  });
});
