import { describe, expect, it } from 'vitest';
import { parseSong } from './parseSong';
import { serializeSong } from './serializeSong';
import {
  blobNameOk,
  clipLine,
  formatAt,
  parseAt,
  parseBarBeat,
  readClip,
  readTrack,
  addTrackLine,
  insertLine,
  moveTrackLine,
  newTrackNumber,
  removeTrackLines,
  renameTrackLine,
  removeLine,
  replaceLines,
  setClipField,
  setClipFields,
  timelineLine,
  trackLine,
} from './timeline';

const BLOB = `${'2f'.repeat(32)}.wav`;

describe('timelineLine', () => {
  it('takes a valid id from the first field', () => {
    expect(timelineLine('x_track', 't1 | 歌 | audio')).toEqual({
      kind: 'track',
      id: 't1',
    });
    expect(timelineLine('x_clip', ' c-1_A |t1')).toEqual({
      kind: 'clip',
      id: 'c-1_A',
    });
  });

  it('refuses other names, empty and invalid ids', () => {
    expect(timelineLine('x_tracks', 't1')).toBeUndefined();
    expect(timelineLine('x_clip', undefined)).toBeUndefined();
    expect(timelineLine('x_clip', '')).toBeUndefined();
    expect(timelineLine('x_clip', ' | t1')).toBeUndefined();
    expect(timelineLine('x_clip', 'c.1')).toBeUndefined();
    expect(timelineLine('x_clip', 'く')).toBeUndefined();
    expect(timelineLine('x_clip', 'a'.repeat(32))).toBeDefined();
    expect(timelineLine('x_clip', 'a'.repeat(33))).toBeUndefined();
  });
});

describe('places', () => {
  it('reads bar.beat', () => {
    expect(parseBarBeat('33.1')).toEqual({ bar: 33, beat: 1 });
    expect(parseBarBeat('0.1')).toBeUndefined();
    expect(parseBarBeat('3.0')).toBeUndefined();
    expect(parseBarBeat('3')).toBeUndefined();
    expect(parseBarBeat('1.2.480')).toBeUndefined();
  });

  it('reads at with spaces and # in the label', () => {
    expect(parseAt('サビ#1 1.1')).toEqual({
      label: 'サビ',
      n: 1,
      bar: 1,
      beat: 1,
    });
    expect(parseAt('Big #2 chorus#3 4.2')).toEqual({
      label: 'Big #2 chorus',
      n: 3,
      bar: 4,
      beat: 2,
    });
    expect(parseAt('#3 2.1')).toEqual({ label: '', n: 3, bar: 2, beat: 1 });
    expect(parseAt('サビ 1.1')).toBeUndefined();
    expect(parseAt('サビ#0 1.1')).toBeUndefined();
    expect(parseAt('サビ#1')).toBeUndefined();
    const at = { label: 'A B', n: 2, bar: 3, beat: 4 };
    expect(parseAt(formatAt(at))).toEqual(at);
  });
});

describe('readClip / readTrack', () => {
  it('reads every setting and keeps unknown ones', () => {
    const value = `c1 | t1 | ${BLOB} | at: サビ#1 1.1 | bar: 33.1 | in: 0 | len: 384000 | rate: 48000 | gain: -3 | mute: 1 | color: red`;
    const clip = readClip(value, `{x_clip: ${value}}`)!;
    expect(clip).toMatchObject({
      id: 'c1',
      track: 't1',
      blob: BLOB,
      at: { label: 'サビ', n: 1, bar: 1, beat: 1 },
      bar: { bar: 33, beat: 1 },
      in: 0,
      len: 384000,
      rate: 48000,
      gain: -3,
      mute: true,
    });
    expect(clip.fields.at(-1)).toEqual(['color', 'red']);
  });

  it('leaves out values that do not read; the first of a key wins', () => {
    const clip = readClip(
      'c1 | t1 | x | bar: soon | len: -1 | gain: loud | rate: 0 | in: 5 | in: 9 | mute: yes',
      '',
    )!;
    expect(clip.bar).toBeUndefined();
    expect(clip.len).toBeUndefined();
    expect(clip.gain).toBeUndefined();
    expect(clip.rate).toBeUndefined();
    expect(clip.in).toBe(5);
    expect(clip.mute).toBe(false);
    expect(clip.blob).toBe('x');
  });

  it('reads a clip with only an id', () => {
    expect(readClip('c1', '{x_clip: c1}')).toMatchObject({
      id: 'c1',
      track: '',
      blob: '',
      fields: [],
    });
  });

  it('reads a track', () => {
    expect(readTrack('t1 | 歌（録音） | Audio', 'L')).toEqual({
      id: 't1',
      name: '歌（録音）',
      kind: 'audio',
      line: 'L',
    });
  });

  it('checks blob names strictly', () => {
    expect(blobNameOk(BLOB)).toBe(true);
    expect(blobNameOk(BLOB.toUpperCase())).toBe(false);
    expect(blobNameOk(`../${BLOB}`)).toBe(false);
    expect(blobNameOk(`${'2f'.repeat(31)}.wav`)).toBe(false);
  });
});

