import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { songToEngine } from './songParts';
import { addTake, isCancelled, type RecordedTake } from './takes';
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
const take = (over: Partial<RecordedTake> = {}): RecordedTake => ({
  blob: NEW,
  rate: 48000,
  in: 96000,
  len: 96000,
  tick: BAR,
  ...over,
});

function add(text: string, t: RecordedTake) {
  const song = parseSong(text);
  const engine = songToEngine(song);
  return addTake(text, song, engine, t, placeOfTick(engine, t.tick), '録音');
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

describe('addTake', () => {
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
    const song = parseSong(text);
    const engine = songToEngine(song);
    const at = placeOfTick(engine, BAR);
    const armed = addTake(text, song, engine, take(), at, '録音', 'g1');
    expect(armed).toContain(
      `{x_clip: take-1 | g1 | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000 | mute: 1}`,
    );
    expect(armed).toContain(
      `{x_clip: take-2 | rec | ${BLOB} | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}\n`,
    );
    expect(armed).toContain(`{x_clip: take-3 | g1 | ${NEW} |`);
    expect(armed.match(/x_track/g)).toHaveLength(2);
    // A track gone (or not audio) since R was pressed: the 録音 track.
    const gone = addTake(text, song, engine, take(), at, '録音', 'gone');
    expect(gone).toContain(`{x_clip: take-3 | rec | ${NEW} |`);
  });

  it('tells a cancelled take apart', () => {
    expect(isCancelled({ cancelled: true })).toBe(true);
    const { blob, ...times } = take();
    const takes = [{ blob, channels: [1] }];
    expect(isCancelled({ ...times, dropped: 0, limited: false, takes })).toBe(
      false,
    );
  });
});
