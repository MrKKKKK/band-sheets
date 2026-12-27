import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { createMemoryStorage } from '../storage';
import {
  BALANCE_ANCHOR_LUFS,
  BALANCE_TEMPLATES_KEY,
  BAND_STANDARD,
  applyBalance,
  balanceChannels,
  balanceGains,
  currentOffsets,
  loadChoice,
  loadTemplates,
  saveChoice,
  saveTemplate,
  type LoudnessMeasured,
} from './balance';
import { mixModel } from './mixView';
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
  '{x_track: a1 | Vo | audio}',
  '{x_track: k | Kick | audio}',
  '{x_track: oh | OH | audio}',
  '{x_track: g | ギター | audio | role: lead}',
  '{x_track: rv | リバーブ | return}',
  '{x_mix: track:a1 | gain: -3 | pan: L20 | x: y}',
  '{x_mix: track:rv | gain: -6}',
  '',
].join('\n');

const setup = (measured: Partial<LoudnessMeasured>, text = SONG) => {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const model = mixModel(song, engine);
  const channels = balanceChannels(model.strips, song, engine, {
    parts: {},
    tracks: {},
    errors: [],
    ...measured,
  });
  return { song, model, channels };
};

describe('balanceChannels', () => {
  it('gives each measured track and part its role; silence and returns are left out', () => {
    const { channels } = setup({
      tracks: { a1: -18, k: -15, oh: null, g: -22, rv: -30 },
      parts: { Bass: -25, 'chart:chords': -30 },
    });
    expect(channels.map((c) => [c.strip.key, c.role, c.lufs])).toEqual([
      ['track:a1', 'vocal', -18],
      ['track:k', 'drums', -15],
      // Its line's role over its name's.
      ['track:g', 'lead', -22],
      ['part:Bass', 'bass', -25],
      ['part:chart:chords', 'chords', -30],
    ]);
  });
});

describe('balanceGains', () => {
  it('puts each role at its offset from the anchor, sharing it among its channels', () => {
    const { channels } = setup({
      tracks: { a1: -18, k: -15, oh: -21, g: -22 },
      parts: { Bass: -25 },
    });
    const gains = balanceGains(channels, BAND_STANDARD.offsets);
    const A = BALANCE_ANCHOR_LUFS;
    expect(gains.get('track:a1')).toBe(A + 0 - -18);
    // Two drum tracks: each 3 dB under the drums' level.
    expect(gains.get('track:k')).toBe(
      Math.round((A - 1 - 3.0103 + 15) * 10) / 10,
    );
    expect(gains.get('track:oh')).toBe(
      Math.round((A - 1 - 3.0103 + 21) * 10) / 10,
    );
    expect(gains.get('track:g')).toBe(A - 3 + 22);
    expect(gains.get('part:Bass')).toBe(A - 3 + 25);
    expect(gains.has('part:chart:chords')).toBe(false);
  });

  it('keeps a fader within its travel', () => {
    const { channels } = setup({ tracks: { a1: -70, k: 50 } });
    const gains = balanceGains(channels, BAND_STANDARD.offsets);
    expect(gains.get('track:a1')).toBe(12);
    expect(gains.get('track:k')).toBe(-59.9);
  });

  it('gives back the ratios it was set to', () => {
    const measured = {
      tracks: { a1: -18, k: -15, oh: -21, g: -22 },
      parts: { Bass: -25, 'chart:chords': -28 },
    };
    const first = setup(measured);
    const offsets = {
      ...BAND_STANDARD.offsets,
      vocal: 2,
      drums: -4,
      chords: -9,
    };
    const gains = balanceGains(first.channels, offsets);
    const text = applyBalance(SONG, first.song, first.model.strips, gains)!;
    const again = setup(measured, text);
    const back = currentOffsets(again.channels, BAND_STANDARD.offsets);
    for (const role of ['vocal', 'drums', 'bass', 'lead', 'chords'] as const)
      expect(back[role]).toBeCloseTo(offsets[role], 0);
    // No channel of its own: the base's.
    expect(back.other).toBe(BAND_STANDARD.offsets.other);
  });
});

