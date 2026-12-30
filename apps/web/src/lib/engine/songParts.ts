/**
 * A song as the engine plays it (D5-2, #231; docs/roadmap.md §0.4): every
 * part of the score as note events for the engine's built-in synth, plus a
 * chord part (and a bass from the chords when the song has no bass part)
 * from the chart. Pure: `songToEngine` only reads the song; `loadSong`
 * sends the result.
 *
 * - Order and length: the viewer's sections (`buildViewerSections`), so
 *   bar N here is bar N in the viewer. A section with no part has the
 *   chart's estimated bars (`estimateChartBars`).
 * - Ticks: 960 a quarter from bar 1 (the app's 16 × 60); a tuplet's notes
 *   last their real length.
 * - A melody part plays as `lead`, or `bass` / `chords` when its name says
 *   so (`instrumentFor`). Drums play their GM keys; ghost notes softer,
 *   accents louder. A section whose drums shuffle swings every part there
 *   (alphaTab's triplet feel is per bar too).
 * - Chords, per section: a dash line's own timing (`[C]----|`), else the
 *   chords written on a melody part's notes, else the chart's chords put on
 *   a melody part's notes by their lyrics (`copyChordsFromChart`, as the
 *   melody editor's 「コード譜からコードを写す」), else the viewer's
 *   estimate (one chord a bar, a line without chords one bar) stretched
 *   over the section's bars. Chords are struck again every bar; one the
 *   reader does not know (`chordTones`) is silent.
 * - A section that cannot be read (read-only text) is silent for that part
 *   and listed in `skipped`; so is a part the viewer cannot read at all
 *   (`section` '').
 */
import type { EngineChain } from './inserts';
import type { EngineMidiTrack } from './midiTracks';
import type { EngineMix } from './mix';
import { DEFAULT_TEMPO, estimateChartBars } from '../autoScroll';
import { isDashLine, meterOf, parseDashLine } from '../dashChart';
import type { DrumEvent, Shuffle } from '../drum';
import { drumKitEntry } from '../drumKit';
import { readDrumSection } from '../drumPart';
import {
  melodyTimeSignature,
  WHOLE_TICKS,
  type MelodyEvent,
  type TimeSig,
} from '../melody';
import { chartChords, copyChordsFromChart } from '../melodyChords';
import { preambleOverrides, readSection } from '../melodyPart';
import { parsePitch, pitchToMidi } from '../pitch';
import { isDrumPart, isRawLine, type ChartSection, type Song } from '../song';
import { atoms, type Timed } from '../tuplet';
import {
  buildViewerSections,
  songTimeSig,
  type BarInfo,
} from '../viewerSections';
import { bassKey, chordKeys, chordTones } from './chordTones';
import type { EngineCommands } from './engine';
import type { EngineClip } from './timeline';

export const TICKS_PER_QUARTER = 960;
/** Engine ticks per app tick (whole = 64 there). */
const SCALE = (TICKS_PER_QUARTER * 4) / WHOLE_TICKS;

export type EngineInstrument = 'drums' | 'bass' | 'chords' | 'lead';

/** `[tick, ticks, key, velocity]`. */
export type EngineNote = [number, number, number, number];

export interface EnginePart {
  /** The part's id for `part.set` (unique in the song). */
  id: string;
  /**
   * `part`: a part of the score (`name` = its name); `chords`: the chart's
   * chords; `chordBass`: a bass from the chords (the song has no bass).
   */
  source: 'part' | 'chords' | 'chordBass';
  name: string;
  instrument: EngineInstrument;
  notes: EngineNote[];
}

export interface EngineSong {
  /** Quarter notes per minute (`{tempo}`, else 100). */
  tempo: number;
  /** The song's time signature's numerator (the click's beats). */
  beatsPerBar: number;
  bars: number;
  /** Where the song ends, in ticks. */
  endTick: number;
  /** Every bar's time signature, bar 1 first (the timeline's places, #242). */
  barSizes: BarInfo[];
  parts: EnginePart[];
  /**
   * The viewer's sections in order (D5-3: the session panel's section
   * chips and their seek): label ('' = none), first bar (1-based), bars,
   * and the tick they start at.
   */
  sections: EngineSection[];
  /** Sections a part could not be read in (silent there). */
  skipped: { part: string; section: string; reason: string }[];
  /**
   * The audio clips that play (D6-2; `lib/engine/timeline.ts`
   * `engineClips`), added by the reader that has the song; none = no clips.
   */
  clips?: EngineClip[];
  /** The MIDI tracks (D11; `lib/engine/midiTracks.ts`), added with `clips`. */
  midi?: EngineMidiTrack[];
  /** The audio and MIDI tracks' ids (added with `clips`; their M / S, D6-3). */
  trackIds?: string[];
  /** The song's mix (D7-1; `lib/engine/mix.ts` `engineMix`), added with `clips`. */
  mix?: EngineMix;
  /** The song's inserts (D7-3; `lib/engine/inserts.ts` `engineInserts`), added with `clips`. */
  inserts?: EngineChain[];
}

