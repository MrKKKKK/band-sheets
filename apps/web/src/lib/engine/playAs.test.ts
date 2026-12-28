import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { playAs, playsAltered } from './playAs';
import { songToEngine } from './songParts';

const song = {
  ...songToEngine(
    parseSong(`{title: 帰り道}
{key: C}
{tempo: 100}
{start_of_verse: A}
[C]--------|
{end_of_verse}
{start_of_part: 歌}
\\section "A"
:4 C4 D4 E4 F4 |
{end_of_part}
{start_of_part: ドラム}
\\instrument percussion
\\section "A"
:4 BD SD BD SD |
{end_of_part}
`),
  ),
  clips: [
    {
      id: 'c1',
      track: 'a1',
      blob: `${'0'.repeat(64)}.wav`,
      in: 0,
      len: 10,
      tick: 0,
      gain: 0,
      mute: false,
    },
  ],
};
const keys = (of: typeof song, instrument: string) =>
  of.parts
    .filter((p) => p.instrument === instrument)
    .flatMap((p) => p.notes.map((n) => n[2]));

describe('playAs (D8-5)', () => {
  it('leaves a song as it is without another key or tempo', () => {
    expect(playAs(song, null)).toBe(song);
    expect(playAs(song, { transpose: 0, tempo: 100 })).toBe(song);
    expect(playsAltered(100, { tempo: 100 })).toBe(false);
  });

  it('moves the notes but not the drums, and silences the clips', () => {
    const down = playAs(song, { transpose: -2 }) as typeof song;
    expect(keys(song, 'drums').length).toBeGreaterThan(0);
    expect(keys(down, 'drums')).toEqual(keys(song, 'drums'));
    expect(keys(down, 'lead')).toEqual(keys(song, 'lead').map((k) => k - 2));
    expect(down.tempo).toBe(100);
    expect(down.clips[0].mute).toBe(true);
    expect(song.clips[0].mute).toBe(false);
  });

  it('plays at the setlist tempo', () => {
    const fast = playAs(song, { tempo: 120 }) as typeof song;
    expect(fast.tempo).toBe(120);
    expect(fast.parts).toBe(song.parts);
    expect(fast.clips[0].mute).toBe(true);
  });
});
