import { describe, expect, it } from 'vitest';
import { parseSong } from './parseSong';
import { serializeSong } from './serializeSong';
import {
  MIDI_NAME,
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
  setTrackRoleLine,
  setTrackSoundLine,
  removeLine,
  replaceLines,
  setClipField,
  setClipFields,
  timelineLine,
  trackLine,
  channelTarget,
  formatDb,
  formatPan,
  formatSends,
  isMixChannel,
  mixLine,
  parsePan,
  parseSends,
  partChannel,
  readMix,
  setMixFields,
  trackChannel,
  formatPluginRef,
  parsePluginRef,
  pluginInsertLine,
  readInsert,
  setInsertFields,
  STATE_NAME,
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
    expect(blobNameOk(`${'2f'.repeat(32)}.flac`)).toBe(true);
    expect(blobNameOk(`${'2f'.repeat(32)}.wav.flac`)).toBe(false);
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
    expect(newTrackNumber(timeline().tracks, 'm')).toBe(1);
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

  it('reads a MIDI track’s sound and kit', () => {
    const read = (line: string) =>
      readTrack(line.slice(line.indexOf(':') + 1, -1), line)!;
    const drums = read(
      '{x_track: m1 | ドラム | MIDI | sound: Drums | kit: ad5, 49=crash2.bow, 31=-}',
    );
    expect(drums).toMatchObject({
      kind: 'midi',
      sound: 'drums',
      kit: 'ad5, 49=crash2.bow, 31=-',
    });
    expect(read('{x_track: m1 | ピアノ | midi}').sound).toBe('chords');
    expect(read('{x_track: m1 | ピアノ | midi | sound: tuba}').sound).toBe(
      'chords',
    );
    const audio = read('{x_track: a1 | 歌 | audio | sound: drums | kit: gm}');
    expect(audio.sound).toBeUndefined();
    expect(audio.kit).toBeUndefined();
    // Its other lines are edited as any track's.
    expect(setTrackRoleLine(drums, 'other')).toBe(
      '{x_track: m1 | ドラム | MIDI | sound: Drums | kit: ad5, 49=crash2.bow, 31=- | role: other}',
    );
    expect(setTrackSoundLine(drums, 'bass')).toBe(
      '{x_track: m1 | ドラム | MIDI | sound: bass | kit: ad5, 49=crash2.bow, 31=-}',
    );
    expect(
      setTrackSoundLine(read('{x_track: m1 | ピアノ | midi}'), 'lead'),
    ).toBe('{x_track: m1 | ピアノ | midi | sound: lead}');
    // An audio clip never opens a `.mid`, nor a MIDI one a recording.
    const mid = `${'0a'.repeat(32)}.mid`;
    expect(MIDI_NAME.test(mid)).toBe(true);
    expect(blobNameOk(mid)).toBe(false);
    expect(MIDI_NAME.test(`${'0a'.repeat(32)}.wav`)).toBe(false);
  });

  it('reads a track’s role and writes it, keeping its other fields', () => {
    const read = (line: string) => parseSong(`${line}\n`).timeline!.tracks[0];
    expect(read('{x_track: a1 | Gt | audio | role: Lead}').role).toBe('lead');
    expect(
      read('{x_track: a1 | Gt | audio | role: tuba}').role,
    ).toBeUndefined();
    expect(read('{x_track: a1 | Gt | audio}').role).toBeUndefined();

    const vo = timeline().tracks[0];
    expect(setTrackRoleLine(vo, 'vocal')).toBe(
      '{x_track: vo | 歌 | audio | color: red | role: vocal}',
    );
    const roled = read(
      '{x_track: a1 | Gt | audio | role: lead | x: 1 | role: bass}',
    );
    expect(setTrackRoleLine(roled, 'chords')).toBe(
      '{x_track: a1 | Gt | audio | role: chords | x: 1}',
    );
    expect(setTrackRoleLine(roled, undefined)).toBe(
      '{x_track: a1 | Gt | audio | x: 1}',
    );
    const last = read('{x_track: a1 | Gt | audio | role: lead}');
    expect(setTrackRoleLine(last, undefined)).toBe(
      '{x_track: a1 | Gt | audio}',
    );
    expect(setTrackRoleLine(read('{x_track: t9 | 新}'), undefined)).toBe(
      '{x_track: t9 | 新}',
    );
    expect(setTrackRoleLine(read('{x_track: t9 | 新}'), 'bass')).toBe(
      '{x_track: t9 | 新 | | role: bass}',
    );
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

describe('mix lines (D7-1)', () => {
  it('knows a channel: master, track:, chart:, part:', () => {
    for (const ok of ['master', 'track:a1', 'chart:chords', 'part:ドラム 2'])
      expect(isMixChannel(ok), ok).toBe(true);
    for (const bad of [
      'Master',
      'track:',
      'track:a.1',
      'chart:コード',
      'part:',
      'part: ドラム',
      'part:ドラム ',
      'a1',
      '',
    ])
      expect(isMixChannel(bad), bad).toBe(false);
    expect(timelineLine('x_mix', ' track:a1 | gain: 0')).toEqual({
      kind: 'mix',
      id: 'track:a1',
    });
    expect(timelineLine('x_mix', 'a1')).toBeUndefined();
  });

  it('names parts and tracks, and reads names back', () => {
    expect(partChannel('chart:chords')).toBe('chart:chords');
    expect(partChannel('ドラム')).toBe('part:ドラム');
    expect(partChannel('a|b{c}%')).toBe('part:a%7Cb%7Bc%7D%25');
    expect(channelTarget(partChannel('a|b{c}%'))).toEqual({
      kind: 'part',
      id: 'a|b{c}%',
    });
    expect(channelTarget('chart:bass')).toEqual({
      kind: 'part',
      id: 'chart:bass',
    });
    expect(channelTarget(trackChannel('rv'))).toEqual({
      kind: 'track',
      id: 'rv',
    });
    expect(channelTarget('master')).toEqual({ kind: 'master' });
    expect(channelTarget('nope')).toBeUndefined();
    // A line made from a part name reads as a mix line again.
    const line = mixLine({ channel: partChannel('a|b'), fields: [] });
    expect(readMix(line.slice(8, -1), line)?.channel).toBe('part:a%7Cb');
  });

  it('reads pan, dB and sends', () => {
    expect(parsePan('L20')).toBe(-0.2);
    expect(parsePan('r100')).toBe(1);
    expect(parsePan('C')).toBe(0);
    expect(parsePan('0')).toBe(0);
    expect(parsePan('L101')).toBeUndefined();
    // L1…L100 / R1…R100 only: no "L0" (−0).
    expect(parsePan('L0')).toBeUndefined();
    expect(parsePan('R7')).toBe(0.07);
    expect(parsePan('R007')).toBeUndefined();
    expect(parsePan('20')).toBeUndefined();
    expect(formatPan(-0.2)).toBe('L20');
    expect(formatPan(0.004)).toBe('C');
    expect(formatPan(2)).toBe('R100');
    expect(formatDb(-3.46)).toBe('-3.5');
    expect(formatDb(-0.01)).toBe('0');
    expect(parseSends('rv -12, dl -18')).toEqual([
      { track: 'rv', gain: -12 },
      { track: 'dl', gain: -18 },
    ]);
    expect(parseSends('rv, bad.id -3, rv -60,  x  +3 ')).toEqual([
      { track: 'rv', gain: -60 },
      { track: 'x', gain: 3 },
    ]);
    expect(formatSends([{ track: 'rv', gain: -12.04 }])).toBe('rv -12');
  });

  it('reads a mix line, keeps unknown keys, changes settings in place', () => {
    const line =
      '{x_mix: track:a1 | gain: -3.5 | color: red | pan: L20 | send: rv -12 | gain: 9}';
    const mix = readMix(line.slice(8, -1), line)!;
    expect(mix).toMatchObject({
      channel: 'track:a1',
      gain: -3.5,
      pan: -0.2,
      sends: [{ track: 'rv', gain: -12 }],
    });
    expect(setMixFields(mix, { gain: '-6', send: undefined, pan: 'C' })).toBe(
      '{x_mix: track:a1 | gain: -6 | color: red | pan: C}',
    );
    expect(setMixFields(mix, { send: 'rv -6, dl -3' })).toBe(
      // A key not changed keeps its repeats as written.
      '{x_mix: track:a1 | gain: -3.5 | color: red | pan: L20 | send: rv -6, dl -3 | gain: 9}',
    );
    const bad = readMix('master | gain: x | pan: up', '');
    expect(bad).toMatchObject({ channel: 'master', sends: [] });
    expect(bad?.gain).toBeUndefined();
    expect(bad && 'pan' in bad).toBe(false);
  });

  it('reads and writes mix lines in the song, after the clips', () => {
    const text = [
      '{title: S}',
      '{x_mix: master | gain: -1}',
      '{x_track: rv | リバーブ | return}',
      '{x_mix: master | gain: -9}',
      '{x_clip: c1 | t1 | a.wav}',
    ].join('\n');
    const song = parseSong(text);
    expect(song.timeline!.mixes.map((m) => [m.gain, m.duplicate])).toEqual([
      [-1, undefined],
      [-9, true],
    ]);
    const out = serializeSong(song);
    expect(
      out.endsWith(
        '{x_track: rv | リバーブ | return}\n{x_clip: c1 | t1 | a.wav}\n{x_mix: master | gain: -1}\n{x_mix: master | gain: -9}\n',
      ),
    ).toBe(true);
    expect(parseSong('{x_mix: master}\n').timeline?.mixes).toHaveLength(1);
  });
});

describe('insert lines (D7-3)', () => {
  const CID = '0123456789ABCDEF0123456789ABCDEF';
  const STATE = `${'3f'.repeat(32)}.state`;

  it('reads its id, channel, plugin, name, state and bypass', () => {
    const line = `{x_insert: i1 | track:a1 | vst3:${CID} | Pro-Q 3 | state: ${STATE} | bypass: 1 | color: blue}`;
    expect(timelineLine('x_insert', line.slice(11, -1))).toEqual({
      kind: 'insert',
      id: 'i1',
    });
    expect(readInsert(line.slice(11, -1), line)).toEqual({
      id: 'i1',
      channel: 'track:a1',
      plugin: `vst3:${CID}`,
      name: 'Pro-Q 3',
      state: STATE,
      bypass: true,
      fields: [
        ['state', STATE],
        ['bypass', '1'],
        ['color', 'blue'],
      ],
      line,
    });
    const bare = readInsert(' i2 ', '{x_insert: i2 }')!;
    expect(bare).toMatchObject({ channel: '', plugin: '', name: '' });
    expect(bare.bypass).toBe(false);
    expect(bare.state).toBeUndefined();
    expect(
      readInsert('i3 | master | clap:a | A | state: ../x.state', '')!.state,
    ).toBeUndefined();
    expect(readInsert('i.1 | master', '')).toBeUndefined();
    expect(timelineLine('x_insert', 'i.1 | master')).toBeUndefined();
    expect(STATE_NAME.test(STATE)).toBe(true);
    expect(STATE_NAME.test(`${'3f'.repeat(32)}.wav`)).toBe(false);
  });

  it('reads a VST3 class id (32 hex digits) or a CLAP id', () => {
    expect(parsePluginRef(`vst3:${CID.toLowerCase()}`)).toEqual({
      format: 'vst3',
      id: CID,
    });
    expect(parsePluginRef('CLAP:com.u-he.satin')).toEqual({
      format: 'clap',
      id: 'com.u-he.satin',
    });
    for (const no of ['vst3:0123', 'vst2:abc', 'clap:', 'clap:a b', ''])
      expect(parsePluginRef(no)).toBeUndefined();
    expect(formatPluginRef({ format: 'clap', id: 'a.b' })).toBe('clap:a.b');
  });

  it('writes a line and changes settings in place', () => {
    const line = pluginInsertLine({
      id: 'i3',
      channel: 'master',
      plugin: 'clap:a.b',
      name: 'Lim|it{er}',
      fields: [['bypass', '1']],
    });
    expect(line).toBe(
      '{x_insert: i3 | master | clap:a.b | Limiter | bypass: 1}',
    );
    const insert = readInsert(line.slice(11, -1), line)!;
    expect(setInsertFields(insert, { bypass: undefined, state: STATE })).toBe(
      `{x_insert: i3 | master | clap:a.b | Limiter | state: ${STATE}}`,
    );
    expect(setInsertFields(insert, {}, 'track:rv')).toBe(
      '{x_insert: i3 | track:rv | clap:a.b | Limiter | bypass: 1}',
    );
  });

  it('keeps them in the song, after the mixes, in their order, marking repeats', () => {
    const text = [
      '{title: x}',
      '',
      `{x_insert: i2 | track:a1 | vst3:${CID} | B}`,
      '{x_track: a1 | 歌 | audio}',
      `{x_insert: i1 | track:a1 | vst3:${CID} | A}`,
      '{x_mix: track:a1 | gain: -3}',
      `{x_insert: i2 | master | vst3:${CID} | again}`,
      '',
    ].join('\n');
    const song = parseSong(text);
    expect(song.timeline!.inserts.map((i) => [i.id, i.duplicate])).toEqual([
      ['i2', undefined],
      ['i1', undefined],
      ['i2', true],
    ]);
    expect(song.chart).toEqual([]);
    expect(serializeSong(song)).toBe(
      [
        '{title: x}',
        '',
        '{x_track: a1 | 歌 | audio}',
        '{x_mix: track:a1 | gain: -3}',
        `{x_insert: i2 | track:a1 | vst3:${CID} | B}`,
        `{x_insert: i1 | track:a1 | vst3:${CID} | A}`,
        `{x_insert: i2 | master | vst3:${CID} | again}`,
        '',
      ].join('\n'),
    );
  });
});