export interface EngineSection {
  label: string;
  firstBar: number;
  bars: number;
  startTick: number;
}

export const CHORDS_PART_ID = 'chart:chords';
export const CHORD_BASS_PART_ID = 'chart:bass';

/** The instrument a melody part plays as, from its name. */
export function instrumentFor(name: string): EngineInstrument {
  if (/ベース|bass/i.test(name)) return 'bass';
  if (/ピアノ|キーボード|ギター|コード|piano|keys|guitar|chord/i.test(name))
    return 'chords';
  return 'lead';
}

function barTicksOf(bar: BarInfo): number {
  return Math.round((bar.num * TICKS_PER_QUARTER * 4) / bar.den);
}

/** Each event's start and real length in engine ticks from the section's start. */
function timings(events: readonly Timed[]): { start: number; ticks: number }[] {
  const out: { start: number; ticks: number }[] = [];
  let pos = 0;
  for (const a of atoms(events)) {
    if (a.kind === 'single') {
      out[a.index] = { start: pos, ticks: a.ticks * SCALE };
      pos += a.ticks * SCALE;
    } else {
      const slot = (a.group.span * SCALE) / a.group.n;
      for (let i = a.group.start; i < a.group.end; i++) {
        out[i] = { start: pos, ticks: slot };
        pos += slot;
      }
    }
  }
  return out;
}

/** A tick moved by the shuffle (off-beat eighths / sixteenths come late). */
function swing(tick: number, shuffle: Shuffle): number {
  if (shuffle === 'none') return tick;
  const unit = shuffle === '8' ? TICKS_PER_QUARTER : TICKS_PER_QUARTER / 2;
  const at = tick % unit;
  if (Math.abs(at - unit / 2) < 1e-6) return tick - at + (unit * 2) / 3;
  return tick;
}

function drumVelocity(hit: DrumEvent['hits'][number]): number {
  if (hit.ghost) return 40;
  if (hit.accent === 'heavy') return 127;
  if (hit.accent === 'normal') return 115;
  return 90;
}

interface ChordAt {
  tick: number;
  chord: string;
}

/**
 * The chord changes of a chart section from its lines alone. Dash lines
 * are timed; other lines give one chord a bar (a line without chords one
 * bar), and those bars are stretched over the section's `bars` when there
 * are not as many.
 */
function chartChanges(
  chart: ChartSection,
  bars: BarInfo[],
  barStarts: number[],
  time: string | undefined,
): { changes: ChordAt[]; timed: boolean } {
  const meter = meterOf(time);
  const sixteenth = TICKS_PER_QUARTER / 4;
  // Each change as (bar of the line reading, sixteenths into it).
  const marks: { bar: number; at: number; chord: string }[] = [];
  let bar = 0;
  let timed = false;
  for (const line of chart.lines) {
    if (isRawLine(line) || line.segments.length === 0) continue;
    if (isDashLine(line)) {
      timed = true;
      for (const b of parseDashLine(line, meter).bars) {
        for (const c of b.chords)
          marks.push({ bar, at: c.start, chord: c.chord });
        bar++;
      }
      continue;
    }
    const chords = line.segments.flatMap((s) =>
      s.chord === undefined ? [] : [s.chord],
    );
    if (chords.length === 0) bar++;
    for (const chord of chords) marks.push({ bar: bar++, at: 0, chord });
  }
  const read = bar;
  const stretch = !timed && read > 0 && bars.length > 0 && read !== bars.length;
  const changes = marks.flatMap((m) => {
    const b = stretch ? Math.floor((m.bar * bars.length) / read) : m.bar;
    if (b >= barStarts.length) return [];
    return [{ tick: barStarts[b] + m.at * sixteenth, chord: m.chord }];
  });
  // Stretched, two chords can land on one bar: the later one plays.
  const byTick = new Map(changes.map((c) => [c.tick, c]));
  return { changes: [...byTick.values()], timed };
}