describe('applyBalance', () => {
  it('changes each strip’s gain as one text and adds lines for the others', () => {
    const { song, model, channels } = setup({
      tracks: { a1: -18, k: -20 },
      parts: { Bass: -25 },
    });
    const text = applyBalance(
      SONG,
      song,
      model.strips,
      balanceGains(channels, BAND_STANDARD.offsets),
    )!;
    const lines = text.split('\n');
    expect(lines).toContain('{x_mix: track:a1 | gain: -2 | pan: L20 | x: y}');
    // The return keeps its line.
    expect(lines).toContain('{x_mix: track:rv | gain: -6}');
    // New lines after the last mix line, in the strips' order.
    const at = lines.indexOf('{x_mix: track:rv | gain: -6}');
    expect(lines.slice(at + 1, at + 3)).toEqual([
      '{x_mix: track:k | gain: -1}',
      '{x_mix: part:Bass | gain: 2}',
    ]);
  });

  it('keeps the text’s line ends, changes nothing that stays, and fails on a gone line', () => {
    const crlf = SONG.replace(/\n/g, '\r\n');
    const { song, model } = setup({}, crlf);
    const gains = new Map([
      ['track:a1', -3],
      ['track:k', -6],
      ['track:oh', -7],
    ]);
    const text = applyBalance(crlf, song, model.strips, gains)!;
    expect(text).toContain(
      '{x_mix: track:k | gain: -6}\r\n{x_mix: track:oh | gain: -7}\r\n',
    );
    expect(text).toContain('{x_mix: track:a1 | gain: -3 | pan: L20 | x: y}');
    expect(applyBalance(crlf, song, model.strips, new Map())).toBe(crlf);
    const gone = crlf.replace(
      '{x_mix: track:a1 | gain: -3 | pan: L20 | x: y}',
      '',
    );
    expect(
      applyBalance(gone, song, model.strips, new Map([['track:a1', -9]])),
    ).toBeNull();
  });
});

describe('applyBalance and the last mix line', () => {
  it('adds new lines after the last mix line even when that line changes too', () => {
    const text = SONG.replace(
      '{x_mix: track:rv | gain: -6}',
      '{x_mix: track:a1 | gain: -3}\n{x_insert: fx1 | master | clap:a.lim | Lim}',
    ).replace('{x_mix: track:a1 | gain: -3 | pan: L20 | x: y}\n', '');
    const { song, model } = setup({}, text);
    const next = applyBalance(
      text,
      song,
      model.strips,
      new Map([
        ['track:a1', -1],
        ['track:k', -6],
      ]),
    )!;
    const lines = next.split('\n');
    const at = lines.indexOf('{x_mix: track:a1 | gain: -1}');
    expect(lines.slice(at, at + 3)).toEqual([
      '{x_mix: track:a1 | gain: -1}',
      '{x_mix: track:k | gain: -6}',
      '{x_insert: fx1 | master | clap:a.lim | Lim}',
    ]);
  });
});

describe('currentOffsets limits', () => {
  it('keeps a ratio within what a template holds, and a fader within its travel', () => {
    const quiet = setup(
      { tracks: { a1: -60 } },
      SONG.replace('gain: -3 |', 'gain: -50 |'),
    );
    expect(currentOffsets(quiet.channels, BAND_STANDARD.offsets).vocal).toBe(
      -60,
    );
    // A line saying +20 counts as the +12 the engine takes.
    const loud = setup(
      { tracks: { a1: -30 } },
      SONG.replace('gain: -3 |', 'gain: 20 |'),
    );
    expect(currentOffsets(loud.channels, BAND_STANDARD.offsets).vocal).toBe(2);
  });
});

describe('templates', () => {
  it('ships one, keeps the ones saved here by name, and skips broken entries', () => {
    const storage = createMemoryStorage();
    expect(loadTemplates(storage)).toEqual([BAND_STANDARD]);
    const offsets = { ...BAND_STANDARD.offsets, vocal: 3 };
    expect(saveTemplate(storage, ' 歌もの ', offsets).saved).toBe(true);
    saveTemplate(storage, 'ロック', BAND_STANDARD.offsets);
    const again = saveTemplate(storage, '歌もの', { ...offsets, bass: -1 });
    expect(again.templates.map((t) => [t.id, t.name])).toEqual([
      ['band', null],
      ['user:ロック', 'ロック'],
      ['user:歌もの', '歌もの'],
    ]);
    expect(again.templates[2].offsets.bass).toBe(-1);
    storage.setItem(
      BALANCE_TEMPLATES_KEY,
      JSON.stringify([
        { name: 'ok', offsets },
        { name: 'missing', offsets: { vocal: 0 } },
        { name: '', offsets },
        { name: 'ok', offsets: BAND_STANDARD.offsets },
        null,
      ]),
    );
    expect(loadTemplates(storage).map((t) => t.id)).toEqual([
      'band',
      'user:ok',
    ]);
    // No name, or ratios out of range: nothing is saved.
    expect(saveTemplate(storage, '  ', offsets).saved).toBe(false);
    expect(saveTemplate(storage, 'far', { ...offsets, bass: -70 }).saved).toBe(
      false,
    );
    expect(loadTemplates(storage).map((t) => t.id)).toEqual([
      'band',
      'user:ok',
    ]);
    storage.setItem(BALANCE_TEMPLATES_KEY, '{');
    expect(loadTemplates(storage)).toEqual([BAND_STANDARD]);
  });

  it('remembers the template chosen, else the shipped one', () => {
    const storage = createMemoryStorage();
    const { templates } = saveTemplate(storage, 'mine', BAND_STANDARD.offsets);
    expect(loadChoice(storage, templates).id).toBe('band');
    saveChoice(storage, 'user:mine');
    expect(loadChoice(storage, templates).id).toBe('user:mine');
    saveChoice(storage, 'user:gone');
    expect(loadChoice(storage, templates).id).toBe('band');
  });
});
