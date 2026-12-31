import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from './songParts';
import {
  addTakes,
  mutedBetween,
  overdubTarget,
  isCancelled,
  type PlacedMidi,
  type TakeTimes,
} from './takes';
import { placeOfTick, tickOf } from './timeline';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;
const NEW = `${'cd'.repeat(32)}.wav`;

const BASE = [
  '{title: 帰り道}',
  '{tempo: 120}',
  '{start_of_verse: A}',
  '[C]a [G]b',
  '{end_of_verse}',
  '{start_of_chorus: サビ}',
  '[F]x [C]y [G]z',
  '{end_of_chorus}',
  '',
].join('\n');

/** 2 s at 48 kHz = one bar at 120 bpm. */
const take = (over: Partial<TakeTimes> = {}): TakeTimes => ({
  rate: 48000,
  in: 96000,
  len: 96000,
  tick: BAR,
  ...over,
});

function add(
  text: string,
  times: TakeTimes,
  takes: { blob: string; track: string | null }[] = [
    { blob: NEW, track: null },
  ],
) {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const place = placeOfTick(engine, times.tick);
  return addTakes(text, song, engine, times, takes, place, '録音');
}

describe('placeOfTick', () => {
  it('is the beat a tick is in', () => {
    const engine = songToEngine(parseSong(BASE));
    expect(placeOfTick(engine, 0)).toEqual({ bar: 1, beat: 1 });
    expect(placeOfTick(engine, BAR + 2 * Q + 100)).toEqual({ bar: 2, beat: 3 });
    // Past the song's end the bars go on.
    expect(placeOfTick(engine, 20 * BAR)).toEqual({ bar: 21, beat: 1 });
    for (const place of [
      { bar: 3, beat: 2 },
      { bar: 1, beat: 4 },
    ]) {
      expect(placeOfTick(engine, tickOf(engine, place))).toEqual(place);
    }
  });

  it('counts the beats of each bar’s time signature', () => {
    const engine = songToEngine(parseSong(`{time: 6/8}\n${BASE}`));
    // A 6/8 bar has six eighths (480 ticks each).
    expect(placeOfTick(engine, 6 * 480 + 2 * 480)).toEqual({ bar: 2, beat: 3 });
  });
});