describe('writing lines', () => {
  it('writes lines that read back', () => {
    const line = clipLine({
      id: 'c1',
      track: 't|1',
      blob: BLOB,
      fields: [
        ['at', 'サビ#1 1.1'],
        ['bar', '33.1'],
        ['gain', ''],
        ['x:y', '{z}'],
      ],
    });
    expect(line).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | at: サビ#1 1.1 | bar: 33.1 | xy: z}`,
    );
    expect(trackLine({ id: 't1', name: 'ギ{タ}ー|', kind: 'audio' })).toBe(
      '{x_track: t1 | ギター | audio}',
    );
  });

  it('changes one setting and keeps the rest', () => {
    const song = parseSong(
      `{x_clip: c1 | t1 | ${BLOB} | color: red | bar: 33.1 | bar: 2.1 | at: A#1 1.1}\n`,
    );
    const clip = song.timeline!.clips[0];
    expect(setClipField(clip, 'bar', '9.1')).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | color: red | bar: 9.1 | at: A#1 1.1}`,
    );
    expect(setClipField(clip, 'gain', '-3')).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | color: red | bar: 33.1 | bar: 2.1 | at: A#1 1.1 | gain: -3}`,
    );
    expect(setClipField(clip, 'at', undefined)).toBe(
      `{x_clip: c1 | t1 | ${BLOB} | color: red | bar: 33.1 | bar: 2.1}`,
    );
  });

  it('changes several settings and the track in one line', () => {
    const song = parseSong(
      `{x_clip: c1 | t1 | ${BLOB} | bar: 3.1 | mute: 1 | at: A#1 1.1}\n`,
    );
    const clip = song.timeline!.clips[0];
    expect(
      setClipFields(clip, { bar: '5.2', mute: undefined, gain: '-6' }, 't2'),
    ).toBe(`{x_clip: c1 | t2 | ${BLOB} | bar: 5.2 | at: A#1 1.1 | gain: -6}`);
  });
});

describe('lines of the text', () => {
  const TEXT = '{title: x}\r\nA\r\nB\r\nA\r\n';

  it('replaces lines, each once, and keeps CRLF', () => {
    expect(
      replaceLines(TEXT, [
        ['A', 'a1'],
        ['A', 'a2'],
      ]),
    ).toBe('{title: x}\r\na1\r\nB\r\na2\r\n');
    expect(replaceLines(TEXT, [['C', 'c']])).toBeNull();
  });

  it('removes a line and puts it back where it was', () => {
    const removed = removeLine('x\nB\ny\n', 'B')!;
    expect(removed).toEqual({ text: 'x\ny\n', index: 1 });
    expect(insertLine(removed.text, removed.index, 'B')).toBe('x\nB\ny\n');
    expect(insertLine('x\n', 9, 'B')).toBe('x\nB\n');
    expect(removeLine('x\n', 'B')).toBeNull();
  });
});

describe('in the song', () => {
  const TEXT = [
    '{title: S}',
    'la',
    '{x_clip: c1 | t1 | a.wav | bar: 1.1}',
    'li',
    '',
    '{x_track: t1 | 歌 | audio}',
    '{x_clip: c1 | t1 | b.wav}',
    '{x_clip: | t1}',
    '{start_of_verse: A}',
    '{x_clip: c2}',
    '{end_of_verse}',
    '{start_of_part: P}',
    '{x_clip: c3}',
    '{end_of_part}',
  ].join('\n');

  it('reads top-level lines only, marks repeated ids', () => {
    const song = parseSong(TEXT);
    expect(song.timeline!.tracks.map((t) => t.id)).toEqual(['t1']);
    expect(
      song.timeline!.clips.map((c) => [c.id, c.blob, c.duplicate]),
    ).toEqual([
      ['c1', 'a.wav', undefined],
      ['c1', 'b.wav', true],
    ]);
    // The implicit section goes on across the clip line, like a meta line.
    expect(song.chart[0].lines).toHaveLength(2);
    expect(song.chart[1].lines).toEqual([{ raw: '{x_clip: | t1}' }]);
    expect(song.chart[2].lines).toEqual([{ raw: '{x_clip: c2}' }]);
    expect(song.parts[0].body).toBe('{x_clip: c3}');
  });

  it('has no timeline without such lines', () => {
    expect(parseSong('{title: S}\n').timeline).toBeUndefined();
  });

  it('writes the lines at the end and reads them back the same', () => {
    const text = serializeSong(parseSong(TEXT));
    expect(
      text.endsWith(
        '{x_track: t1 | 歌 | audio}\n{x_clip: c1 | t1 | a.wav | bar: 1.1}\n{x_clip: c1 | t1 | b.wav}\n',
      ),
    ).toBe(true);
    expect(serializeSong(parseSong(text))).toBe(text);
    expect(parseSong(text).timeline).toEqual(parseSong(TEXT).timeline);
  });
});

