import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from '../engine/songParts';
import { FAKE_INFO, FAKE_MIDI } from './fakeImports';
import {
  addImports,
  importLimit,
  MAX_AUDIO_TRACKS,
  newTrackNames,
  placeImports,
  replaceMidi,
  snapBar,
  sortByName,
  soundOfTrack,
  tempoDiffers,
  type PlacedImport,
} from './place';

const BLOB = `${'ab'.repeat(32)}.wav`;
const CHART = [
  '{title: テスト}',
  '{start_of_verse: A}',
  '[C]a [G]b [C]c [G]d',
  '{end_of_verse}',
];
const text = (...more: string[]) => [...CHART, ...more, ''].join('\n');
const file = (
  name: string,
  over: Partial<PlacedImport> = {},
): PlacedImport => ({
  name,
  info: FAKE_INFO,
  blob: BLOB,
  track: null,
  ...over,
});

describe('names', () => {
  it('sorts by name with numbers as numbers', () => {
    const names = ['10 bass.wav', '2 gt.wav', '1 vo.wav'];
    expect(
      sortByName(names.map((name) => ({ name }))).map((f) => f.name),
    ).toEqual(['1 vo.wav', '2 gt.wav', '10 bass.wav']);
  });

  it('numbers a name that is taken, and names a file without one', () => {
    expect(
      newTrackNames(['ギター.wav', 'ギター.mp3', '.wav'], ['ギター'], '音声'),
    ).toEqual(['ギター (2)', 'ギター (3)', '音声']);
  });
});

describe('snapBar', () => {
  it('goes to the nearest bar, never before the song', () => {
    const song = songToEngine(parseSong(text()));
    const bar = 4 * 960;
    expect(snapBar(song, bar * 1.4)).toBe(bar);
    expect(snapBar(song, bar * 1.6)).toBe(bar * 2);
    expect(snapBar(song, -500)).toBe(0);
  });
});

describe('addImports', () => {
  const at = { bar: 2, beat: 1 };

  it('puts a file onto an audio track, with its gain', () => {
    const before = text('{x_track: a1 | 歌 | audio}');
    const after = addImports(
      before,
      [file('v.wav', { track: 'a1', info: { ...FAKE_INFO, gain: 2.3 } })],
      at,
      '音声',
    );
    const { timeline } = parseSong(after as string);
    expect(timeline?.tracks).toHaveLength(1);
    expect(timeline?.clips[0]).toMatchObject({
      track: 'a1',
      blob: BLOB,
      at: { label: 'A', n: 1, bar: 2, beat: 1 },
      bar: at,
      in: 0,
      len: FAKE_INFO.frames,
      rate: 48000,
      gain: 2.3,
    });
  });

  it('makes a track per file, also for a track that is gone', () => {
    const after = addImports(
      text('{x_track: a1 | 歌 | audio}', `{x_clip: clip-1 | a1 | ${BLOB}}`),
      [file('歌.wav'), file('b.wav', { track: 'gone' })],
      at,
      '音声',
    ) as string;
    const { timeline } = parseSong(after);
    expect(timeline?.tracks.map((t) => t.name)).toEqual(['歌', '歌 (2)', 'b']);
    expect(timeline?.clips.map((c) => c.id)).toEqual([
      'clip-1',
      'clip-2',
      'clip-3',
    ]);
    expect(timeline?.clips.slice(1).map((c) => c.track)).toEqual(
      timeline?.tracks.slice(1).map((t) => t.id),
    );
  });

  it('keeps the line ends of a CRLF song', () => {
    const after = addImports(
      text().replaceAll('\n', '\r\n'),
      [file('b.wav')],
      at,
      '音声',
    ) as string;
    expect(after.replaceAll('\r\n', '')).not.toContain('\n');
  });

  it('adds nothing when the tracks do not fit', () => {
    const tracks = Array.from(
      { length: MAX_AUDIO_TRACKS - 1 },
      (_, i) => `{x_track: a${i} | t${i} | audio}`,
    );
    const limit = { kind: 'tracks', left: 1, wanted: 2 };
    expect(importLimit(parseSong(text(...tracks)), 2, 2)).toEqual(limit);
    // A MIDI track takes one of the same channels (D11).
    tracks.push('{x_track: m1 | ピアノ | midi}');
    expect(importLimit(parseSong(text(...tracks)), 1, 1)).toEqual({
      ...limit,
      left: 0,
      wanted: 1,
    });
    tracks.pop();
    expect(
      addImports(text(...tracks), [file('a.wav'), file('b.wav')], at, '音声'),
    ).toEqual(limit);
  });
});

