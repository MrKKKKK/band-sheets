/**
 * Comping (D17, #338; docs/punch-comping-design.md §5, §6): which take is
 * heard where. A take stays a whole, muted line; what is heard of it are
 * clips cut from it (「切り出し」, here pieces), ordinary clip lines again. Nothing
 * says which take a piece is of: it is the muted clip whose file it plays at
 * the same place. Pure; each edit gives what ONE text edit does to the lines
 * (`replaceLineGroups`).
 */
import { framesToTicks, ticksToFrames, type ArrangeClip } from './arrange';
import { clipIdOrHash, placeFieldsAt } from './clipEdit';
import type { EngineSong } from './engine/songParts';
import { formatFade, setClipFields, type ClipFade } from './timeline';

/** What becomes of a line: these in its place (none = it goes). */
export type LineGroup = readonly [line: string, next: readonly string[]];

/** Frames of rounding between places that are meant to be the same; ticks (MIDI) are exact. */
const slackOf = (c: ArrangeClip) => (c.midi ? 0 : 2);
/** What a cut leaves that is shorter goes too. */
const SHORTEST_SEC = 0.01;

/** Part of a take that is heard. `a` / `b` count frames from where the take begins to sound. */
interface Region {
  take: ArrangeClip;
  /** The line it is written from: its own, or for a new one the one it is like. */
  clip: ArrangeClip;
  /** It is a line already (not the take itself, heard whole). */
  piece: boolean;
  from: number;
  a: number;
  b: number;
  fadeIn?: ClipFade;
  fadeOut?: ClipFade;
}

const lenOf = (c: ArrangeClip) => c.place.clip.len ?? 0;
const inOf = (c: ArrangeClip) => c.place.clip.in ?? 0;
const reversed = (c: ArrangeClip) => Boolean(c.place.clip.reverse) && !c.midi;
const muted = (c: ArrangeClip) => c.place.clip.mute;
const lineOf = (c: ArrangeClip) => c.place.clip.line;
const idOf = (c: ArrangeClip) => c.place.clip.id;
const endOf = (c: ArrangeClip) => c.tick + c.ticks;

const toTicks = (c: ArrangeClip, frames: number, tempo: number) =>
  c.midi ? frames : framesToTicks(frames, c.rate, tempo);
const toFrames = (c: ArrangeClip, ticks: number, tempo: number) =>
  c.midi ? Math.round(ticks) : ticksToFrames(ticks, c.rate, tempo);
const shortestOf = (c: ArrangeClip) =>
  Math.max(1, Math.ceil(c.rate * SHORTEST_SEC));

/** How far into what is heard of `take` the clip `c` of its file begins. */
function offsetIn(c: ArrangeClip, take: ArrangeClip): number {
  return reversed(c)
    ? inOf(take) + lenOf(take) - (inOf(c) + lenOf(c))
    : inOf(c) - inOf(take);
}

/** `c` plays a part (or all) of `take`, where the take has it. */
function within(c: ArrangeClip, take: ArrangeClip, tempo: number): boolean {
  const x = c.place.clip;
  const y = take.place.clip;
  if (
    x.blob !== y.blob ||
    x.track !== y.track ||
    c.midi !== take.midi ||
    reversed(c) !== reversed(take)
  )
    return false;
  const a = offsetIn(c, take);
  const slack = slackOf(c);
  if (a < -slack || a + lenOf(c) > lenOf(take) + slack) return false;
  const off = take.tick + toTicks(take, a, tempo) - c.tick;
  return Math.abs(off) <= (c.midi ? 0 : toTicks(c, slack, tempo) + 1);
}

/** The takes of a track, and which one each piece is cut from. */
export interface Takes {
  /** In the text's order: the oldest first. */
  takes: ArrangeClip[];
  /** Heard clips cut from a take, with it. */
  pieces: ReadonlyMap<ArrangeClip, ArrangeClip>;
  /**
   * Muted clips that are only part of a muted take: an app from before D17
   * mutes a piece it records over. Not shown; gone with their take.
   */
  hidden: ReadonlyMap<ArrangeClip, ArrangeClip>;
}

/** `clips` = one track's (`ArrangeTrack.clips`). */
export function takesOf(clips: readonly ArrangeClip[], tempo: number): Takes {
  const lying = clips.filter(muted);
  const pieces = new Map<ArrangeClip, ArrangeClip>();
  const hidden = new Map<ArrangeClip, ArrangeClip>();
  // The longest first, then the text's order: what holds others comes before.
  const whole: ArrangeClip[] = [];
  for (const c of [...lying].sort((x, y) => lenOf(y) - lenOf(x))) {
    const take = whole.find((w) => within(c, w, tempo));
    if (take) hidden.set(c, take);
    else whole.push(c);
  }
  for (const c of clips) {
    if (muted(c)) continue;
    const take = whole.find((w) => within(c, w, tempo));
    if (take) pieces.set(c, take);
  }
  return {
    takes: clips.filter((c) => !pieces.has(c) && !hidden.has(c)),
    pieces,
    hidden,
  };
}

