import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from '../engine/songParts';
import { FAKE_INFO } from './fakeImports';
import {
  addImports,
  importLimit,
  MAX_AUDIO_TRACKS,
  newTrackNames,
  snapBar,
  sortByName,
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