describe('MIDI files', () => {
  const at = { bar: 2, beat: 1 };
  const blobs = ['c1', 'c2', 'c3'].map((b) => `${b.repeat(32)}.mid`);
  const midi = {
    ...FAKE_MIDI,
    tracks: FAKE_MIDI.tracks.map((t, i) => ({ ...t, blob: blobs[i] })),
  };
  const song = file('groove.mid', {
    // A MIDI file never goes onto the audio track it was dropped on.
    track: 'a1',
    blob: '',
    info: { ...FAKE_INFO, midi },
  });
  const before = text('{x_track: a1 | Bass | audio}');
  const placed = () => {
    const out = placeImports(before, [song], at, '音声');
    if (!out || !('text' in out)) throw new Error('not placed');
    return out;
  };

  it('makes a MIDI track per track in it, all as long, in whole bars', () => {
    const { timeline } = parseSong(placed().text);
    expect(
      timeline?.tracks.slice(1).map((t) => [t.id, t.name, t.sound, t.kit]),
    ).toEqual([
      ['m1', 'Drums', 'drums', 'gm'],
      ['m2', 'Bass (2)', 'bass', undefined],
      ['m3', 'groove 3', 'chords', undefined],
    ]);
    expect(
      timeline?.clips.map((c) => [c.id, c.track, c.blob, c.in, c.len, c.bar]),
    ).toEqual(
      blobs.map((b, i) => [`midi-${i + 1}`, `m${i + 1}`, b, 0, 5 * 3840, at]),
    );
  });

  it('tells a sound by the name before the instrument', () => {
    const of = (name: string, program: number | null) =>
      soundOfTrack({ name, program, drums: false });
    expect(of('Drum Kit', 0)).toBe('drums');
    expect(of('Vocal', 0)).toBe('lead');
    expect([of('x', 0), of('x', 38), of('x', 73), of('x', 90)]).toEqual([
      'chords',
      'bass',
      'lead',
      'chords',
    ]);
    expect(of('', null)).toBe('chords');
  });

  it('counts the tracks in it for the limit, its clips for none', () => {
    const tracks = Array.from(
      { length: MAX_AUDIO_TRACKS - 2 },
      (_, i) => `{x_track: a${i} | t${i} | audio}`,
    );
    expect(addImports(text(...tracks), [song], at, '音声')).toEqual({
      kind: 'tracks',
      left: 2,
      wanted: 3,
    });
  });

  it('puts other files in its clips while they are as written', () => {
    const { text: now, midi: clips } = placed();
    const files = blobs.map((b) => ({ blob: b.replace(/^c/, 'd'), end: 100 }));
    const next = replaceMidi(now, clips[0], files, at)!;
    expect(
      parseSong(next.text).timeline?.clips.map((c) => [c.blob, c.len]),
    ).toEqual(files.map((f) => [f.blob, 3840]));
    // And back again.
    const back = blobs.map((blob) => ({ blob, end: midi.end }));
    expect(replaceMidi(next.text, next.clips, back, at)?.text).toBe(now);
    const cut = now.replace('len: 19200', 'len: 960');
    expect(replaceMidi(cut, clips[0], files, at)).toBeNull();
  });

  it('compares the tempo but for the rounding', () => {
    const of = (...us: number[]) => ({
      ...FAKE_MIDI,
      tempos: us.map((u, i): [number, number] => [i * 960, u]),
    });
    expect(tempoDiffers(of(428_571), 140)).toBe(false);
    expect(tempoDiffers(of(), 140)).toBe(false);
    expect(tempoDiffers(of(500_000, 400_000), 120)).toBe(true);
  });
});