/** The takes in rows: one that overlaps none of a row goes into it. */
export function takeLanes(takes: readonly ArrangeClip[]): ArrangeClip[][] {
  const lanes: ArrangeClip[][] = [];
  for (const c of takes) {
    const free = lanes.find((lane) =>
      lane.every((x) => endOf(x) <= c.tick + 1 || endOf(c) <= x.tick + 1),
    );
    if (free) free.push(c);
    else lanes.push([c]);
  }
  return lanes;
}

/** What is heard of each take of the track now. */
function regionsOf(clips: readonly ArrangeClip[], takes: Takes): Region[] {
  return clips
    .filter((c) => !muted(c))
    .map((c) => {
      const take = takes.pieces.get(c);
      const a = take ? offsetIn(c, take) : 0;
      const { fadeIn, fadeOut } = c.place.clip;
      return {
        take: take ?? c,
        clip: c,
        piece: take !== undefined,
        from: c.tick,
        a,
        b: a + lenOf(c),
        fadeIn,
        fadeOut,
      };
    });
}

/** What stays of `r` outside `from`…`to`. */
function cut(r: Region, from: number, to: number, tempo: number): Region[] {
  const { take } = r;
  const end = r.from + toTicks(take, r.b - r.a, tempo);
  const slack = toTicks(take, slackOf(take), tempo);
  if (to <= from || end <= from + slack || r.from >= to - slack) return [r];
  const at = (tick: number) => toFrames(take, tick - take.tick, tempo);
  const left = { ...r, b: Math.min(r.b, at(from)), fadeOut: undefined };
  const right = {
    ...r,
    from: to,
    a: Math.max(r.a, at(to)),
    fadeIn: undefined,
  };
  const keep = [left, right].filter((x) => x.b - x.a >= shortestOf(take));
  // One line goes on as one of the two; the other is a new one like it.
  return keep.map((x, i) => (i > 0 ? { ...x, piece: false } : x));
}

const sameFade = (x: ClipFade | undefined, y: ClipFade | undefined) =>
  (x && formatFade(x)) === (y && formatFade(y));
const gainOf = (r: Region) => r.clip.place.clip.gain ?? 0;

/** Pieces of one take that go on from one another as one. */
function joined(regions: readonly Region[]): Region[] {
  const out: Region[] = [];
  for (const y of [...regions].sort((p, q) => p.a - q.a)) {
    const x = out.at(-1);
    const one =
      x &&
      Math.abs(x.b - y.a) <= slackOf(y.take) &&
      !x.fadeOut &&
      !y.fadeIn &&
      gainOf(x) === gainOf(y);
    if (!one) {
      out.push(y);
      continue;
    }
    // The one that has a line keeps it.
    const line = x.piece || !y.piece ? x : y;
    out[out.length - 1] = {
      ...line,
      from: x.from,
      a: x.a,
      b: y.b,
      fadeIn: x.fadeIn,
      fadeOut: y.fadeOut,
    };
  }
  return out;
}

/** The id of the piece of `take` that begins at `tick`: the same on every device. */
function pieceId(take: string, tick: number, taken: Set<string>): string {
  for (let n = 1; ; n++) {
    const id = clipIdOrHash(take, `-p${tick}${n > 1 ? `-${n}` : ''}`);
    if (taken.has(id)) continue;
    taken.add(id);
    return id;
  }
}

/** A part `a`…`b` of what is heard of `take`, as `in` / `len`. */
function rangeOf(take: ArrangeClip, a: number, b: number) {
  const first = reversed(take) ? inOf(take) + lenOf(take) - b : inOf(take) + a;
  return { in: String(Math.max(0, first)), len: String(b - a) };
}

function fadeFields(r: Region): Record<string, string | undefined> {
  // A MIDI line keeps what it says.
  if (r.take.midi) return {};
  const fit = (fade: ClipFade | undefined) =>
    fade && formatFade({ ...fade, frames: Math.min(fade.frames, r.b - r.a) });
  return { fadein: fit(r.fadeIn), fadeout: fit(r.fadeOut) };
}