/** The song as parts for the engine. */
export function songToEngine(song: Song): EngineSong {
  const { sections, errors } = buildViewerSections(song);
  const songBar = songTimeSig(song.meta);
  const songTs = melodyTimeSignature(song.meta.time);
  const tempo = song.meta.tempo ?? DEFAULT_TEMPO;
  // A part the viewer cannot read at all is silent everywhere.
  const skipped: EngineSong['skipped'] = errors.map((e) => ({
    part: e.part,
    section: '',
    reason: e.message,
  }));

  // Each part's own time signature (its `\ts`, else the song's).
  const partTs = new Map<string, TimeSig>();
  for (const p of song.parts) {
    const o = preambleOverrides(p.body);
    partTs.set(p.name, 'ts' in o && o.ts ? o.ts : songTs);
  }

  const used = new Set<string>();
  const parts: EnginePart[] = song.parts.map((p) => {
    let id = p.name || 'part';
    for (let n = 2; used.has(id); n++) id = `${p.name || 'part'} ${n}`;
    used.add(id);
    return {
      id,
      source: 'part',
      name: p.name,
      instrument: isDrumPart(p) ? 'drums' : instrumentFor(p.name),
      notes: [],
    };
  });
  const chords: EngineNote[] = [];
  const chordBass: EngineNote[] = [];
  const sectionList: EngineSection[] = [];
  const barSizes: BarInfo[] = [];

  let sectionTick = 0;
  let barCount = 0;
  for (const section of sections) {
    const bars =
      section.bars.length > 0
        ? section.bars
        : estimateChartBars(section.chart, songBar);
    const length = bars.reduce((sum, b) => sum + barTicksOf(b), 0);
    barSizes.push(...bars);
    sectionList.push({
      label: section.label,
      firstBar: barCount + 1,
      bars: bars.length,
      startTick: sectionTick,
    });
    const barStarts: number[] = [];
    bars.reduce((at, b) => {
      barStarts.push(at);
      return at + barTicksOf(b);
    }, 0);

    // The shuffle of the section's drums (the first part that has one).
    let shuffle: Shuffle = 'none';
    const drumReads = new Map<number, DrumEvent[]>();
    song.parts.forEach((p, i) => {
      if (!isDrumPart(p) || !section.label) return;
      const read = readDrumSection(p.body, section.label, partTs.get(p.name)!);
      if (read.status === 'ok' || read.status === 'barMismatch') {
        drumReads.set(i, read.events);
        if (shuffle === 'none') shuffle = read.shuffle;
      } else if (read.status === 'readonly') {
        skipped.push({
          part: p.name,
          section: section.label,
          reason: read.reason,
        });
      }
    });

    const timingsOrSkip = (
      events: readonly Timed[],
      part: string,
      label: string,
    ): { start: number; ticks: number }[] | null => {
      try {
        return timings(events);
      } catch (e) {
        skipped.push({ part, section: label, reason: String(e) });
        return null;
      }
    };

    let melodyChords: ChordAt[] = [];
    let alignedChords: ChordAt[] = [];
    const chart = section.label ? chartChords(song, section.label) : null;
    song.parts.forEach((p, i) => {
      const part = parts[i];
      if (isDrumPart(p)) {
        const events = drumReads.get(i);
        if (!events) return;
        const times = timingsOrSkip(events, p.name, section.label);
        if (!times) return;
        events.forEach((ev, j) => {
          const { start, ticks } = times[j];
          if (start >= length) return;
          for (const hit of ev.hits) {
            part.notes.push([
              Math.round(sectionTick + swing(start, shuffle)),
              Math.max(1, Math.round(ticks)),
              drumKitEntry(hit.inst).midi,
              drumVelocity(hit),
            ]);
          }
        });
        return;
      }
      if (!section.label) return;
      const read = readSection(p.body, section.label, partTs.get(p.name)!);
      if (read.status === 'readonly') {
        skipped.push({
          part: p.name,
          section: section.label,
          reason: read.reason,
        });
        return;
      }
      if (read.status === 'missing') return;
      const events: MelodyEvent[] = read.events;
      const times = timingsOrSkip(events, p.name, section.label);
      if (!times) return;
      const changes: ChordAt[] = [];
      events.forEach((ev, j) => {
        const { start, ticks } = times[j];
        if (start >= length) return;
        if (ev.chord) changes.push({ tick: start, chord: ev.chord });
        const pitch =
          ev.kind === 'note' && ev.pitch ? parsePitch(ev.pitch) : null;
        if (!pitch) return;
        const at = swing(start, shuffle);
        part.notes.push([
          Math.round(sectionTick + at),
          Math.max(1, Math.round(Math.min(ticks, length - start))),
          pitchToMidi(pitch),
          90,
        ]);
      });
      if (melodyChords.length === 0) melodyChords = changes;
      // The chart's chords put on this part's notes by their lyrics.
      if (
        changes.length === 0 &&
        alignedChords.length === 0 &&
        chart &&
        chart.chords.length > 0
      ) {
        const copied = copyChordsFromChart(events, chart, 'overwrite');
        if (copied.copied * 2 >= chart.chords.length) {
          alignedChords = copied.events.flatMap((ev, j) =>
            ev.chord && times[j].start < length
              ? [{ tick: times[j].start, chord: ev.chord }]
              : [],
          );
        }
      }
    });

    // The section's chords.
    const fromChart = section.chart
      ? chartChanges(section.chart, bars, barStarts, song.meta.time)
      : { changes: [], timed: false };
    const changes = fromChart.timed
      ? fromChart.changes
      : melodyChords.length > 0
        ? melodyChords
        : alignedChords.length > 0
          ? alignedChords
          : fromChart.changes;
    const inSection = changes.filter((c) => c.tick < length);
    inSection.forEach((c, k) => {
      const end = Math.min(inSection[k + 1]?.tick ?? length, length);
      const tones = chordTones(c.chord);
      if (!tones || end <= c.tick) return;
      // Struck again on every bar line inside the chord.
      const strikes = [
        c.tick,
        ...barStarts.filter((b) => b > c.tick && b < end),
      ];
      strikes.forEach((s, n) => {
        const until = strikes[n + 1] ?? end;
        // A chord taken from a tuplet note starts on a fractional tick: the
        // engine reads whole ticks only, so both ends are rounded.
        const at = Math.round(sectionTick + s);
        const stop = Math.round(sectionTick + until);
        for (const key of chordKeys(tones)) {
          chords.push([at, Math.max(1, stop - at), key, 80]);
        }
        // The bass: the chord's bass note on every beat.
        for (let b = s; b < until; b += TICKS_PER_QUARTER) {
          const from = Math.round(sectionTick + b);
          const to = Math.round(
            sectionTick + Math.min(b + TICKS_PER_QUARTER, until),
          );
          chordBass.push([
            from,
            Math.max(1, to - from - 40),
            bassKey(tones),
            95,
          ]);
        }
      });
    });

    sectionTick += length;
    barCount += bars.length;
  }

  if (chords.length > 0) {
    parts.push({
      id: CHORDS_PART_ID,
      source: 'chords',
      name: '',
      instrument: 'chords',
      notes: chords,
    });
    if (!parts.some((p) => p.instrument === 'bass')) {
      parts.push({
        id: CHORD_BASS_PART_ID,
        source: 'chordBass',
        name: '',
        instrument: 'bass',
        notes: chordBass,
      });
    }
  }
  for (const p of parts) p.notes.sort((a, b) => a[0] - b[0]);

  return {
    tempo,
    beatsPerBar: songBar.num,
    bars: barCount,
    endTick: sectionTick,
    parts,
    sections: sectionList,
    barSizes,
    skipped,
  };
}

