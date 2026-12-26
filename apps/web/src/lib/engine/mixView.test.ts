import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import {
  addMixLine,
  faderDb,
  faderLabel,
  faderPosition,
  mixModel,
  stripLine,
  valuesOf,
} from './mixView';
import { songToEngine } from './songParts';

const SONG = [
  '{title: S}',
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
  '{x_track: a2 | | audio}',
  '{x_track: rv | リバーブ | return}',
  '{x_track: dl | ディレイ | return}',
  '{x_mix: master | gain: -2}',
  '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -12, other -3, rv -1 | x: y}',
  '{x_mix: track:a1 | gain: -40}',
  '{x_mix: part:Bass | pan: R100 | send: dl -6}',
  '{x_mix: track:rv | gain: -6}',
  '',
].join('\n');

const model = (text = SONG) => {
  const song = parseSong(text);
  return { song, model: mixModel(song, songToEngine(song)) };
};

describe('mixModel', () => {
  it('lists the audio tracks, then the parts, then the returns and the master', () => {
    const { model: m } = model();
    expect(m.strips.map((s) => [s.key, s.name, s.tone])).toEqual([
      ['track:a1', '歌', 'audio'],
      ['track:a2', 'a2', 'audio'],
      ['part:Bass', 'Bass', 'bass'],
      // The chart's chords (the view names it).
      ['part:chart:chords', '', 'chords'],
    ]);
    expect(m.returns.map((s) => s.key)).toEqual(['return:rv', 'return:dl']);
    expect(m.master).toMatchObject({ key: 'master', gain: -2 });
  });

  it('gives each strip the first line of its channel, and sends only to returns', () => {
    const { model: m } = model();
    const [a1, a2, bass] = m.strips;
    expect(a1).toMatchObject({ gain: -3.5, pan: -0.2, sends: { rv: -12 } });
    expect(a1.mix?.line).toContain('gain: -3.5');
    expect(a2).toMatchObject({ gain: 0, pan: 0, sends: {} });
    expect(a2.mix).toBeUndefined();
    expect(bass).toMatchObject({
      pan: 1,
      sends: { dl: -6 },
      channel: 'part:Bass',
    });
    expect(m.returns[0]).toMatchObject({ gain: -6, sends: {} });
  });
});

describe('stripLine', () => {
  it('changes only what moved, keeping every other setting as written', () => {
    const { model: m } = model();
    const a1 = m.strips[0];
    expect(stripLine(a1, { ...valuesOf(a1), gain: -6 })).toBe(
      '{x_mix: track:a1 | gain: -6 | pan: L20 | send: rv -12, other -3, rv -1 | x: y}',
    );
    expect(stripLine(a1, { ...valuesOf(a1), pan: 0 })).toBe(
      '{x_mix: track:a1 | gain: -3.5 | pan: C | send: rv -12, other -3, rv -1 | x: y}',
    );
  });

  it('writes a send in its place, adds a new one last and leaves an off one out', () => {
    const { model: m } = model();
    const a1 = m.strips[0];
    expect(
      stripLine(a1, { ...valuesOf(a1), sends: { rv: -9.26, dl: -18 } }),
    ).toBe(
      '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -9.3, other -3, dl -18 | x: y}',
    );
    expect(stripLine(a1, { ...valuesOf(a1), sends: { rv: -60 } })).toBe(
      '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: other -3 | x: y}',
    );
    const bass = m.strips[2];
    expect(stripLine(bass, { ...valuesOf(bass), sends: { dl: -60 } })).toBe(
      '{x_mix: part:Bass | pan: R100}',
    );
  });

  it('makes a new line for a strip without one, and nothing when nothing changes', () => {
    const { model: m } = model();
    const a2 = m.strips[1];
    expect(stripLine(a2, valuesOf(a2))).toBeUndefined();
    expect(stripLine(a2, { ...valuesOf(a2), gain: 0.04 })).toBeUndefined();
    expect(
      stripLine(a2, { ...valuesOf(a2), gain: -1, sends: { rv: -60 } }),
    ).toBe('{x_mix: track:a2 | gain: -1}');
    expect(
      stripLine(a2, { ...valuesOf(a2), pan: 0.5, sends: { dl: -3 } }),
    ).toBe('{x_mix: track:a2 | pan: R50 | send: dl -3}');
  });

  it('names a part with characters a line cannot hold by its encoded channel', () => {
    const { model: m } = model(
      SONG.replace(/Bass/g, 'B|a{s}s').replace(
        '{x_mix: part:B|a{s}s',
        '{x_mix: part:none',
      ),
    );
    const part = m.strips[2];
    expect(part.channel).toBe('part:B%7Ca%7Bs%7Ds');
    expect(stripLine(part, { ...valuesOf(part), gain: -2 })).toBe(
      '{x_mix: part:B%7Ca%7Bs%7Ds | gain: -2}',
    );
  });
});

describe('a return named like an Object method', () => {
  it('has no send until one is written, and writes nothing for an off one', () => {
    const text = `{title: S}
{x_track: a1 | 歌 | audio}
{x_track: toString | リバーブ | return}
`;
    const { model: m } = model(text);
    const a1 = m.strips[0];
    expect(a1.sends).toEqual({});
    expect(
      stripLine(a1, { ...valuesOf(a1), sends: { toString: -60 } }),
    ).toBeUndefined();
    expect(stripLine(a1, { ...valuesOf(a1), sends: { toString: -6 } })).toBe(
      '{x_mix: track:a1 | send: toString -6}',
    );
  });
});

describe('addMixLine', () => {
  it('puts a new line after the last mix line, else after the timeline, else at the end', () => {
    const { song } = model();
    const text = addMixLine(
      SONG,
      song.timeline,
      '{x_mix: track:a2 | gain: -1}',
    );
    expect(text.split('\n').slice(-3)).toEqual([
      '{x_mix: track:rv | gain: -6}',
      '{x_mix: track:a2 | gain: -1}',
      '',
    ]);
    const plain =
      '{title: S}\n{x_track: a1 | 歌 | audio}\n{start_of_verse: A}\n';
    expect(
      addMixLine(plain, parseSong(plain).timeline, '{x_mix: master | gain: 1}'),
    ).toBe(
      '{title: S}\n{x_track: a1 | 歌 | audio}\n{x_mix: master | gain: 1}\n{start_of_verse: A}\n',
    );
    expect(addMixLine('{title: S}\r\n', undefined, 'L')).toBe(
      '{title: S}\r\nL\r\n',
    );
  });
});

describe('the fader', () => {
  it('puts 0 dB three quarters up, −∞ at the bottom and the top at the strip’s highest', () => {
    expect(faderPosition(-60)).toBe(0);
    expect(faderPosition(-100)).toBe(0);
    expect(faderPosition(0)).toBe(0.75);
    expect(faderPosition(12)).toBe(1);
    expect(faderPosition(6, 6)).toBe(1);
    expect(faderPosition(0, 6)).toBeCloseTo(0.857, 3);
  });

  it('reads a travel back as dB to 0.1', () => {
    for (const db of [-50, -20, -3.5, 0, 2.5, 12])
      expect(faderDb(faderPosition(db))).toBe(db);
    expect(faderDb(0)).toBe(-60);
    expect(faderDb(1, 6)).toBe(6);
  });

  it('labels a level with its sign', () => {
    expect(faderLabel(-3.5)).toBe('−3.5');
    expect(faderLabel(2)).toBe('+2.0');
    expect(faderLabel(-0.01)).toBe('0.0');
    expect(faderLabel(-60)).toBe('−∞');
  });
});
