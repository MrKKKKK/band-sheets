import { describe, expect, it } from 'vitest';
import { arrangeModel, type ArrangeClip } from './arrange';
import {
  chooseRange,
  clearRange,
  moveBoundary,
  removeTake,
  takeLanes,
  takesOf,
  takesOfRound,
  type LineGroup,
} from './comp';
import { clipIdOrHash, duplicateClip } from './clipEdit';
import { songToEngine } from './engine/songParts';
import { parseSong } from './parseSong';
import { recOf, replaceLineGroups } from './timeline';

const BAR = 3840;
const A = `${'aa'.repeat(32)}.wav`;
const B = `${'bb'.repeat(32)}.wav`;
const C = `${'cc'.repeat(32)}.flac`;
const MID = `${'ef'.repeat(32)}.mid`;

/** At ♩120 and 48 kHz a bar = 96000 frames. */
function read(text: string) {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const { tracks } = arrangeModel(song, engine);
  const on = (id: string) => tracks.find((t) => t.id === id)!.clips;
  const ids = new Set(song.timeline!.clips.map((c) => c.id));
  return { text, engine, on, ids, clips: on('t1') };
}
const song = (lines: string[], tempo = 120) =>
  read(
    [
      `{tempo: ${tempo}}`,
      '[C]a [G]b [C]c [G]d [C]e [G]f [C]g [G]h',
      '{x_track: t1 | 歌 | audio}',
      '{x_track: t2 | 歌2 | audio}',
      '{x_track: m1 | 鍵盤 | midi}',
      ...lines,
      '',
    ].join('\n'),
  );
type Read = ReturnType<typeof read>;
const done = (s: Read, groups: LineGroup[]) => {
  const text = replaceLineGroups(s.text, groups);
  expect(text).not.toBeNull();
  return read(text!);
};
const clipLines = (s: Read) =>
  s.text.split('\n').filter((l) => l.startsWith('{x_clip'));
const find = (s: Read, id: string, track = 't1') =>
  s.on(track).find((c) => c.place.clip.id === id)!;
/** What is heard: `take@from-to` in bars. */
const heard = (s: Read, track = 't1') => {
  const { pieces } = takesOf(s.on(track), s.engine.tempo);
  return s
    .on(track)
    .filter((c) => !c.place.clip.mute)
    .sort((x, y) => x.tick - y.tick)
    .map((c) => {
      const name = (pieces.get(c) ?? c).place.clip.id;
      const bar = (t: number) => Math.round((t / BAR) * 1000) / 1000 + 1;
      return `${name}@${bar(c.tick)}-${bar(c.tick + c.ticks)}`;
    });
};
const choose = (s: Read, id: string, from?: number, to?: number) =>
  done(
    s,
    chooseRange(
      s.clips,
      find(s, id),
      s.engine,
      s.ids,
      from === undefined ? undefined : (from - 1) * BAR,
      to === undefined ? undefined : (to - 1) * BAR,
    ),
  );

/** Two takes of bars 1–8, the later one heard. */
const TWO = [
  `{x_clip: one | t1 | ${A} | bar: 1.1 | in: 96000 | len: 768000 | rate: 48000 | rec: aaaaaaaa | mute: 1}`,
  `{x_clip: two | t1 | ${B} | bar: 1.1 | in: 48000 | len: 768000 | rate: 48000 | rec: bbbbbbbb}`,
];

