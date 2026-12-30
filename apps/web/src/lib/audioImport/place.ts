/**
 * Where imported files go in the song (D12, docs/import-design.md §3):
 * pure. One file on an audio track's row goes there; everything else gets a
 * new track per file, all beginning at the same place.
 */
import { parseSong } from '../parseSong';
import type { Song } from '../song';
import { songToEngine, type EngineSong } from '../engine/songParts';
import { atOfPlace, placeOfTick, tickOf } from '../engine/timeline';
import {
  addTrackLine,
  cleanTrackName,
  clipLine,
  formatAt,
  formatBarBeat,
  formatDb,
  isClipTrack,
  MIDI_NAME,
  newTrackNumber,
  trackLine,
  type BarBeat,
} from '../timeline';
import type { ImportInfo } from './audioImport';

/** The engine's audio tracks and clips a song (engine/src/mix.rs). */
export const MAX_AUDIO_TRACKS = 24;
export const MAX_SONG_CLIPS = 256;
/** How wide a file is drawn while its length is not known. */
export const GHOST_BARS = 8;

const byName = new Intl.Collator('ja', { numeric: true });

/** In the order of their names (「2」 before 「10」). */
export function sortByName<T extends { name: string }>(files: readonly T[]) {
  return [...files].sort((a, b) => byName.compare(a.name, b.name));
}

/** "ギター ソロ.wav" → "ギター ソロ" as a track line keeps it. */
export function trackNameOf(file: string, unnamed: string): string {
  return cleanTrackName(file.replace(/\.[^.]*$/, '')) || unnamed;
}

/** The new tracks' names: one that is taken gets a number (「ギター (2)」). */
export function newTrackNames(
  files: readonly string[],
  taken: readonly string[],
  unnamed: string,
): string[] {
  const used = new Set(taken);
  return files.map((file) => {
    const base = trackNameOf(file, unnamed);
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

function audioTracks(song: Song) {
  return (song.timeline?.tracks ?? []).filter(
    (t) => !t.duplicate && t.kind === 'audio',
  );
}

export type ImportLimit = {
  kind: 'tracks' | 'clips';
  /** How many more fit. */
  left: number;
  wanted: number;
};

/** Why so many files do not fit in the song; null = they do. */
export function importLimit(
  song: Song,
  newTracks: number,
  newClips: number,
): ImportLimit | null {
  // MIDI tracks take the same channels, their clips no room (D11).
  const all = (song.timeline?.tracks ?? []).filter((t) => !t.duplicate);
  const tracks = Math.max(0, MAX_AUDIO_TRACKS - all.filter(isClipTrack).length);
  if (newTracks > tracks)
    return { kind: 'tracks', left: tracks, wanted: newTracks };
  // Muted by its line = not loaded (#303).
  const loaded = (song.timeline?.clips ?? []).filter(
    (c) => !c.duplicate && !c.mute && !MIDI_NAME.test(c.blob),
  ).length;
  const clips = Math.max(0, MAX_SONG_CLIPS - loaded);
  if (newClips > clips) return { kind: 'clips', left: clips, wanted: newClips };
  return null;
}

/** The start of the bar nearest `tick`. */
export function snapBar(song: EngineSong, tick: number): number {
  const { bar } = placeOfTick(song, Math.max(0, tick));
  const start = tickOf(song, { bar, beat: 1 });
  const next = tickOf(song, { bar: bar + 1, beat: 1 });
  return tick - start < next - tick ? start : next;
}

export interface PlacedImport {
  name: string;
  info: ImportInfo;
  blob: string;
  /** The audio track dropped on; null, or one that is gone = a new track. */
  track: string | null;
}

/**
 * `text` with a clip per file at `place` and the new tracks they need: one
 * edit. A limit when they do not fit (the song changed meanwhile), null when
 * the lines would not be read (a section left open at the end).
 */
export function addImports(
  text: string,
  files: readonly PlacedImport[],
  place: BarBeat,
  unnamed: string,
): string | ImportLimit | null {
  const song = parseSong(text);
  const audio = audioTracks(song);
  const onto = files.map(({ track }) =>
    audio.some((t) => t.id === track) ? track : null,
  );
  const fresh = files.filter((_, i) => onto[i] === null);
  const limit = importLimit(song, fresh.length, files.length);
  if (limit) return limit;

  const names = newTrackNames(
    fresh.map((f) => f.name),
    (song.timeline?.tracks ?? []).map((t) => t.name),
    unnamed,
  );
  let next = text;
  const ids = onto.map((track) => {
    if (track !== null) return track;
    const timeline = parseSong(next).timeline;
    const id = `a${newTrackNumber(timeline?.tracks ?? [])}`;
    const line = trackLine({ id, name: names.shift()!, kind: 'audio' });
    next = addTrackLine(next, timeline, line);
    return id;
  });

  const at = atOfPlace(songToEngine(song), place);
  const taken = new Set((song.timeline?.clips ?? []).map((c) => c.id));
  let n = 1;
  const clips = files.map(({ info, blob }, i) => {
    while (taken.has(`clip-${n}`)) n++;
    return clipLine({
      id: `clip-${n++}`,
      track: ids[i],
      blob,
      fields: [
        ['at', at ? formatAt(at) : ''],
        ['bar', formatBarBeat(place)],
        ['in', '0'],
        ['len', String(info.frames)],
        ['rate', String(info.rate)],
        ['gain', formatDb(info.gain) === '0' ? '' : formatDb(info.gain)],
      ],
    });
  });
  // A song saved with CRLF keeps its line ends.
  const eol = next.includes('\r\n') ? '\r\n' : '\n';
  const lines = next.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  lines.push(...clips, '');
  const out = lines.join(eol);
  const read = parseSong(out).timeline?.clips.length ?? 0;
  const had = song.timeline?.clips.length ?? 0;
  return read === had + files.length ? out : null;
}