describe('editing tracks (D6-3b)', () => {
  const TEXT = [
    '{title: x}',
    '{x_track: vo | 歌 | audio | color: red}',
    '{x_track: a1 | 音声 1 | audio}',
    '{x_track: gt | Gt | audio}',
    `{x_clip: c1 | vo | ${BLOB} | bar: 1.1 | in: 0 | len: 1}`,
    `{x_clip: c2 | gt | ${BLOB} | bar: 1.1 | in: 0 | len: 1}`,
    `{x_clip: c3 | vo | ${BLOB} | bar: 2.1 | in: 0 | len: 1}`,
    '',
  ].join('\n');
  const timeline = () => parseSong(TEXT).timeline!;

  it('numbers a new track by the first free a<n>', () => {
    expect(newTrackNumber(timeline().tracks)).toBe(2);
    expect(newTrackNumber([])).toBe(1);
  });

  it('adds a track line after the last track, else before the clips, else at the end', () => {
    const line = '{x_track: a2 | 音声 2 | audio}';
    expect(addTrackLine(TEXT, timeline(), line).split('\n')[4]).toBe(line);
    const noTracks = `{title: x}\n{x_clip: c1 | z | ${BLOB}}\n`;
    expect(
      addTrackLine(noTracks, parseSong(noTracks).timeline, line).split('\n')[1],
    ).toBe(line);
    expect(addTrackLine('{title: x}\n', undefined, line)).toBe(
      `{title: x}\n${line}\n`,
    );
  });

  it('renames a track, keeping its other fields', () => {
    const [vo] = timeline().tracks;
    expect(renameTrackLine(vo, 'ボーカル|2')).toBe(
      '{x_track: vo | ボーカル2 | audio | color: red}',
    );
    expect(renameTrackLine(vo, '  ')).toBeUndefined();
    const bare = parseSong('{x_track: t9}\n').timeline!.tracks[0];
    expect(renameTrackLine(bare, '新')).toBe('{x_track: t9 | 新}');
  });

  it('removes a track with its clips in one edit', () => {
    const tl = timeline();
    const out = removeTrackLines(TEXT, tl, tl.tracks[0])!;
    expect(out).not.toContain('vo |');
    expect(out).toContain('{x_clip: c2 ');
    expect(out.split('\n')).toHaveLength(TEXT.split('\n').length - 3);
  });

  it('keeps the clips when another track keeps the id', () => {
    const text = `{x_track: vo | 歌 | audio}\n{x_track: vo | 二つ目 | audio}\n{x_clip: c1 | vo | ${BLOB}}\n`;
    const tl = parseSong(text).timeline!;
    expect(removeTrackLines(text, tl, tl.tracks[1])).toBe(
      `{x_track: vo | 歌 | audio}\n{x_clip: c1 | vo | ${BLOB}}\n`,
    );
  });

  it('reorders the track lines in their places', () => {
    const tl = timeline();
    const [vo, a1, gt] = tl.tracks;
    const lines = (text: string | null) => text!.split('\n').slice(1, 4);
    expect(lines(moveTrackLine(TEXT, tl.tracks, gt, vo))).toEqual([
      gt.line,
      vo.line,
      a1.line,
    ]);
    expect(lines(moveTrackLine(TEXT, tl.tracks, vo, null))).toEqual([
      a1.line,
      gt.line,
      vo.line,
    ]);
    expect(moveTrackLine('{title: x}\n', tl.tracks, vo, null)).toBeNull();
    // Among some tracks only: the others stay; one not among them is refused.
    expect(lines(moveTrackLine(TEXT, [vo, gt], gt, vo))).toEqual([
      gt.line,
      a1.line,
      vo.line,
    ]);
    expect(moveTrackLine(TEXT, [vo, gt], a1, null)).toBeNull();
  });
});