describe('chooseRange', () => {
  it('cuts the range out of the take, and keeps both takes whole', () => {
    const s = choose(song(TWO), 'one', 3, 5);
    expect(clipLines(s)).toEqual([
      TWO[0],
      `{x_clip: one-p7680 | t1 | ${A} | bar: 3.1 | in: 288000 | len: 192000 | rate: 48000 | at: #1 3.1}`,
      TWO[1].replace('}', ' | mute: 1}'),
      `{x_clip: two-p0 | t1 | ${B} | bar: 1.1 | in: 48000 | len: 192000 | rate: 48000 | at: #1 1.1}`,
      `{x_clip: two-p15360 | t1 | ${B} | bar: 5.1 | in: 432000 | len: 384000 | rate: 48000 | at: #1 5.1}`,
    ]);
    expect(heard(s)).toEqual(['two@1-3', 'one@3-5', 'two@5-9']);
  });

  it('goes back to the lines it began with', () => {
    const s = choose(choose(song(TWO), 'one', 3, 5), 'two', 3, 5);
    expect(clipLines(s)).toEqual(TWO);
    expect(clipLines(choose(choose(song(TWO), 'one', 3, 5), 'two'))).toEqual(
      TWO,
    );
  });

  it('makes ranges side by side one piece, with the id it has', () => {
    let s = choose(song(TWO), 'one', 3, 5);
    s = choose(s, 'one', 5, 6);
    expect(heard(s)).toEqual(['two@1-3', 'one@3-6', 'two@6-9']);
    expect(find(s, 'one-p7680').ticks).toBe(3 * BAR);
    s = choose(s, 'one', 2, 4);
    expect(heard(s)).toEqual(['two@1-2', 'one@2-6', 'two@6-9']);
    expect(find(s, 'one-p7680').tick).toBe(BAR);
  });

  it('is nothing to do for what is heard already, or next to nothing', () => {
    const s = song(TWO);
    const two = find(s, 'two');
    expect(chooseRange(s.clips, two, s.engine, s.ids, BAR, 2 * BAR)).toEqual(
      [],
    );
    expect(
      chooseRange(s.clips, find(s, 'one'), s.engine, s.ids, BAR, BAR + 3),
    ).toEqual([]);
  });

  it('keeps a piece whose level was changed a piece of its own', () => {
    let s = choose(song(TWO), 'one', 3, 5);
    const piece = clipLines(s).find((l) => l.includes('one-p7680'))!;
    s = read(s.text.replace(piece, piece.replace('}', ' | gain: 3}')));
    s = choose(s, 'one', 2, 6);
    expect(heard(s)).toEqual([
      'two@1-2',
      'one@2-3',
      'one@3-5',
      'one@5-6',
      'two@6-9',
    ]);
    expect(find(s, 'one-p7680').place.clip.gain).toBe(3);
  });

  it('keeps the level on both sides of a piece that is cut', () => {
    let s = choose(song(TWO), 'one', 2, 8);
    s = read(s.text.replace(/(one-p3840.*)}/, '$1 | gain: 3}'));
    s = choose(s, 'two', 4, 5);
    expect(
      s.clips
        .filter((c) => c.place.clip.id.startsWith('one-p'))
        .map((c) => c.place.clip.gain),
    ).toEqual([3, 3]);
  });

  it('meets what goes on behind a take that ends within a tick', () => {
    const s = choose(
      song([
        TWO[1],
        `{x_clip: in | t1 | ${C} | bar: 3.1 | in: 0 | len: 192014 | rate: 48000 | mute: 1}`,
      ]),
      'in',
    );
    const on = s.clips
      .filter((c) => !c.place.clip.mute)
      .sort((x, y) => x.tick - y.tick);
    expect(on.map((c) => [c.tick, c.tick + c.ticks])).toEqual([
      [0, 2 * BAR],
      [2 * BAR, 4 * BAR],
      [4 * BAR, 8 * BAR],
    ]);
  });

  it('leaves a short clip beside the range alone', () => {
    const short = `{x_clip: s | t1 | ${C} | bar: 2.1 | in: 0 | len: 500 | rate: 48000}`;
    const s = song([TWO[0], short]);
    const next = done(
      s,
      chooseRange(s.clips, find(s, 'one'), s.engine, s.ids, BAR + 20, 2 * BAR),
    );
    expect(find(next, 's').place.clip.mute).toBe(false);
  });

  it('gives a fade to the piece that has that end', () => {
    const faded = [
      TWO[0].replace(' | mute', ' | fadein: 4800 | fadeout: 9600 slow | mute'),
      TWO[1],
    ];
    const s = choose(choose(song(faded), 'one', 1, 3), 'one', 7, 9);
    const [head, tail] = ['one-p0', 'one-p23040'].map(
      (id) => find(s, id).place.clip,
    );
    expect([head.fadeIn?.frames, head.fadeOut]).toEqual([4800, undefined]);
    expect([tail.fadeIn, tail.fadeOut?.frames]).toEqual([undefined, 9600]);
    expect(clipLines(choose(s, 'one'))[0]).toBe(
      faded[0].replace(' | mute: 1', ''),
    );
  });

  it('cuts a reversed take where it is heard', () => {
    const s = choose(
      song([TWO[0].replace(' | mute', ' | reverse: 1 | mute'), TWO[1]]),
      'one',
      1,
      3,
    );
    // The first two bars heard are the last two of the range.
    expect(find(s, 'one-p0').place.clip).toMatchObject({
      in: 96000 + 768000 - 192000,
      len: 192000,
      reverse: true,
    });
    expect(heard(s)).toEqual(['one@1-3', 'two@3-9']);
  });

  it('works on MIDI clips, in ticks', () => {
    const midi = (id: string, rest: string) =>
      `{x_clip: ${id} | m1 | ${id === 'x' ? MID : MID.replace('ef', '12')} | bar: 1.1 | in: 0 | len: 15360${rest}}`;
    const s = song([
      midi('x', ' | pass: 1 | mute: 1'),
      midi('y', ' | pass: 2'),
    ]);
    const next = done(
      s,
      chooseRange(s.on('m1'), find(s, 'x', 'm1'), s.engine, s.ids, 960, 2880),
    );
    expect(heard(next, 'm1')).toEqual(['y@1-1.25', 'x@1.25-1.75', 'y@1.75-5']);
    expect(find(next, 'x-p960', 'm1').place.clip).toMatchObject({
      in: 960,
      len: 1920,
    });
    expect(find(next, 'x-p960', 'm1').place.clip.pass).toBeUndefined();
  });
});