/** What is heard goes from `before` to `after`: the lines that change. */
function write(
  before: readonly Region[],
  after: readonly Region[],
  song: EngineSong,
  ids: ReadonlySet<string>,
): LineGroup[] {
  const groups = new Map<string, string[]>();
  const taken = new Set(ids);
  const stays = new Set(after.filter((r) => r.piece).map((r) => r.clip));
  const gone = before.filter((r) => r.piece && !stays.has(r.clip));
  for (const { clip } of gone) {
    groups.set(lineOf(clip), []);
    taken.delete(idOf(clip));
  }
  const places = (tick: number) => placeFieldsAt(song, tick);
  for (const take of new Set([...before, ...after].map((r) => r.take))) {
    const was = before.filter((r) => r.take === take);
    const own = after.filter((r) => r.take === take).sort((x, y) => x.a - y.a);
    const clip = take.place.clip;
    const len = lenOf(take);
    // A boundary may have gone past the take's line, where its file goes on.
    const a = Math.min(0, ...own.map((r) => r.a));
    const b = Math.max(len, ...own.map((r) => r.b));
    const grown: Record<string, string | undefined> =
      a < 0 || b > len
        ? {
            ...(a < 0 ? places(own[0].from) : {}),
            ...rangeOf(take, a, b),
          }
        : {};
    const [only] = own;
    const whole =
      own.length === 1 &&
      only.a <= a + slackOf(take) &&
      only.b >= b - slackOf(take) &&
      gainOf(only) === (clip.gain ?? 0) &&
      sameFade(only.fadeIn, clip.fadeIn) &&
      sameFade(only.fadeOut, clip.fadeOut);
    if (whole) {
      if (only.piece) groups.set(lineOf(only.clip), []);
      const next = setClipFields(clip, { ...grown, mute: undefined });
      if (clip.mute || a < 0 || b > len) groups.set(clip.line, [next]);
      continue;
    }
    const added: string[] = [];
    for (const r of own) {
      const old = r.piece ? was.find((x) => x.clip === r.clip) : undefined;
      if (
        old &&
        old.from === r.from &&
        old.a === r.a &&
        old.b === r.b &&
        sameFade(old.fadeIn, r.fadeIn) &&
        sameFade(old.fadeOut, r.fadeOut)
      )
        continue;
      const { clip: base } = r.clip.place;
      const fields = {
        ...(old?.from === r.from ? {} : places(r.from)),
        ...rangeOf(take, r.a, r.b),
        ...fadeFields(r),
        mute: undefined,
        rec: undefined,
        pass: undefined,
      };
      if (old) groups.set(base.line, [setClipFields(base, fields)]);
      else
        added.push(
          setClipFields(
            { ...base, id: pieceId(clip.id, r.from, taken) },
            fields,
          ),
        );
    }
    const mutes = !clip.mute || a < 0 || b > len;
    if (mutes || added.length > 0)
      groups.set(clip.line, [
        mutes ? setClipFields(clip, { ...grown, mute: '1' }) : clip.line,
        ...added,
      ]);
  }
  return [...groups];
}

/**
 * `from`…`to` (whole ticks) of the track falls silent: what was recorded
 * there is heard instead. Clips wholly in it are muted (pieces go, their
 * take stays); of the others what lies outside is still heard. `spare` are
 * left as they are.
 */
export function clearRange(
  clips: readonly ArrangeClip[],
  song: EngineSong,
  from: number,
  to: number,
  ids: ReadonlySet<string>,
  spare: (c: ArrangeClip) => boolean = () => false,
): LineGroup[] {
  const before = regionsOf(clips, takesOf(clips, song.tempo));
  const after = before.flatMap((r) =>
    spare(r.clip) ? [r] : cut(r, from, to, song.tempo),
  );
  return write(before, after, song, ids);
}

/**
 * `take` (one of `takesOf`) is heard from `from` to `to` (whole ticks;
 * without them all of it) instead of what was heard on the track there.
 * `clips` = the track's, `ids` = every clip id of the song. Empty = nothing
 * changes.
 */
