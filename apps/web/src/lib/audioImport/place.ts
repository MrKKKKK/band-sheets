/**
 * Where imported files go in the song (D12, docs/import-design.md §3):
 * pure. One file on an audio track's row goes there; everything else gets a
 * new track per file (a MIDI file: per track in it), all beginning at the
 * same place.
 */
import { parseSong } from '../parseSong';
import type { Song } from '../song';
import { songToEngine, type EngineSong } from '../engine/songParts';
import { guessRole } from '../engine/roles';
import { atOfPlace, placeOfTick, tickOf } from '../engine/timeline';
import {
  addTrackLine,
  cleanTrackName,
  clipLine,
  formatAt,
  formatBarBeat,
  formatDb,
  isClipTrack,
  MIDI_KIND,
  MIDI_NAME,
  newTrackNumber,
  replaceLines,
  setClipFields,
  trackLine,
  type BarBeat,
  type MidiSound,
} from '../timeline';
import type { ImportInfo, MidiFileInfo } from './audioImport';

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
  return apart(
    files.map((file) => trackNameOf(file, unnamed)),
    taken,
  );
}

function apart(names: readonly string[], taken: readonly string[]): string[] {
  const used = new Set(taken);
  return names.map((base) => {
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
    used.add(name);
    return name;
  });
}

/** By its name: what is dragged was not looked into yet. */
export function isMidiFile(name: string): boolean {
  return /\.midi?$/i.test(name);
}

type MidiFileTrack = MidiFileInfo['tracks'][number];

/** General MIDI's instruments, by the first one of each group. */
const PROGRAM_SOUNDS: readonly (readonly [number, MidiSound])[] = [
  [0, 'chords'],
  [32, 'bass'],
  // Strings, choirs.
  [40, 'chords'],
  // Brass, reeds, pipes, synth leads.
  [56, 'lead'],
  // Pads.
  [88, 'chords'],
];

/** The sound a file's track gets: the drums' channel, its name, its instrument. */
export function soundOfTrack(track: MidiFileTrack): MidiSound {
  if (track.drums) return 'drums';
  const role = guessRole(track.name);
  if (role === 'vocal') return 'lead';
  if (role !== 'other') return role;
  const { program } = track;
  if (program === null) return 'chords';
  return PROGRAM_SOUNDS.findLast(([from]) => program >= from)![1];
}

/** Its tracks' names; one without a name is called after the file. */
function midiTrackNames(
  file: string,
  { tracks }: MidiFileInfo,
  unnamed: string,
): string[] {
  const stem = trackNameOf(file, unnamed);
  return tracks.map(
    ({ name }, i) =>
      cleanTrackName(name) || (tracks.length > 1 ? `${stem} ${i + 1}` : stem),
  );
}

/** The tempo the file begins with, and whether it stays; null = it says none. */
export function fileTempo({
  tempos,
}: MidiFileInfo): { bpm: number; changes: boolean } | null {
  return tempos.length === 0
    ? null
    : { bpm: 60e6 / tempos[0][1], changes: tempos.length > 1 };
}

/** The file is not as fast as a song of `tempo` (but for the rounding). */
export function tempoDiffers({ tempos }: MidiFileInfo, tempo: number): boolean {
  return tempos.some(([, us]) => Math.abs(60e6 / us - tempo) > 0.05);
}

