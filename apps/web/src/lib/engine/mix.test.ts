import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { createFakeEngine } from './fakeEngine';
import { engineMix, loadChannels, masterGain } from './mix';
import { songToEngine } from './songParts';

const SONG = [
  '{title: S}',
  '{key: C}',
  '',
  '{start_of_verse: A}',
  '[C]la la',
  '{end_of_verse}',
  '',
  '{start_of_part: Bass}',
  '\\section "A"',
  ':1 C2',
  '{end_of_part}',
  '',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: rv | リバーブ | return}',
  '{x_track: dl | ディレイ | return}',
  '{x_track: m1 | 未来 | hologram}',
  '{x_mix: master | gain: -2}',
  '{x_mix: track:a1 | gain: 20 | pan: L50 | send: rv -12, nope -3, rv -1}',
  '{x_mix: track:a1 | gain: -40}',
  '{x_mix: part:Bass | pan: R100 | send: dl -6}',
  '{x_mix: chart:chords | gain: -4}',
  '{x_mix: track:rv | gain: -3 | send: dl -6}',
  '{x_mix: track:m1 | gain: -3}',
  '{x_mix: part:Gone | gain: -3}',
].join('\n');

describe('engineMix', () => {
  it('makes the channels of the lines the song can play, and every return', () => {
    const song = parseSong(SONG);
    const mix = engineMix(song, songToEngine(song));
    expect(mix.masterDb).toBe(-2);
    expect(mix.channels).toEqual([
      { kind: 'part', id: 'Bass', gain: 0, pan: 1, sends: { dl: -6 } },
      { kind: 'part', id: 'chart:chords', gain: -4, pan: 0, sends: {} },
      // The first line of a channel wins; a fader goes up to +12; a send
      // only to a return the song has, the first of each.
      { kind: 'track', id: 'a1', gain: 12, pan: -0.5, sends: { rv: -12 } },
      // A return never sends.
      { kind: 'return', id: 'rv', gain: -3, pan: 0, sends: {} },
      { kind: 'return', id: 'dl', gain: 0, pan: 0, sends: {} },
    ]);
  });

  it('takes the first line of a part spelt two ways, and of the master', () => {
    const song = parseSong(
      `${SONG}\n{x_mix: part:B%61ss | gain: -9}\n{x_mix: master | gain: -7}`,
    );
    const mix = engineMix(song, songToEngine(song));
    expect(mix.masterDb).toBe(-2);
    expect(mix.channels.filter((c) => c.id === 'Bass')).toHaveLength(1);
    expect(mix.channels.find((c) => c.id === 'Bass')?.gain).toBe(0);
  });

  it('sends to a return named like an Object member', () => {
    const song = parseSong(
      [
        '{x_track: a1 | 歌 | audio}',
        '{x_track: toString | 名前 | return}',
        '{x_mix: track:a1 | send: toString -3}',
      ].join('\n'),
    );
    const [a1] = engineMix(song, songToEngine(song)).channels;
    expect(a1).toMatchObject({ id: 'a1', sends: { toString: -3 } });
  });

  it('has no channels and a 0 dB master without lines', () => {
    const song = parseSong('{title: S}\n');
    expect(engineMix(song, songToEngine(song))).toEqual({
      channels: [],
      masterDb: 0,
    });
  });

  it('turns the master dB into the bus gain', () => {
    expect(masterGain(0)).toBe(1);
    expect(masterGain(-60)).toBe(0);
    expect(masterGain(12)).toBe(2);
    expect(masterGain(-6)).toBeCloseTo(0.501, 3);
  });
});

describe('loadChannels', () => {
  it('sends what changed and removes what the song no longer has', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const a = { kind: 'track' as const, id: 'a1', gain: -3, pan: 0, sends: {} };
    const rv = {
      kind: 'return' as const,
      id: 'rv',
      gain: 0,
      pan: 0,
      sends: {},
    };
    const first = await loadChannels(engine, 'p', [a, rv], new Map());
    expect(engine.channels.p['track:a1']).toMatchObject({ gain: -3 });
    engine.calls.length = 0;

    const second = await loadChannels(
      engine,
      'p',
      [{ ...a, gain: -6 }],
      first.sent,
    );
    expect(engine.calls.map((c) => c.method)).toEqual([
      'channel.remove',
      'channel.set',
    ]);
    expect(engine.channels.p['return:rv']).toBeUndefined();
    expect(engine.channels.p['track:a1']).toMatchObject({ gain: -6 });

    engine.calls.length = 0;
    await loadChannels(engine, 'p', [{ ...a, gain: -6 }], second.sent);
    expect(engine.calls).toEqual([]);
  });

  it('says the first refusal and tries it again on the next load', async () => {
    const engine = createFakeEngine();
    await engine.start();
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'channel.set') throw new Error('too many tracks');
      return call(method, params);
    };
    const a = { kind: 'track' as const, id: 'a1', gain: 0, pan: 0, sends: {} };
    const result = await loadChannels(engine, 'p', [a], new Map());
    expect(result.failed).toContain('too many tracks');
    expect(result.sent.size).toBe(0);
    engine.call = call;
    const again = await loadChannels(engine, 'p', [a], result.sent);
    expect(again.failed).toBeUndefined();
    expect(engine.channels.p['track:a1']).toMatchObject({ gain: 0 });
  });
});
