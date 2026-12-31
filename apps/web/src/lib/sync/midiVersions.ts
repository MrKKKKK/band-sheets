/**
 * Two versions of one MIDI clip (D11, #340, docs/midi-design.md §7): what
 * the picker draws of them, and 「両方残す」 = the version not chosen kept in
 * the same place as a muted clip of its own. Pure.
 */
import { clipNotes } from '../arrange';
import type { BlobNote } from '../engine/engine';
import { TICKS_PER_QUARTER } from '../engine/songParts';
import { parseTimeSignature } from '../partsToAlphaTex';
import { parseDirective, parseSong } from '../parseSong';
import {
  insertLine,
  MIDI_NAME,
  readClip,
  setClipFields,
  type MidiSound,
  type TimelineClip,
} from '../timeline';
import type { SyncConflict } from './syncTypes';

/** The MIDI clip a line (or a conflict's version) is; null for anything else. */
export function midiClip(text: string): TimelineClip | null {
  const line = text.trim();
  const d = parseDirective(line);
  const clip =
    d?.name === 'x_clip' && d.value !== undefined
      ? readClip(d.value, line)
      : undefined;
  return clip && MIDI_NAME.test(clip.blob) ? clip : null;
}

/** Whether a conflict is about a MIDI clip (else an audio one, or no clip). */
export function isMidiClip(c: SyncConflict): boolean {
  return c.place === 'clip' && c.candidates.some((x) => midiClip(x) !== null);
}

/**
 * The versions of a conflict that is one MIDI clip with different files;
 * null for any other (also when only the place or a setting differs).
 */
export function midiVersions(c: SyncConflict): TimelineClip[] | null {
  if (c.place !== 'clip') return null;
  const clips = c.candidates.map(midiClip);
  if (!clips.every((x) => x !== null)) return null;
  return new Set(clips.map((x) => x.blob)).size > 1 ? clips : null;
}

/** The candidates 「両方残す」 keeps when `index` is chosen: one per other file. */
export function keptWith(c: SyncConflict, index: number): string[] {
  const clips = midiVersions(c);
  if (!clips) return [];
  const files = new Set([clips[index].blob]);
  return c.candidates.filter((_, i) => {
    if (files.has(clips[i].blob)) return false;
    files.add(clips[i].blob);
    return true;
  });
}

/**
 * `text` with each version of `kept` as a muted clip with an id of its own,
 * right after the clip they are versions of; `ids` are the new ones, none of
 * them used in `text` or `other` (the mainline: a clip I took out may still
 * be there). The clip's own line stays exactly as it was, or its versions
 * would no longer be told apart: a last line without a line break gets the
 * new ones before it.
 */
export function withKept(
  text: string,
  kept: readonly string[],
  other = '',
): { text: string; ids: string[] } {
  const taken = new Set(
    [text, other].flatMap(
      (x) => parseSong(x).timeline?.clips.map((c) => c.id) ?? [],
    ),
  );
  const ids: string[] = [];
  let out = text;
  let after: string | null = null;
  for (const version of kept) {
    const clip = midiClip(version);
    if (!clip) continue;
    let n = 1;
    while (taken.has(`midi-${n}`)) n += 1;
    const id = `midi-${n}`;
    taken.add(id);
    ids.push(id);
    const line = setClipFields({ ...clip, id }, { mute: '1' });
    const clips: TimelineClip[] = parseSong(out).timeline?.clips ?? [];
    const before =
      after ?? clips.find((c) => c.id === clip.id)?.line ?? clips.at(-1)?.line;
    const lines = out.split(/\r?\n/);
    const at = before === undefined ? -1 : lines.lastIndexOf(before);
    const next = at === lines.length - 1 ? at : at + 1;
    out = insertLine(out, at < 0 ? lines.length : next, line);
    after = line;
  }
  return { text: out, ids };
}

/** A note as the picker draws it: ticks from the picture's left edge. */
export interface VersionNote {
  tick: number;
  ticks: number;
  /** 0 = the highest key of all versions, 1 = the lowest. */
  y: number;
  /** The version it is compared with does not have it. */
  changed: boolean;
}

