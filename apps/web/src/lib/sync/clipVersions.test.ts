import { describe, expect, it } from 'vitest';
import { createTranslate } from '../i18n/i18n';
import { audioVersions, clipVersions } from './clipVersions';

const t = createTranslate('ja');
const A = `${'a'.repeat(64)}.wav`;
const B = `${'b'.repeat(64)}.wav`;
// 120 bpm at 48 kHz: a beat = 24000 frames, a bar = 96000.
const line = (rest: string, blob = A, id = 'take-3') =>
  `{x_clip: ${id} | v1 | ${blob} | rate: 48000 | ${rest}}`;
const PLAIN = 'bar: 5.1 | in: 0 | len: 192000';
const song = (...clips: string[]) => `{title: S}
{tempo: 120}
{time: 4/4}

[C]a [G]b [C]c [G]d [C]a [G]b [C]c [G]d
{x_track: v1 | ボーカル | audio}
{x_track: v2 | ギター | audio}
${clips.join('\n')}
`;
const read = (candidates: string[], beside: string[] = []) => {
  const clips = audioVersions({ id: 'c', place: 'clip', candidates })!;
  return clipVersions(
    clips,
    song(candidates[0], ...beside),
    () => undefined,
    t,
  );
};
const changed = (v: ReturnType<typeof read>, i: number) =>
  Object.fromEntries(
    v.versions[i].rows.filter((r) => r.changed).map((r) => [r.label, r.value]),
  );

describe('audioVersions', () => {
  it('takes only a conflict of audio clips', () => {
    const c = { id: 'c', place: 'clip' as const };
    expect(
      audioVersions({ ...c, candidates: [line(PLAIN), line(PLAIN, B)] }),
    ).toHaveLength(2);
    const midi = line(PLAIN, `${'a'.repeat(64)}.mid`);
    expect(audioVersions({ ...c, candidates: [line(PLAIN), midi] })).toBeNull();
    expect(
      audioVersions({ ...c, place: 'track', candidates: [line(PLAIN)] }),
    ).toBeNull();
  });
});

describe('clipVersions', () => {
  it('lists the settings and marks what differs', () => {
    const v = read([
      line(`${PLAIN} | fadein: 5760`),
      line(
        'bar: 5.2 | in: 0 | len: 192000 | fadein: 0 | fadeout: 24000 slow | gain: 6.3 | reverse: 1',
      ),
    ]);
    expect(changed(v, 0)).toEqual({
      位置: '5 小節 1 拍目',
      フェードイン: '120 ms まっすぐ',
      フェードアウト: '自動',
      音量: '0.0 dB',
      向き: 'ふつう',
    });
    expect(changed(v, 1)).toEqual({
      位置: '5 小節 2 拍目（+1 拍）',
      フェードイン: 'フェードなし',
      フェードアウト: '500 ms ゆっくり',
      音量: '+6.3 dB',
      向き: '逆向き',
    });
    // The length agrees: listed, not marked; the track is not listed.
    expect(v.versions[0].rows).toContainEqual({
      label: '長さ',
      value: '4.0 秒',
      changed: false,
    });
    expect(v.versions[0].rows.map((r) => r.label)).not.toContain('トラック');
  });

  it('draws both over the same bars', () => {
    const v = read([line(PLAIN), line('bar: 4.3 | in: 0 | len: 192000')]);
    // From bar 4 to the end of bar 6.
    expect(v.ticks).toBe(3 * 3840);
    expect(v.bars).toEqual([
      { bar: 4, tick: 0 },
      { bar: 5, tick: 3840 },
      { bar: 6, tick: 7680 },
    ]);
    expect(v.versions.map((x) => [x.tick, x.ticks])).toEqual([
      [3840, 7680],
      [1920, 7680],
    ]);
  });

  it('lists the track, the file, its part and the mute where they differ', () => {
    const v = read([
      line(PLAIN),
      line('bar: 5.1 | in: 48000 | len: 96000 | mute: 1', B).replace(
        'v1',
        'v2',
      ),
    ]);
    expect(changed(v, 1)).toEqual({
      トラック: 'ギター',
      録音: 'ファイル 2',
      録音の中の始まり: '1.0 秒',
      長さ: '2.0 秒',
      消音: '消音',
    });
  });

  it('says what a version makes of the clips beside it', () => {
    const rest = line('bar: 7.1 | in: 192000 | len: 96000', A, 'take-3-s2');
    const v = read(
      [
        line(PLAIN),
        line('bar: 5.1 | in: 0 | len: 144000'),
        line('bar: 5.2 | in: 0 | len: 192000'),
      ],
      [rest],
    );
    expect(v.versions.map((x) => x.notes)).toEqual([
      [],
      ['これを選ぶと、take-3-s2 との間が 1.0 秒空きます。'],
      ['これを選ぶと、take-3-s2 と 0.5 秒重なります。'],
    ]);
  });

  it('tells a gap only to the part next to it', () => {
    // take-3 | -s2 | -s3, each a bar long; the middle one differs.
    const first = line('bar: 5.1 | in: 0 | len: 96000', A, 'take-3');
    const last = line('bar: 7.1 | in: 192000 | len: 96000', A, 'take-3-s3');
    const mid = (len: number) =>
      line(`bar: 6.1 | in: 96000 | len: ${len}`, A, 'take-3-s2');
    expect(
      read([mid(96000), mid(93600)], [first, last]).versions.map(
        (x) => x.notes,
      ),
    ).toEqual([[], ['これを選ぶと、take-3-s3 との間が 0.05 秒空きます。']]);
    const whole = (len: number) => line(`bar: 5.1 | in: 0 | len: ${len}`);
    expect(
      read([whole(96000), whole(48000)], [mid(96000), last]).versions[1].notes,
    ).toEqual(['これを選ぶと、take-3-s2 との間が 1.0 秒空きます。']);
    // Another clip that only begins with the same letters.
    const solo = line('bar: 6.1 | in: 0 | len: 96000', B, 'take-3-solo');
    expect(
      read([whole(96000), whole(48000)], [solo]).versions[1].notes,
    ).toEqual([]);
  });

  it('compares what is heard, not how it is written', () => {
    const slow = line(PLAIN).replace('48000', '44100');
    const rates = read([line(PLAIN), slow]);
    expect(changed(rates, 0)).toEqual({ 長さ: '4.0 秒' });
    expect(changed(rates, 1)).toEqual({ 長さ: '4.4 秒' });
    const off = read([
      line(`${PLAIN} | fadein: 0`),
      line(`${PLAIN} | fadein: 0 fast | gain: 1`),
    ]);
    expect(changed(off, 1)).toEqual({ 音量: '+1.0 dB' });
    const near = read([
      line(PLAIN),
      line('bar: 5.1 | tick: 2 | in: 0 | len: 192960'),
    ]);
    expect(changed(near, 0).長さ).toBe('4.00 秒');
    expect(changed(near, 1)).toMatchObject({ 長さ: '4.02 秒' });
    expect(changed(near, 1).位置).toContain('（+0.01 拍）');
  });

  it('does not say what every version does', () => {
    const over = line('bar: 6.1 | in: 0 | len: 192000', B, 'other');
    const v = read([line(PLAIN), line(`${PLAIN} | gain: 2`)], [over]);
    expect(v.versions.map((x) => x.notes)).toEqual([[], []]);
  });

  it('says that something else differs', () => {
    const v = read([line(PLAIN), line(`${PLAIN} | later: 1`)]);
    expect(changed(v, 1)).toEqual({ その他: 'この一覧にない違いがあります' });
  });
});
