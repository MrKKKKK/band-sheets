import { describe, expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import { BLOB, EXPORT_SONG } from './exportFixture';
import {
  exportLength,
  exportRequest,
  findInsert,
  namedClips,
  readExportSong,
  silentStrips,
  stemRows,
  troubledInserts,
  type ExportMix,
} from './exportSong';
import {
  alignedLine,
  clippedLines,
  contentLine,
  failureLines,
  passedBy,
  riskyLines,
  shortLines,
  signedDb,
  silentLine,
} from './exportWords';
import { FAKE_RESULT } from './fakeExports';
import {
  levelOf,
  lowerBy,
  shortBy,
  wholePercent,
  withFormat,
  type ExportView,
} from './songExport';

const t = createTranslate('ja');
const PLAIN: ExportMix = {
  mutes: {},
  trackMutes: {},
  solo: [],
  returnMutes: {},
  masterMute: false,
};
const from = readExportSong(EXPORT_SONG)!;
const drums = from.engine.parts.find((p) => p.instrument === 'drums')!;
const to = {
  song: 's1',
  project: 'song',
  choice: {
    format: 'wav' as const,
    bits: 24 as const,
    kbps: 320 as const,
    rate: 48000 as const,
    align: false,
    lufs: -14,
  },
};

describe('exportRequest', () => {
  it('makes the calls the playing engine gets', async () => {
    const r = await exportRequest(from, PLAIN, to);
    const of = (m: string) => r.calls.filter((c) => c.method === m);
    expect(r.calls[0].method).toBe('project.set');
    expect(r.calls[0].params).toMatchObject({ id: 'song', mute: false });
    expect(r.calls[0].params.gain).toBeCloseTo(10 ** (-2 / 20), 4);
    expect(of('transport.tempo').at(-1)?.params).toMatchObject({ bpm: 120 });
    expect(of('part.set')).toHaveLength(from.engine.parts.length);
    expect(of('clip.set').map((c) => c.params.id)).toEqual([
      'take-1',
      'take-2',
      'take-3',
    ]);
    expect(of('clip.set')[0].params.blob).toBe(BLOB);
    expect(of('insert.set')).toHaveLength(2);
    expect(r).toMatchObject({ endTick: from.engine.endTick, seconds: 9 });
  });

  it('has the MIDI tracks as tracks', async () => {
    const mid = `${'5'.repeat(64)}.mid`;
    const song = readExportSong(
      `${EXPORT_SONG}
{x_track: m1 | ピアノ | midi | sound: lead}
{x_track: m2 | 空 | midi}
{x_clip: k1 | m1 | ${mid} | bar: 4.1 | in: 0 | len: 38400}
{x_clip: k2 | m1 | ${mid} | bar: 1.1 | in: 0 | len: 960 | mute: 1}
`,
    )!;
    const sent = async (mix: ExportMix) =>
      (await exportRequest(song, mix, to)).calls
        .filter((c) => c.method === 'midi.set')
        .map((c) => c.params);
    const [m1, ...more] = await sent(PLAIN);
    expect(more).toEqual([]);
    expect(m1).toMatchObject({ track: 'm1', sound: 'lead', mute: false });
    expect(m1.clips).toEqual([
      { id: 'k1', blob: mid, tick: 3 * 3840, in: 0, len: 38400 },
    ]);
    // Bar 4 and ten bars more, at 120.
    expect(exportLength(song, PLAIN)).toEqual({ seconds: 26, until: 'clip' });
    expect(namedClips(song, PLAIN, ['k1'])).toEqual([
      { id: 'k1', track: 'ピアノ', first: 4, last: 13 },
    ]);
    const muted = { ...PLAIN, trackMutes: { m1: true } };
    expect(await sent(muted)).toEqual([]);
    expect(silentStrips(song, muted).strips.map((s) => s.strip.id)).toEqual([
      'm1',
    ]);
    const why = stemRows(song, PLAIN).map((r) => [r.strip.id, r.silent]);
    expect(Object.fromEntries(why)).toMatchObject({ m1: null, m2: 'empty' });
  });

  it('leaves out what M / S silence', async () => {
    const r = await exportRequest(
      from,
      {
        ...PLAIN,
        solo: ['track:vo'],
        returnMutes: { rv: true },
        masterMute: true,
      },
      to,
    );
    expect(r.calls[0].params.mute).toBe(true);
    const clips = r.calls.filter((c) => c.method === 'clip.set');
    expect(clips.map((c) => c.params.id)).toEqual(['take-1', 'take-2']);
    const mix = r.calls.find((c) => c.method === 'part.mix')!.params
      .parts as Record<string, { mute: boolean }>;
    expect(mix[drums.id].mute).toBe(true);
    const rv = r.calls.find(
      (c) => c.method === 'channel.set' && c.params.id === 'rv',
    );
    expect(rv?.params.mute).toBe(true);
  });
});

describe('stems', () => {
  const why = (mix: ExportMix, text = EXPORT_SONG) =>
    Object.fromEntries(
      stemRows(readExportSong(text)!, mix).map((r) => [r.strip.key, r.silent]),
    );

  it('numbers every channel as the MIX view has them, and says why not', () => {
    const rows = stemRows(from, PLAIN);
    expect(rows.map((r) => r.number)).toEqual(rows.map((_, i) => i + 1));
    expect(rows[0].strip.key).toBe('track:vo');
    expect(rows.at(-1)!.strip.key).toBe('return:rv');
    expect(rows.every((r) => r.silent === null)).toBe(true);
    expect(
      why({ ...PLAIN, trackMutes: { gt: true }, solo: ['track:vo'] }),
    ).toMatchObject({
      'track:vo': null,
      'track:gt': 'mute',
      [`part:${drums.id}`]: 'solo',
      'return:rv': null,
    });
    // Only the vocal sends to it.
    expect(why({ ...PLAIN, trackMutes: { vo: true } })['return:rv']).toBe(
      'empty',
    );
    const off = EXPORT_SONG.replace('send: rv -12', 'send: rv -60');
    expect(why(PLAIN, off)['return:rv']).toBe('empty');
    const more = `${EXPORT_SONG}{x_track: no | 空 | audio}\n`;
    expect(why(PLAIN, more)['track:no']).toBe('empty');
  });

  it('asks for the channels, without the master', async () => {
    const rows = stemRows(from, PLAIN).filter((r) =>
      ['track:gt', 'return:rv'].includes(r.strip.key),
    );
    const channels = rows.map(({ strip }) => ({ strip, name: strip.name }));
    const stems = { folder: '夜の坂道 ステム', overwrite: null, channels };
    const r = await exportRequest(from, PLAIN, { ...to, stems });
    expect(r.stems).toEqual({
      folder: '夜の坂道 ステム',
      overwrite: null,
      project: 'song',
      channels: [
        { kind: 'track', id: 'gt', name: 'ギター' },
        { kind: 'return', id: 'rv', name: 'リバーブ' },
      ],
    });
    // What is not written still sends to the return.
    expect(r.calls.filter((c) => c.method === 'clip.set')).toHaveLength(3);
    const chains = r.calls.filter((c) => c.method === 'insert.set');
    expect(chains.map((c) => c.params.kind)).toEqual(['track']);
    // It has no mix line, and its clips may not have come.
    const set = r.calls.filter((c) => c.method === 'channel.set');
    expect(set.filter((c) => c.params.id === 'gt')).toHaveLength(1);
    expect(set.filter((c) => c.params.id === 'rv')).toHaveLength(1);
  });
});

describe('what to know before', () => {
  it('lasts until the later of the chart and the heard clips', () => {
    expect(exportLength(from, PLAIN)).toEqual({ seconds: 9, until: 'clip' });
    expect(exportLength(from, { ...PLAIN, trackMutes: { vo: true } })).toEqual({
      seconds: 8,
      until: 'chart',
    });
  });

  it('names the silent channels with why', () => {
    const silent = silentStrips(from, {
      ...PLAIN,
      trackMutes: { gt: true },
      solo: ['track:vo'],
    });
    const line = silentLine(silent, from, t);
    expect(line).toContain('ギター（ミュート）');
    expect(line).toContain('ドラム（ほかのソロ）');
    expect(line).not.toContain('ボーカル');
    expect(silentStrips(from, PLAIN)).toEqual({ strips: [], master: false });
  });

  it('takes the meters over the last answer, and finds the plugin', () => {
    const states = {
      'track:vo': [{ id: 'fx1', state: 'missing' as const }],
      master: [{ id: 'fx2', state: 'running' as const }],
    };
    const found = troubledInserts(from, 'song', states, {
      master: { fx2: 'stopped' },
    });
    expect(found.map((i) => [i.insert, i.state])).toEqual([
      ['fx1', 'missing'],
      ['fx2', 'stopped'],
    ]);
    expect(findInsert(from, found[0])?.plugin).toBe('OldComp');
    expect(findInsert(from, found[1])?.strip.kind).toBe('master');
  });

  it('says where the clips are', () => {
    expect(namedClips(from, PLAIN, ['take-1', 'take-2'])).toEqual([
      { id: 'take-1', track: 'ボーカル', first: 1, last: 1 },
      { id: 'take-2', track: 'ボーカル', first: 4, last: 5 },
    ]);
    expect(
      namedClips(from, { ...PLAIN, trackMutes: { vo: true } }, ['take-1']),
    ).toEqual([]);
  });
});

describe('the result', () => {
  const over = {
    ...FAKE_RESULT,
    samplePeak: 2.38,
    truePeak: 2.61,
    overs: 14,
    firstOver: 0,
  };
  it('tells a cut file from a risky one', () => {
    expect(levelOf(FAKE_RESULT)).toBe('ok');
    expect(levelOf(over)).toBe('clipped');
    expect(levelOf({ ...over, bits: 32 })).toBe('risky');
    expect(levelOf({ ...FAKE_RESULT, truePeak: 0.4 })).toBe('risky');
    expect(lowerBy(over)).toBe(2.4);
    expect(lowerBy({ ...FAKE_RESULT, truePeak: 0.4 })).toBe(1.4);
    expect(clippedLines(over, t).what).toContain('14 か所（最初は 0:00');
    expect(clippedLines(over, t).what).toContain('+2.4 dB');
    expect(riskyLines({ ...over, bits: 32 }, t).what).toContain('float');
  });

  it('says what kind of file it is', () => {
    const mp3 = {
      ...over,
      format: 'mp3' as const,
      bits: null,
      kbps: 192,
      size: 6_000_000,
    };
    expect(contentLine(mp3, t)).toContain('MP3 · 192 kbps · 48 kHz');
    expect(contentLine(FAKE_RESULT, t)).toContain('WAV · 24 bit · 48 kHz');
    expect(levelOf(mp3)).toBe('clipped');
    expect(clippedLines(mp3, t).what).toContain('MP3 のファイル');
    expect(riskyLines({ ...mp3, overs: 0 }, t).what).toContain('MP3 は再生');
  });

  it('says what a target loudness did', async () => {
    const met = { ...FAKE_RESULT, lufs: -14, gain: 3.24, loudness: -14 };
    expect(shortBy(met)).toBe(0);
    expect(alignedLine(met, t)).toBe(
      '目標の −14 LUFS にそろえました（+3.2 dB）',
    );
    const short = { ...met, loudness: -16.3, capped: true };
    expect(shortBy(short)).toBe(2.3);
    expect(alignedLine(short, t)).toContain('+3.2 dB');
    expect(shortLines(short, t).what).toContain('−14 LUFS より 2.3 LU');
    // By less than is shown.
    expect(shortBy({ ...met, capped: true })).toBe(0);
    expect(alignedLine({ ...met, gain: null, loudness: null }, t)).toContain(
      '音がない',
    );
    expect(alignedLine(FAKE_RESULT, t)).toBeNull();
    // Half typed.
    const choice = { ...to.choice, lufs: NaN };
    const request = await exportRequest(from, PLAIN, { ...to, choice });
    expect(request.lufs).toBe(-14);
  });

  it('changes the format with what goes with it', () => {
    const wav = {
      format: 'wav' as const,
      bits: 32 as const,
      kbps: 192 as const,
      rate: 96000 as const,
      align: true,
      lufs: -9,
      path: 'C:\\a.b\\v1.2 夏.wav',
    };
    expect(withFormat(wav, 'flac')).toEqual({
      ...wav,
      format: 'flac',
      bits: 24,
      path: 'C:\\a.b\\v1.2 夏.flac',
    });
    expect(withFormat(wav, 'aac')).toEqual({
      ...wav,
      format: 'aac',
      rate: 48000,
      path: 'C:\\a.b\\v1.2 夏.m4a',
    });
  });

  it('writes levels with a sign', () => {
    expect([-1.21, 0.4, -0.04, null].map(signedDb)).toEqual([
      '−1.2',
      '+0.4',
      '0.0',
      '—',
    ]);
  });

  it('adds the plugins that stopped meanwhile once', () => {
    const noted = [
      {
        project: 'song',
        kind: 'master' as const,
        insert: 'fx2',
        state: 'missing' as const,
      },
    ];
    const all = passedBy(noted, {
      ...FAKE_RESULT,
      inserts: {
        song: { master: { fx2: 'failed' }, 'track:vo': { fx1: 'stopped' } },
      },
    });
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ kind: 'track', id: 'vo', state: 'stopped' });
  });

  it('names the plugin a run stopped in', () => {
    const lines = failureLines(
      {
        reason: 'plugin',
        message: '',
        insert: { project: 'song', kind: 'track', id: 'vo', insert: 'fx1' },
        short: null,
      },
      125,
      from,
      t,
    );
    expect(lines.what).toContain('プラグイン「OldComp」（ボーカル）');
    expect(lines.what).toContain('（2:05）');
  });
});

it('counts the writing as nine tenths', () => {
  const view = (phase: ExportView['phase'], progress: number) =>
    wholePercent({
      phase,
      progress,
      songs: [] as ExportView['songs'],
    } as unknown as ExportView);
  expect(view('preparing', 0.5)).toBeNull();
  expect(view('writing', 0.5)).toBe(45);
  expect(view('finishing', 0.5)).toBe(95);
});