export function chooseRange(
  clips: readonly ArrangeClip[],
  take: ArrangeClip,
  song: EngineSong,
  ids: ReadonlySet<string>,
  from = take.tick,
  to = Math.floor(endOf(take)),
): LineGroup[] {
  const { tempo } = song;
  const before = regionsOf(clips, takesOf(clips, tempo));
  const len = lenOf(take);
  const at = (tick: number) => toFrames(take, tick - take.tick, tempo);
  const last = Math.floor(endOf(take));
  const inTake = (tick: number) => Math.min(last, Math.max(take.tick, tick));
  let [start, end] = [inTake(from), inTake(to)];
  if (at(end) - at(start) < shortestOf(take)) return [];
  // What would be left of another one is too short to keep: taken over too,
  // or nothing would be heard there.
  const [wantedStart, wantedEnd] = [start, end];
  for (const r of before) {
    if (r.take === take) continue;
    const first = r.from;
    const stop = Math.round(r.from + toTicks(r.take, r.b - r.a, tempo));
    if (stop <= wantedStart || wantedEnd <= first) continue;
    const short =
      toTicks(r.take, shortestOf(r.take), tempo) + (r.take.midi ? 0 : 1);
    if (first < wantedStart && wantedStart < first + short)
      start = Math.min(start, inTake(first));
    if (stop - short < wantedEnd && wantedEnd < stop)
      end = Math.max(end, inTake(stop));
  }
  const a = start === take.tick ? 0 : at(start);
  const others = before
    .filter((r) => r.take !== take)
    .flatMap((r) => cut(r, start, end, tempo));
  // All of it to its last frame, unless another one goes on right behind: that
  // one begins on a whole tick, where this one has to stop.
  const goesOn = others.some((r) => r.from === end);
  const b = end === last && !goesOn ? len : Math.min(len, at(end));
  const own = before.filter((r) => r.take === take).sort((x, y) => x.a - y.a);
  const fresh: Region[] = [];
  const { fadeIn, fadeOut } = take.place.clip;
  /** The part `x`…`y`, which nothing of the take is heard of yet. */
  const fill = (x: number, y: number) => {
    if (y - x <= slackOf(take)) return;
    const tick =
      x === 0
        ? take.tick
        : x === a
          ? start
          : Math.round(take.tick + toTicks(take, x, tempo));
    fresh.push({
      take,
      clip: take,
      piece: false,
      from: tick,
      a: x,
      b: y,
      fadeIn: x === 0 ? fadeIn : undefined,
      fadeOut: y === len ? fadeOut : undefined,
    });
  };
  let next = a;
  for (const r of own) {
    if (r.b <= next) continue;
    if (r.a >= b) break;
    fill(next, Math.min(r.a, b));
    next = r.b;
  }
  fill(next, b);
  return write(before, [...others, ...joined([...own, ...fresh])], song, ids);
}

/**
 * The boundary between two heard clips side by side, moved to `tick`: one
 * gets longer as the other gets shorter. As far as both files go
 * (`framesOf`; unknown = as far as the takes' lines go), past a take's line
 * too, which then grows; a pass of a loop never grows (§4: what its file has
 * next is another place of the song). Empty = it cannot move there.
 */
export function moveBoundary(
  clips: readonly ArrangeClip[],
  left: ArrangeClip,
  right: ArrangeClip,
  tick: number,
  song: EngineSong,
  ids: ReadonlySet<string>,
  framesOf: (blob: string) => number | undefined = () => undefined,
): LineGroup[] {
  const { tempo } = song;
  const before = regionsOf(clips, takesOf(clips, tempo));
  const l = before.find((r) => r.clip === left);
  const r = before.find((x) => x.clip === right);
  if (!l || !r) return [];
  /** How much more of the file there is before and after the take's line. */
  const room = ({ take }: Region): [number, number] => {
    const { clip } = take.place;
    if (clip.pass !== undefined) return [0, 0];
    if (take.midi) return [inOf(take), Infinity];
    const frames = framesOf(clip.blob);
    const rest =
      frames === undefined ? 0 : Math.max(0, frames - inOf(take) - lenOf(take));
    return reversed(take) ? [rest, inOf(take)] : [inOf(take), rest];
  };
  const place = (x: Region, frames: number) =>
    x.take.tick + toTicks(x.take, frames, tempo);
  const least = Math.ceil(
    Math.max(0, place(l, l.a + shortestOf(l.take)), place(r, -room(r)[0])),
  );
  const most = Math.floor(
    Math.min(
      place(r, r.b - shortestOf(r.take)),
      place(l, lenOf(l.take) + room(l)[1]),
    ),
  );
  if (least > most) return [];
  const to = Math.min(most, Math.max(least, Math.round(tick)));
  const at = (x: Region) => toFrames(x.take, to - x.take.tick, tempo);
  const after = before.map((x) =>
    x === l ? { ...l, b: at(l) } : x === r ? { ...r, from: to, a: at(r) } : x,
  );
  return write(before, after, song, ids);
}

/** The take goes with everything cut from it (its file stays). */
export function removeTake(
  clips: readonly ArrangeClip[],
  take: ArrangeClip,
  tempo: number,
): LineGroup[] {
  const { pieces, hidden } = takesOf(clips, tempo);
  return clips
    .filter(
      (c) => c === take || pieces.get(c) === take || hidden.get(c) === take,
    )
    .map((c) => [lineOf(c), []]);
}

/**
 * The takes of other tracks recorded together with `take` (`rec`, over a
 * loop the same pass), at the same place. `tracks` = the clips of each.
 */
export function takesOfRound(
  take: ArrangeClip,
  tracks: readonly (readonly ArrangeClip[])[],
  tempo: number,
): ArrangeClip[] {
  const { rec, pass, track } = take.place.clip;
  if (rec === undefined) return [];
  return tracks.flatMap((clips) =>
    takesOf(clips, tempo).takes.filter(({ tick, place: { clip } }) => {
      if (clip.track === track) return false;
      const same = clip.rec === rec && clip.pass === pass;
      return same && Math.abs(tick - take.tick) <= 1;
    }),
  );
}