describe('clearRange', () => {
  it('does nothing for an empty range', () => {
    const s = song(TWO);
    expect(clearRange(s.clips, s.engine, BAR, BAR, s.ids)).toEqual([]);
    expect(clearRange(s.clips, s.engine, 2 * BAR, BAR, s.ids)).toEqual([]);
  });

  it('leaves what lies outside of a new take heard', () => {
    const s = song([TWO[1]]);
    const next = done(
      s,
      clearRange(s.clips, s.engine, 2 * BAR, 4 * BAR, s.ids),
    );
    expect(heard(next)).toEqual(['two@1-3', 'two@5-9']);
    expect(find(next, 'two').place.clip.mute).toBe(true);
  });

  it('mutes a take wholly in it, and takes a piece away', () => {
    const s = song([TWO[1]]);
    expect(clearRange(s.clips, s.engine, 0, 8 * BAR, s.ids)).toEqual([
      [TWO[1], [TWO[1].replace('}', ' | mute: 1}')]],
    ]);
    const comp = choose(song(TWO), 'one', 3, 5);
    const next = done(
      comp,
      clearRange(comp.clips, comp.engine, 2 * BAR, 5 * BAR, comp.ids),
    );
    expect(heard(next)).toEqual(['two@1-3', 'two@6-9']);
    expect(next.ids.has('one-p7680')).toBe(false);
  });
});