export interface VersionPicture {
  /** Null while the clip's file is not read. */
  notes: VersionNote[] | null;
  /** Notes the other version lacks; null while either is not read. */
  changed: number | null;
}

export interface VersionPictures {
  /** The width all pictures share, in ticks. */
  ticks: number;
  /** Bar numbers, at the same places in every picture. */
  bars: { bar: number; tick: number }[];
  versions: VersionPicture[];
}

/** At most this many bar numbers are drawn. */
const MAX_BARS = 8;

/**
 * The versions over the same bars and keys, so that they can be compared.
 * Places are read from `bar:` in the song's time signature; a section with
 * another one only moves the bar numbers.
 */
export function versionPictures(
  clips: readonly TimelineClip[],
  notesOf: (blob: string) => readonly BlobNote[] | null,
  timeSig: string | undefined,
): VersionPictures {
  const [num, den] = parseTimeSignature(timeSig) ?? [4, 4];
  const beat = (TICKS_PER_QUARTER * 4) / den;
  const bar = beat * num;
  const known = clips.find((c) => c.bar)?.bar ?? { bar: 1, beat: 1 };
  const starts = clips.map((c) => {
    const at = c.bar ?? known;
    return (at.bar - 1) * bar + (at.beat - 1) * beat;
  });
  const lens = clips.map((c) => c.len ?? 0);
  const left = Math.min(...starts);
  const right = Math.max(...starts.map((s, i) => s + lens[i]), left + 1);
  const placed = clips.map((c, i) => {
    const notes = notesOf(c.blob);
    return (
      notes &&
      clipNotes(notes, c.in ?? 0, lens[i]).map(
        ([at, len, key, velocity]): BlobNote => [
          starts[i] - left + at,
          len,
          key,
          velocity,
        ],
      )
    );
  });
  let low = Infinity;
  let high = -Infinity;
  for (const notes of placed)
    for (const [, , key] of notes ?? []) {
      low = Math.min(low, key);
      high = Math.max(high, key);
    }
  const versions = placed.map((notes, i): VersionPicture => {
    // Like `compareView`: the shown one with the other, the others with it.
    const other = placed[i === 0 ? 1 : 0];
    if (!notes) return { notes: null, changed: null };
    const left = new Map<string, number>();
    for (const n of other ?? [])
      left.set(n.join(), (left.get(n.join()) ?? 0) + 1);
    const drawn = notes.map((n) => {
      const [tick, ticks, key] = n;
      const same = left.get(n.join()) ?? 0;
      if (same > 0) left.set(n.join(), same - 1);
      return {
        tick,
        ticks,
        y: high === low ? 0.5 : (high - key) / (high - low),
        changed: Boolean(other) && same === 0,
      };
    });
    return {
      notes: drawn,
      changed: other ? drawn.filter((n) => n.changed).length : null,
    };
  });
  // A number at the very right would be cut off.
  const shown = right - (right - left) * 0.03;
  const first = Math.ceil(left / bar);
  const count = Math.max(0, Math.ceil(shown / bar) - first);
  const every = Math.max(1, Math.ceil(count / MAX_BARS));
  const bars = Array.from({ length: Math.ceil(count / every) }, (_, i) => {
    const n = first + i * every;
    return { bar: n + 1, tick: n * bar - left };
  });
  // Within one bar: its number at the left.
  if (bars.length === 0)
    bars.push({ bar: Math.floor(left / bar) + 1, tick: 0 });
  return { ticks: right - left, bars, versions };
}

/** 0 → A, 1 → B, … */
export function versionLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

/** What the song says of a clip's track: its name, and whether it is drums. */
export function clipTrack(
  text: string,
  track: string,
): { name: string; sound: MidiSound } | null {
  const t = parseSong(text).timeline?.tracks.find((x) => x.id === track);
  return t ? { name: t.name || t.id, sound: t.sound ?? 'chords' } : null;
}