/** `end` ticks from `place`, on to the end of the bar. */
function wholeBars(song: EngineSong, place: BarBeat, end: number): number {
  const start = tickOf(song, place);
  const { bar } = placeOfTick(song, start + Math.max(1, end) - 1);
  return tickOf(song, { bar: bar + 1, beat: 1 }) - start;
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

/** Why these files, once read, do not fit; `track` = the audio track dropped on. */
export function limitOf(
  song: Song,
  files: readonly { info: ImportInfo; track: string | null }[],
): ImportLimit | null {
  const audio = files.filter(({ info }) => !info.midi);
  const there = audioTracks(song);
  const fresh = audio.filter((f) => !there.some((t) => t.id === f.track));
  const midi = files.reduce((n, f) => n + (f.info.midi?.tracks.length ?? 0), 0);
  return importLimit(song, fresh.length + midi, audio.length);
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

/** A MIDI clip an import wrote, as its line says. */
export interface PlacedClip {
  id: string;
  /** Its track's name. */
  track: string;
  sound: MidiSound;
  blob: string;
  len: number;
}

/**
 * `text` with a clip per file (a MIDI file: per track in it) at `place` and
 * the new tracks they need: one edit; and the MIDI clips of each file. A
 * limit when they do not fit (the song changed meanwhile), null when the
 * lines would not be read (a section left open at the end).
 */
export function placeImports(
  text: string,
  files: readonly PlacedImport[],
  place: BarBeat,
  unnamed: string,
): { text: string; midi: PlacedClip[][] } | ImportLimit | null {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const limit = limitOf(song, files);
  if (limit) return limit;
  const audio = audioTracks(song);
  const onto = files.map(({ track, info }) =>
    !info.midi && audio.some((t) => t.id === track) ? track : null,
  );
  const names = apart(
    files.flatMap((f, i) =>
      onto[i] !== null
        ? []
        : f.info.midi
          ? midiTrackNames(f.name, f.info.midi, unnamed)
          : [trackNameOf(f.name, unnamed)],
    ),
    (song.timeline?.tracks ?? []).map((t) => t.name),
  );

  let next = text;
  const newTrack = (kind: 'audio' | MidiSound) => {
    const timeline = parseSong(next).timeline;
    const [letter, more] =
      kind === 'audio'
        ? (['a', { kind }] as const)
        : ([
            'm',
            {
              kind: MIDI_KIND,
              sound: kind,
              ...(kind === 'drums' ? { kit: 'gm' } : {}),
            },
          ] as const);
    const id = `${letter}${newTrackNumber(timeline?.tracks ?? [], letter)}`;
    const name = names.shift()!;
    next = addTrackLine(next, timeline, trackLine({ id, name, ...more }));
    return { id, name };
  };

  const at = atOfPlace(engine, place);
  const taken = new Set((song.timeline?.clips ?? []).map((c) => c.id));
  const newId = (kind: 'clip' | 'midi') => {
    let n = 1;
    while (taken.has(`${kind}-${n}`)) n++;
    taken.add(`${kind}-${n}`);
    return `${kind}-${n}`;
  };
  const where: [string, string][] = [
    ['at', at ? formatAt(at) : ''],
    ['bar', formatBarBeat(place)],
    ['in', '0'],
  ];
  const lines: string[] = [];
  const midi = files.map(({ info, blob }, i): PlacedClip[] => {
    if (!info.midi) {
      lines.push(
        clipLine({
          id: newId('clip'),
          track: onto[i] ?? newTrack('audio').id,
          blob,
          fields: [
            ...where,
            ['len', String(info.frames)],
            ['rate', String(info.rate)],
            ['gain', formatDb(info.gain) === '0' ? '' : formatDb(info.gain)],
          ],
        }),
      );
      return [];
    }
    const len = wholeBars(engine, place, info.midi.end);
    return info.midi.tracks.map((track) => {
      const sound = soundOfTrack(track);
      const { id: trackId, name } = newTrack(sound);
      const clip = {
        id: newId('midi'),
        track: trackId,
        blob: track.blob ?? '',
      };
      const fields: [string, string][] = [...where, ['len', String(len)]];
      lines.push(clipLine({ ...clip, fields }));
      return { ...clip, track: name, sound, len };
    });
  });
  // A song saved with CRLF keeps its line ends.
  const eol = next.includes('\r\n') ? '\r\n' : '\n';
  const all = next.split(/\r?\n/);
  if (all.at(-1) === '') all.pop();
  const out = [...all, ...lines, ''].join(eol);
  const read = parseSong(out).timeline?.clips.length ?? 0;
  const had = song.timeline?.clips.length ?? 0;
  return read === had + lines.length ? { text: out, midi } : null;
}

/** `placeImports`' text alone. */
export function addImports(
  ...args: Parameters<typeof placeImports>
): string | ImportLimit | null {
  const out = placeImports(...args);
  return out && 'text' in out ? out.text : out;
}

/**
 * `text` with other files in a MIDI file's clips (its seconds kept, or its
 * beats again) and the clips as they are then; null when one of them is not
 * as it was written any more.
 */
export function replaceMidi(
  text: string,
  clips: readonly PlacedClip[],
  files: readonly { blob: string; end: number }[],
  place: BarBeat,
): { text: string; clips: PlacedClip[] } | null {
  const song = parseSong(text);
  const engine = songToEngine(song);
  const end = Math.max(...files.map((f) => f.end));
  const changes: [string, string][] = [];
  const next: PlacedClip[] = [];
  for (const [i, was] of clips.entries()) {
    const clip = song.timeline?.clips.find(
      (c) => c.id === was.id && !c.duplicate,
    );
    if (clip?.blob !== was.blob || clip.in !== 0 || clip.len !== was.len)
      return null;
    const { blob } = files[i];
    // It may have been moved.
    const len = wholeBars(engine, clip.bar ?? place, end);
    const line = setClipFields({ ...clip, blob }, { len: String(len) });
    changes.push([clip.line, line]);
    next.push({ ...was, blob, len });
  }
  const out = replaceLines(text, changes);
  return out === null ? null : { text: out, clips: next };
}