describe('addTakes', () => {
  it('puts the first take on a new 録音 track at the beat it started on', () => {
    expect(add(BASE, take())).toBe(
      `${BASE}{x_track: rec | 録音 | audio}\n` +
        `{x_clip: take-1 | rec | ${NEW} | at: A#1 2.1 | bar: 2.1 | in: 96000 | len: 96000 | rate: 48000}\n`,
    );
  });

  it('mutes the earlier takes it overlaps and keeps the others', () => {
    const text =
      `${BASE}{x_track: rec | 録音 | audio}\n` +
      `{x_clip: take-1 | rec | ${BLOB} | bar: 1.1 | in: 0 | len: 48000 | rate: 48000}\n` +
      `{x_clip: take-2 | rec | ${BLOB} | bar: 2.3 | in: 0 | len: 48000 | rate: 48000}\n` +
      `{x_clip: other | v1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000}`;
    const next = add(text, take());
    expect(next).toContain(
      `{x_clip: take-1 | rec | ${BLOB} | bar: 1.1 | in: 0 | len: 48000 | rate: 48000}`,
    );
    expect(next).toContain(
      `{x_clip: take-2 | rec | ${BLOB} | bar: 2.3 | in: 0 | len: 48000 | rate: 48000 | mute: 1}`,
    );
    expect(next).toContain(
      `{x_clip: other | v1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000}`,
    );
    expect(next.match(/x_track/g)).toHaveLength(1);
    expect(
      next.endsWith(
        `{x_clip: take-3 | rec | ${NEW} | at: A#1 2.1 | bar: 2.1 | in: 96000 | len: 96000 | rate: 48000}\n`,
      ),
    ).toBe(true);
  });

  it('mutes an overlapped take in a CRLF song and keeps its line ends', () => {
    const text =
      `${BASE}{x_track: rec | 録音 | audio}\n` +
      `{x_clip: take-1 | rec | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n`;
    const next = add(text.replace(/\n/g, '\r\n'), take());
    expect(next).toContain(
      `{x_clip: take-1 | rec | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000 | mute: 1}\r\n`,
    );
    expect(next.replace(/\r\n/g, '')).not.toContain('\n');
    expect(next.endsWith('rate: 48000}\r\n')).toBe(true);
  });

  it('takes free ids and leaves `at` out past the song’s end', () => {
    const text = `${BASE}{x_track: rec | ボーカル | audio}\n`;
    const next = add(text, take({ tick: 10 * BAR }));
    expect(next).toContain('{x_track: rec-2 | 録音 | audio}');
    expect(next).toContain(
      `{x_clip: take-1 | rec-2 | ${NEW} | bar: 11.1 | in: 96000`,
    );
  });

  it('records into the armed track, else the 録音 track as before', () => {
    const text =
      `${BASE}{x_track: rec | 録音 | audio}\n` +
      `{x_track: g1 | ギター | audio}\n` +
      `{x_clip: take-1 | g1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n` +
      `{x_clip: take-2 | rec | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n`;
    const armed = add(text, take(), [{ blob: NEW, track: 'g1' }]);
    expect(armed).toContain(
      `{x_clip: take-1 | g1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000 | mute: 1}`,
    );
    expect(armed).toContain(
      `{x_clip: take-2 | rec | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n`,
    );
    expect(armed).toContain(`{x_clip: take-3 | g1 | ${NEW} |`);
    expect(armed.match(/x_track/g)).toHaveLength(2);
    // A track gone (or not audio) since R was pressed: the 録音 track.
    const gone = add(text, take(), [{ blob: NEW, track: 'gone' }]);
    expect(gone).toContain(`{x_clip: take-3 | rec | ${NEW} |`);
  });

  it('puts takes recorded together on their tracks, all heard', () => {
    const text =
      `${BASE}{x_track: g1 | ギター | audio}\n` +
      `{x_track: b1 | ベース | audio}\n` +
      `{x_clip: take-2 | g1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n`;
    const next = add(text, take(), [
      { blob: NEW, track: 'g1' },
      { blob: BLOB, track: 'b1' },
      // Their tracks went meanwhile: both on a new 録音 track.
      { blob: NEW, track: 'gone' },
      { blob: BLOB, track: null },
    ]);
    const end = 'bar: 2.1 | in: 96000 | len: 96000 | rate: 48000}\n';
    expect(next).toBe(
      text.replace('rate: 48000}', 'rate: 48000 | mute: 1}') +
        `{x_track: rec | 録音 | audio}\n` +
        `{x_clip: take-1 | g1 | ${NEW} | at: A#1 2.1 | ${end}` +
        `{x_clip: take-3 | b1 | ${BLOB} | at: A#1 2.1 | ${end}` +
        `{x_clip: take-4 | rec | ${NEW} | at: A#1 2.1 | ${end}` +
        `{x_clip: take-5 | rec | ${BLOB} | at: A#1 2.1 | ${end}`,
    );
    expect(add(text, take(), [])).toBe(text);
  });

  it('tells a cancelled take apart', () => {
    expect(isCancelled({ cancelled: true })).toBe(true);
    const takes = [{ blob: NEW, channels: [1] }];
    expect(isCancelled({ ...take(), dropped: 0, limited: false, takes })).toBe(
      false,
    );
  });

  describe('MIDI tracks (D11)', () => {
    const MID = `${'12'.repeat(32)}.mid`;
    const OLD = `${'34'.repeat(32)}.mid`;
    const midi = (text: string, clips: PlacedMidi[], len = 2 * BAR) => {
      const song = parseSong(text);
      const engine = songToEngine(song);
      const times = { rate: 0, in: 0, len: 0, tick: BAR };
      const place = placeOfTick(engine, BAR);
      return addTakes(text, song, engine, times, [], place, '録音', {
        len,
        clips,
      });
    };
    const drums = (over: Partial<PlacedMidi> = {}): PlacedMidi => ({
      blob: MID,
      track: 'm1',
      name: 'ドラム',
      sound: 'drums',
      ...over,
    });

    it('puts a clip in ticks, keeps the kit and mutes what it covers', () => {
      const clip = (id: string, bar: string) =>
        `{x_clip: ${id} | m1 | ${OLD} | bar: ${bar} | in: 0 | len: ${BAR}`;
      const track = '{x_track: m1 | ドラム | midi | sound: drums';
      const text =
        `${BASE}${track}}\n` +
        `${clip('midi-1', '1.1')}}\n${clip('c2', '3.4')}}\n${clip('c3', '4.1')}}\n`;
      const out = midi(text, [drums({ kit: 'ad5, 31=-' })]);
      expect(out).toBe(
        `${BASE}${track} | kit: ad5, 31=-}\n` +
          `${clip('midi-1', '1.1')}}\n${clip('c2', '3.4')} | mute: 1}\n${clip('c3', '4.1')}}\n` +
          `{x_clip: midi-2 | m1 | ${MID} | at: A#1 2.1 | bar: 2.1 | in: 0 | len: ${2 * BAR}}\n`,
      );
      expect(parseSong(out).timeline?.tracks[0]).toMatchObject({
        sound: 'drums',
        kit: 'ad5, 31=-',
      });
      // A kit the line has stays.
      expect(midi(out, [drums({ kit: 'gm' })])).not.toContain('kit: gm');
    });

    it('leaves a clip that ends where the new one starts', () => {
      const line = `{x_clip: c1 | m1 | ${OLD} | bar: 1.1 | in: 0 | len: ${BAR}}`;
      const text = `${BASE}{x_track: m1 | ドラム | midi | sound: drums}\n${line}\n`;
      const song = parseSong(text);
      const engine = songToEngine(song);
      // The engine's tick may be rounded down.
      const times = { rate: 0, in: 0, len: 0, tick: BAR - 1 };
      const out = addTakes(
        text,
        song,
        engine,
        times,
        [],
        { bar: 2, beat: 1 },
        '録音',
        { len: BAR, clips: [drums()] },
      );
      expect(out).toContain(`${line}\n{x_clip: midi-1 |`);
    });

    it('makes a clip of each pass of a loop, the last one heard', () => {
      const line = `{x_clip: old | m1 | ${OLD} | bar: 1.1 | in: 0 | len: ${2 * BAR}}`;
      const track = '{x_track: m1 | ドラム | midi | sound: drums}';
      const text = `${BASE}${track}\n${line}\n`;
      const passes = [
        drums({ pass: 1, kit: 'ad5' }),
        drums({ pass: 3, kit: 'ad5' }),
      ];
      const out = midi(text, passes);
      const clips = parseSong(out).timeline!.clips;
      expect(clips.map((c) => [c.id, c.mute, c.pass])).toEqual([
        ['old', true, undefined],
        ['midi-1', true, 1],
        ['midi-2', false, 3],
      ]);
      expect(out).toContain('sound: drums | kit: ad5}');
      // Its track is gone: made again once.
      const again = parseSong(midi(BASE, passes)).timeline!;
      expect(again.tracks).toHaveLength(1);
      expect(again.clips.every((c) => c.track === 'm1')).toBe(true);
    });

    describe('overdub', () => {
      const TRACK = '{x_track: m1 | ドラム | midi | sound: drums | kit: ad5}';
      const clip = (id: string, bar: string, more = '') =>
        `{x_clip: ${id} | m1 | ${OLD} | bar: ${bar} | in: 480 | len: ${2 * BAR}${more}}`;
      const target = (text: string, tick: number) => {
        const song = parseSong(text);
        const engine = songToEngine(song);
        return overdubTarget(song, engine, 'm1', placeOfTick(engine, tick));
      };
      const BOTH = `${'56'.repeat(32)}.mid`;

      it('goes into the clip that sounds where it starts', () => {
        const [a, b] = [clip('a', '1.1'), clip('b', '2.1')];
        const text = `${BASE}${TRACK}\n${a}\n${b}\n${clip('c', '1.1', ' | mute: 1')}\n`;
        expect(target(text, BAR / 2)).toEqual({
          id: 'a',
          line: a,
          range: { blob: OLD, in: 480, len: 2 * BAR },
          at: BAR / 2,
        });
        // Of two, the later line.
        expect(target(text, BAR)).toMatchObject({ id: 'b', at: 0 });
        expect(target(text, 3 * BAR)).toBeNull();
        expect(
          target(text.replace('m1 | ドラム | midi', 'm1 | 声 | audio'), 0),
        ).toBeNull();
      });

      it('takes the place of that clip and mutes nothing', () => {
        const [a, b] = [clip('a', '1.1', ' | x: 1'), clip('b', '2.1')];
        const text = `${BASE}${TRACK}\n${a}\n${b}\n`;
        const song = parseSong(text);
        const engine = songToEngine(song);
        const over = (line: string) =>
          addTakes(
            text,
            song,
            engine,
            { rate: 0, in: 0, len: 0, tick: BAR },
            [],
            { bar: 2, beat: 1 },
            '録音',
            {
              len: BAR,
              overdub: true,
              clips: [drums({ into: { line, blob: BOTH, len: 3 * BAR } })],
            },
          );
        const out = over(a);
        expect(out).toBe(
          `${BASE}${TRACK}\n{x_clip: a | m1 | ${BOTH} | bar: 1.1 | in: 0 | len: ${3 * BAR} | x: 1}\n${b}\n`,
        );
        // Changed meanwhile: what was played is a clip of its own.
        const alone = over(clip('a', '1.2'));
        expect(alone).toContain(`${a}\n${b}\n{x_clip: midi-1 | m1 | ${MID} |`);
        expect(mutedBetween(song, parseSong(alone))).toEqual([]);
        expect(
          mutedBetween(
            song,
            parseSong(text.replace(b, clip('b', '2.1', ' | mute: 1'))),
          ),
        ).toEqual(['b']);
      });
    });

    it('makes a track that is gone again', () => {
      const text = `${BASE}{x_track: m1 | 声 | audio}\n`;
      expect(midi(text, [drums({ kit: 'ad5' })])).toContain(
        '{x_track: m1-2 | ドラム | midi | sound: drums | kit: ad5}\n' +
          `{x_clip: midi-1 | m1-2 | ${MID} |`,
      );
    });
  });
});