describe('moveBoundary', () => {
  const comp = () => choose(song(TWO), 'one', 3, 5);
  const move = (s: Read, l: string, r: string, bar: number, frames?: number) =>
    done(
      s,
      moveBoundary(
        s.clips,
        find(s, l),
        find(s, r),
        (bar - 1) * BAR,
        s.engine,
        s.ids,
        () => frames,
      ),
    );

  it('makes one longer as the other gets shorter', () => {
    const s = move(comp(), 'one-p7680', 'two-p15360', 6.25);
    expect(heard(s)).toEqual(['two@1-3', 'one@3-6.25', 'two@6.25-9']);
    expect(heard(move(s, 'two-p0', 'one-p7680', 2))).toEqual([
      'two@1-2',
      'one@2-6.25',
      'two@6.25-9',
    ]);
  });

  /** A take punched into bars 3–5: its file begins two bars before. */
  const punched = (rest = '') =>
    song([
      TWO[1],
      `{x_clip: in | t1 | ${C} | bar: 3.1 | in: 192000 | len: 192000 | rate: 48000${rest}}`,
    ]);
  const cleared = (rest = '') => {
    const s = punched(rest);
    return done(
      s,
      clearRange(
        s.clips,
        s.engine,
        2 * BAR,
        4 * BAR,
        s.ids,
        (c) => c.place.clip.id === 'in',
      ),
    );
  };

  it('goes past the take’s line where its file goes on', () => {
    const s = move(cleared(), 'two-p0', 'in', 2);
    expect(heard(s)).toEqual(['two@1-2', 'in@2-5', 'two@5-9']);
    expect(find(s, 'in').place.clip).toMatchObject({ in: 96000, len: 288000 });
    // No further than the file's first frame; at the end as far as it is known.
    expect(heard(move(cleared(), 'two-p0', 'in', 1))[1]).toMatch(/^in@1\.00/);
    expect(heard(move(cleared(), 'in', 'two-p15360', 7))).toEqual(
      heard(cleared()),
    );
    expect(heard(move(cleared(), 'in', 'two-p15360', 7, 480000))[1]).toBe(
      'in@3-6',
    );
  });

  it('is exact to a tick on MIDI clips', () => {
    const midi = (id: string, bar: number) =>
      `{x_clip: ${id} | m1 | ${MID} | bar: ${bar}.1 | in: 0 | len: 3840}`;
    const s = song([midi('x', 1), midi('y', 2)]);
    const next = done(
      s,
      moveBoundary(
        s.on('m1'),
        find(s, 'x', 'm1'),
        find(s, 'y', 'm1'),
        BAR - 1,
        s.engine,
        s.ids,
      ),
    );
    // `y` begins with its file: it cannot go further to the left.
    expect(heard(next, 'm1')).toEqual(['x@1-2', 'y@2-3']);
    const later = read(s.text.replace('bar: 2.1 | in: 0', 'bar: 2.1 | in: 9'));
    const moved = done(
      later,
      moveBoundary(
        later.on('m1'),
        find(later, 'x', 'm1'),
        find(later, 'y', 'm1'),
        BAR - 1,
        later.engine,
        later.ids,
      ),
    );
    const on = moved.on('m1').filter((c) => !c.place.clip.mute);
    expect(on.map((c) => [c.tick, c.ticks])).toEqual([
      [0, BAR - 1],
      [BAR - 1, BAR + 1],
    ]);
  });

  it('never takes a pass of a loop past its line', () => {
    const s = cleared(' | pass: 2');
    expect(heard(move(s, 'two-p0', 'in', 2))).toEqual(heard(s));
  });
});