/** What the engine was sent of each part, by id (as JSON; '' = send again). */
export type SentParts = Map<string, string>;

/** The song's tempo as the engine takes it. */
export function tempoParams(song: Pick<EngineSong, 'tempo' | 'beatsPerBar'>): {
  bpm: number;
  beatsPerBar: number;
} {
  return {
    bpm: Math.min(400, Math.max(20, song.tempo)),
    beatsPerBar: Math.min(16, Math.max(1, song.beatsPerBar)),
  };
}

/**
 * Sends the parts that changed since `sent` (which it keeps up to date) to
 * project `project` (which must have been `project.set`) and removes the
 * ones gone. A part sent again has its sounding notes cut, so one that
 * reads the same is left alone.
 */
export async function loadParts(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  parts: readonly EnginePart[],
  sent: SentParts,
): Promise<void> {
  const ids = new Set(parts.map((p) => p.id));
  for (const id of [...sent.keys()]) {
    if (ids.has(id)) continue;
    sent.set(id, '');
    await engine.call('part.remove', { project, id });
    sent.delete(id);
  }
  for (const p of parts) {
    const params = {
      project,
      id: p.id,
      instrument: p.instrument,
      notes: p.notes,
    };
    const json = JSON.stringify(params);
    if (sent.get(p.id) === json) continue;
    sent.set(p.id, '');
    await engine.call('part.set', params);
    sent.set(p.id, json);
  }
}

/** The song that plays: the transport's tempo, then its parts. */
export async function loadSong(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  song: EngineSong,
  sent: SentParts,
): Promise<void> {
  await engine.call('transport.tempo', tempoParams(song));
  await loadParts(engine, project, song.parts, sent);
}
