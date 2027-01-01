import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUDITION_PROJECT,
  auditionOf,
  createVersionPlayer,
  type AuditionHost,
} from './audition';
import { createFakeAudioEngine } from './fakeAudioEngine';
import { readEngineSong } from './readSong';

const line = (file: string, rest = 'bar: 3.1 | in: 960 | len: 3840') =>
  `{x_clip: midi-1 | m1 | ${file.repeat(64)}.mid | ${rest}}`;
const SONG = `{title: S}
{tempo: 120}
{time: 4/4}

[C]a [G]b [C]c [G]d
{x_track: m1 | ドラム | midi | sound: drums | kit: ad5}
${line('a')}
{x_mix: track:m1 | gain: -6}
`;
const song = readEngineSong(SONG, null)!;

describe('auditionOf', () => {
  it('is the version alone on its track, also a muted one', () => {
    expect(
      auditionOf(
        SONG,
        line('b', 'bar: 3.1 | in: 0 | len: 960 | mute: 1'),
        song,
      ),
    ).toEqual({
      track: {
        id: 'm1',
        sound: 'drums',
        kit: 'ad5',
        clips: [
          {
            id: 'midi-1',
            blob: `${'b'.repeat(64)}.mid`,
            tick: 7680,
            in: 0,
            len: 960,
          },
        ],
      },
      start: 7680,
      end: 8640,
    });
  });

  it('is an audio clip with its written fades (D14)', () => {
    const audio = (id: string, rest: string) =>
      `{x_clip: ${id} | v1 | ${'c'.repeat(64)}.wav | rate: 48000 | ${rest}}`;
    const text = `${SONG}{x_track: v1 | 歌 | audio}
${audio('a', 'bar: 1.1 | in: 0 | len: 96000')}
${audio('b', 'bar: 1.3 | in: 0 | len: 96000')}
`;
    const version = audio(
      'b',
      'bar: 3.1 | in: 0 | len: 96000 | fadeout: 4800 slow | reverse: 1 | mute: 1',
    );
    expect(auditionOf(text, version, readEngineSong(text, null)!)).toEqual({
      clip: {
        id: 'b',
        track: 'v1',
        blob: `${'c'.repeat(64)}.wav`,
        in: 0,
        len: 96000,
        tick: 7680,
        gain: 0,
        mute: false,
        reverse: true,
        start: null,
        end: { fade: 4800, curve: 'slow' },
      },
      start: 7680,
      seconds: 2,
    });
  });

  it('has no place without its track', () => {
    expect(auditionOf(SONG, line('b').replace('m1', 'gone'), song)).toBeNull();
  });
});