describe('takes', () => {
  it('knows a piece only where its take has it', () => {
    const s = choose(song(TWO), 'one', 3, 5);
    const moved = read(
      s.text.replace('{x_clip: one-p7680 | t1 | ' + A + ' | bar: 3.1', (l) =>
        l.replace('3.1', '4.1'),
      ),
    );
    const names = (r: Read) =>
      takesOf(r.clips, 120).takes.map((c) => c.place.clip.id);
    expect(names(s)).toEqual(['one', 'two']);
    expect(names(moved)).toEqual(['one', 'one-p7680', 'two']);
  });

  it('hides a piece an older app muted, and removes it with its take', () => {
    const s = choose(song(TWO), 'one', 3, 5);
    const old = read(
      s.text
        .split('\n')
        .map((l) =>
          l.includes('one-p7680') ? l.replace('}', ' | mute: 1}') : l,
        )
        .join('\n'),
    );
    const { takes, hidden } = takesOf(old.clips, 120);
    expect(takes).toHaveLength(2);
    expect(hidden.size).toBe(1);
    const next = done(old, removeTake(old.clips, find(old, 'one'), 120));
    expect([...next.ids]).toEqual(['two', 'two-p0', 'two-p15360']);
  });

  it('puts takes that do not overlap into one lane', () => {
    const at = (id: string, bar: number, len: number) =>
      `{x_clip: ${id} | t1 | ${A} | bar: ${bar}.1 | in: 0 | len: ${len} | rate: 48000}`;
    const s = song([at('a', 1, 768000), at('b', 2, 96000), at('c', 3, 96000)]);
    expect(
      takeLanes(s.clips).map((l) => l.map((c) => c.place.clip.id)),
    ).toEqual([['a'], ['b', 'c']]);
  });

  it('finds the takes recorded together, over a loop the same pass', () => {
    const take = (id: string, track: string, pass: number, bar = 1) =>
      `{x_clip: ${id} | ${track} | ${A} | bar: ${bar}.1 | in: ${pass * 96000} | len: 96000 | rate: 48000 | rec: aaaaaaaa | pass: ${pass}${pass === 1 ? ' | mute: 1' : ''}}`;
    const s = song([
      take('a1', 't1', 1),
      take('a2', 't1', 2),
      take('b1', 't2', 1),
      take('b2', 't2', 2),
      take('b3', 't2', 2, 3),
    ]);
    const round = takesOfRound(find(s, 'a2'), [s.clips, s.on('t2')], 120);
    expect(round.map((c) => c.place.clip.id)).toEqual(['b2']);
    const { line } = duplicateClip(find(s, 'a2'), s.engine, s.ids);
    expect(line).not.toContain('rec:');
    expect(recOf(A)).toBe('aaaaaaaa');
  });

  it('keeps ids short enough, and the same each time', () => {
    const id = clipIdOrHash('x'.repeat(32), '-p123456');
    expect(id).toMatch(/^[\w-]{1,32}$/);
    expect(id).toBe(clipIdOrHash('x'.repeat(32), '-p123456'));
  });
});

describe('many choices in a row', () => {
  // A fixed sequence of numbers (mulberry32).
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const FRAMES = 700001;

  it.each([1, 2, 3, 4, 5, 6])('leave no gap and no overlap (%i)', (seed) => {
    const next = numbers(seed);
    const [tempo, rate] = [
      [97, 44100],
      [120, 48000],
      [133.3, 44100],
    ][seed % 3];
    const files = [A, B, C];
    let s = song(
      files.map(
        (blob, i) =>
          `{x_clip: t${i} | t1 | ${blob} | bar: 1.1 | in: ${i * 777} | len: ${FRAMES} | rate: ${rate}${seed % 2 && i === 1 ? ' | reverse: 1' : ''}${i < 2 ? ' | mute: 1' : ''}}`,
      ),
      tempo,
    );
    const end = s.clips[0].ticks;
    const slack = (3 / rate) * (tempo / 60) * 960;
    for (let step = 0; step < 60; step++) {
      const { takes } = takesOf(s.clips, tempo);
      expect(takes.map((c) => c.place.clip.id)).toEqual(['t0', 't1', 't2']);
      const sounding = (r: Read): ArrangeClip[] =>
        r.clips
          .filter((c) => !c.place.clip.mute)
          .sort((x, y) => x.tick - y.tick);
      const [x, y] = [next() * end, next() * end]
        .map(Math.round)
        .sort((p, q) => p - q);
      const list = sounding(s);
      if (next() < 0.3 && list.length > 1) {
        const i = Math.floor(next() * (list.length - 1));
        s = done(
          s,
          moveBoundary(s.clips, list[i], list[i + 1], x, s.engine, s.ids),
        );
      } else {
        const take = takes[Math.floor(next() * 3)];
        s = done(s, chooseRange(s.clips, take, s.engine, s.ids, x, y));
        const { pieces } = takesOf(s.clips, tempo);
        if (y - x > 40)
          for (const at of [x + 8, (x + y) / 2, y - 8]) {
            const on = sounding(s).filter(
              (c) => c.tick <= at && at < c.tick + c.ticks,
            );
            expect(on.map((c) => (pieces.get(c) ?? c).place.clip.id)).toEqual([
              take.place.clip.id,
            ]);
          }
      }
      let at = 0;
      for (const c of sounding(s)) {
        expect(Math.abs(c.tick - at)).toBeLessThanOrEqual(slack);
        at = c.tick + c.ticks;
      }
      expect(Math.abs(at - end)).toBeLessThanOrEqual(slack);
    }
  });
});