describe('createVersionPlayer', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms = 400) => vi.advanceTimersByTimeAsync(ms);

  async function setup() {
    const engine = createFakeAudioEngine();
    await engine.start();
    await engine.call('project.set', { id: 'song' });
    await engine.call('transport.loop', { on: true, startBar: 1, endBar: 3 });
    await engine.call('transport.seek', { seconds: 1.5 });
    const silence = vi.fn(async () => {});
    const host: AuditionHost = {
      prepare: async () => {},
      silence,
      refresh: async () => {},
      song: () => ({ text: SONG, song, bpm: 120 }),
    };
    const player = createVersionPlayer(engine);
    player.attach(host);
    player.setReady(true);
    engine.calls.length = 0;
    const methods = () => engine.calls.map((c) => c.method);
    const meters = async () => (await engine.status()).meters!;
    return { engine, player, silence, methods, meters };
  }

  it('plays one version alone and puts the song back at its end', async () => {
    const { engine, player, silence, methods, meters } = await setup();
    player.play(line('b'));
    await pass();
    expect(player.get().playing).toBe(line('b'));
    expect(silence).toHaveBeenLastCalledWith(true);
    expect(methods()).toEqual([
      'transport.stop',
      'project.set',
      'channel.set',
      'midi.set',
      'transport.loop',
      'transport.seek',
      'transport.play',
    ]);
    expect(engine.calls[2].params).toMatchObject({
      project: AUDITION_PROJECT,
      id: 'm1',
      gain: -6,
    });
    // Bar 3 at 120 bpm.
    expect(await meters()).toMatchObject({
      playing: true,
      seconds: 4,
      loop: null,
    });

    engine.advance(2.2);
    await pass();
    expect(player.get().playing).not.toBeNull(); // the last notes ring
    engine.advance(0.4);
    await pass();
    expect(player.get().playing).toBeNull();
    expect(silence).toHaveBeenLastCalledWith(false);
    expect(methods()).toContain('project.remove');
    expect(await meters()).toMatchObject({
      playing: false,
      seconds: 1.5,
      loop: { startBar: 1, endBar: 3 },
    });
  });

  it('plays a version of an audio clip (D14)', async () => {
    const { engine, player, methods } = await setup();
    const text = `${SONG}{x_track: v1 | 歌 | audio}\n`;
    const version = `{x_clip: a | v1 | ${'c'.repeat(64)}.wav | rate: 48000 | bar: 3.1 | in: 0 | len: 48000}`;
    player.attach({
      prepare: async () => {},
      silence: async () => {},
      refresh: async () => {},
      song: () => ({ text, song: readEngineSong(text, null), bpm: 120 }),
    });
    player.setReady(true);
    player.play(version);
    await pass();
    expect(player.get().playing).toBe(version);
    expect(methods()).not.toContain('midi.set');
    expect(
      engine.calls.find((c) => c.method === 'clip.set')!.params,
    ).toMatchObject({ project: AUDITION_PROJECT, id: 'a', mute: false });
    engine.advance(2);
    await pass();
    expect(player.get().playing).toBeNull();
  });

  it('says that the file of an audio clip has not come', async () => {
    const { engine, player } = await setup();
    const text = `${SONG}{x_track: v1 | 歌 | audio}\n`;
    player.attach({
      prepare: async () => {},
      silence: async () => {},
      refresh: async () => {},
      song: () => ({ text, song: readEngineSong(text, null), bpm: 120 }),
    });
    player.setReady(true);
    const call = engine.call;
    engine.call = async (method, params) =>
      method === 'clip.set' ? { waiting: true } : call(method, params);
    player.play(
      `{x_clip: a | v1 | ${'c'.repeat(64)}.wav | bar: 3.1 | in: 0 | len: 48000}`,
    );
    await pass();
    expect(player.get()).toMatchObject({
      playing: null,
      error: { message: expect.stringContaining('not come') },
    });
  });

  it('goes from one version to the other, then back where the song was', async () => {
    const { engine, player, meters } = await setup();
    player.play(line('a'));
    await pass();
    engine.advance(1);
    player.play(line('b'));
    await pass();
    expect(player.get().playing).toBe(line('b'));
    expect((await meters()).seconds).toBe(4);
    const sent = engine.calls.filter((c) => c.method === 'midi.set');
    expect(JSON.stringify(sent.at(-1)!.params)).toContain('b'.repeat(64));
    player.stop();
    await pass();
    expect(await meters()).toMatchObject({
      playing: false,
      seconds: 1.5,
      loop: { startBar: 1, endBar: 3 },
    });
  });

  it('a stop right after the start leaves nothing playing', async () => {
    const { player, silence, meters } = await setup();
    player.play(line('a'));
    player.stop();
    await pass();
    expect((await meters()).playing).toBe(false);
    expect(silence).not.toHaveBeenCalledWith(true);
  });

  it('says why a version does not play', async () => {
    const { engine, player, silence, meters } = await setup();
    player.play(line('b').replace('m1', 'gone'));
    await pass();
    expect(player.get()).toMatchObject({ playing: null, error: 'cannot' });
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'midi.set') throw new Error('broken');
      return call(method, params);
    };
    player.play(line('b'));
    await pass();
    expect(player.get().error).toEqual({ message: 'Error: broken' });
    expect(silence).toHaveBeenLastCalledWith(false);
    expect((await meters()).seconds).toBe(1.5);
  });

  it('takes its project out of an engine that died and came back', async () => {
    const { engine, player } = await setup();
    player.play(line('b'));
    await pass();
    const { call, status } = engine;
    engine.status = async () => ({ ...(await status()), state: 'restarting' });
    engine.call = async () => {
      throw new Error('down');
    };
    await pass();
    expect(player.get().playing).toBeNull();
    Object.assign(engine, { call, status });
    engine.calls.length = 0;
    await pass(1100);
    expect(engine.calls).toEqual([
      { method: 'project.remove', params: { id: AUDITION_PROJECT } },
    ]);
  });

  it.each(['another song', 'a take'])('stops for %s', async (why) => {
    const { player, silence, meters } = await setup();
    player.play(line('b'));
    await pass();
    if (why === 'a take') player.setReady(false);
    else {
      player.attach(null);
      player.attach({
        prepare: async () => {},
        silence: async () => expect.unreachable(),
        refresh: async () => {},
        song: () => ({ text: null, song: null, bpm: 120 }),
      });
    }
    await pass();
    expect(player.get()).toMatchObject({ ready: false, playing: null });
    // The song that was made silent sounds again.
    expect(silence).toHaveBeenLastCalledWith(false);
    expect(await meters()).toMatchObject({
      playing: false,
      seconds: 1.5,
      loop: { startBar: 1, endBar: 3 },
    });
  });

  it('stops a play the meters do not show yet', async () => {
    const { engine, player, methods } = await setup();
    const { status } = engine;
    // Meters that never say it plays.
    engine.status = async () => {
      const s = await status();
      return { ...s, meters: { ...s.meters!, playing: false } };
    };
    player.play(line('b'));
    await pass();
    expect(methods().at(-1)).toBe('transport.play');
    player.stop();
    await pass();
    expect(methods().slice(methods().lastIndexOf('transport.play'))).toContain(
      'transport.stop',
    );
    // And one that is never heard of is given up.
    player.play(line('b'));
    await pass();
    expect(player.get().playing).not.toBeNull();
    await pass(3500);
    expect(player.get().playing).toBeNull();
  });
});
