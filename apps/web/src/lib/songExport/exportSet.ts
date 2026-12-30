/**
 * A setlist's songs as files (#328, docs/export-design.md §10): each song
 * as the setlist plays it (its transpose and tempo), or, when the person
 * says so, in its own key and tempo with its recordings; from the texts on
 * this device, without the MIX view's M / S (which are the open song's).
 */
import type { Bandset } from '../bandset';
import { playAs, playsAltered, type PlayAs } from '../engine/playAs';
import type { EngineSong } from '../engine/songParts';
import {
  exportLength,
  exportRequest,
  namedClips,
  readExportSong,
  type ExportClip,
  type ExportMix,
  type ExportSong,
} from './exportSong';
import type {
  ExportChoice,
  ExportInsert,
  ExportLacks,
  ExportSetRequest,
  SetPlayed,
} from './songExport';

/** The engine project of a song being written: never one that plays. */
const PROJECT = 'set';

/** Nothing silenced: M / S are not written in a song. */
export const NO_MIX: ExportMix = {
  mutes: {},
  trackMutes: {},
  solo: [],
  returnMutes: {},
  masterMute: false,
};

export interface SetRow extends PlayAs {
  /** The same in the next version of the setlist: `<song>#<n-th time>`. */
  key: string;
  song: string;
  /** Its place, from 1. */
  number: number;
  title: string;
  /** null = the song is not on this PC. */
  text: string | null;
}

export function setRows(
  set: Bandset,
  songOf: (id: string) => { title: string; text: string | null } | null,
): SetRow[] {
  const times = new Map<string, number>();
  return set.songs.map((entry, i) => {
    const n = (times.get(entry.song) ?? 0) + 1;
    times.set(entry.song, n);
    const found = songOf(entry.song);
    return {
      key: `${entry.song}#${n}`,
      song: entry.song,
      number: i + 1,
      title: found?.title || entry.title,
      text: found?.text ?? null,
      transpose: entry.transpose,
      tempo: entry.tempo,
    };
  });
}

/** A song of the setlist, read. */
export interface SetSongRead {
  /** As it is written. */
  original: ExportSong;
  /** As the setlist plays it. */
  asSet: ExportSong;
  /** The tracks whose recordings the setlist's key or tempo silences. */
  loses: string[];
}

/** Reading a song imports its parts: once per text, transpose and tempo. */
export function readSetSong(row: SetRow): SetSongRead | null {
  const original = row.text === null ? null : readExportSong(row.text);
  if (!original) return null;
  if (!playsAltered(original.engine.tempo, row))
    return { original, asSet: original, loses: [] };
  const clips = original.engine.clips ?? [];
  const tracks = new Set(clips.map((c) => c.track));
  return {
    original,
    // Silent clips are not even loaded.
    asSet: {
      ...original,
      engine: { ...playAs(original.engine, row), clips: [] },
    },
    loses: original.strips.strips
      .filter((s) => s.kind === 'track' && tracks.has(s.id))
      .map((s) => s.name),
  };
}

/** `originals` = the rows to write in their own key and tempo. */
export function playedAs(
  row: SetRow,
  read: SetSongRead,
  originals: ReadonlySet<string>,
): { from: ExportSong; played: SetPlayed } {
  if (read.loses.length === 0) return { from: read.asSet, played: 'same' };
  return originals.has(row.key)
    ? { from: read.original, played: 'original' }
    : { from: read.asSet, played: 'silent' };
}

export const setSongSeconds = (from: ExportSong) =>
  exportLength(from, NO_MIX).seconds;

/** The audio and the MIDI clips. */
const clipsOf = ({ clips = [], midi = [] }: EngineSong) => [
  ...clips,
  ...midi.flatMap((m) => m.clips),
];

/** The plugins and files the songs need. */
export function setNeeds(songs: readonly ExportSong[]): ExportLacks {
  const plugins = new Set<string>();
  const blobs = new Set<string>();
  for (const { engine } of songs) {
    for (const clip of clipsOf(engine)) blobs.add(clip.blob);
    for (const { inserts } of engine.inserts ?? [])
      for (const { plugin, state } of inserts) {
        plugins.add(plugin);
        if (state) blobs.add(state);
      }
  }
  return { plugins: [...plugins].sort(), blobs: [...blobs].sort() };
}

/** What a song would be written without. */
export function setTroubles(
  from: ExportSong,
  lacks: ExportLacks,
): { inserts: ExportInsert[]; clips: ExportClip[] } {
  const inserts = (from.engine.inserts ?? []).flatMap((chain) =>
    chain.inserts.flatMap((i): ExportInsert[] => {
      const state = lacks.plugins.includes(i.plugin)
        ? 'missing'
        : i.state && lacks.blobs.includes(i.state)
          ? 'waiting'
          : null;
      if (!state || i.bypass) return [];
      return [
        {
          project: PROJECT,
          kind: chain.kind,
          ...(chain.kind === 'master' ? {} : { id: chain.id }),
          insert: i.id,
          state,
        },
      ];
    }),
  );
  const late = clipsOf(from.engine)
    .filter((c) => lacks.blobs.includes(c.blob))
    .map((c) => c.id);
  return { inserts, clips: namedClips(from, NO_MIX, late) };
}

/** What `export_start_set` gets. */
export async function setRequest(
  set: { id: string; folder: string },
  choice: ExportChoice,
  songs: readonly { row: SetRow; from: ExportSong; played: SetPlayed }[],
  again = false,
): Promise<ExportSetRequest> {
  const out: ExportSetRequest['songs'] = [];
  let kept = choice;
  for (const { row, from, played } of songs) {
    const one = await exportRequest(from, NO_MIX, {
      song: row.song,
      project: PROJECT,
      choice,
    });
    kept = { ...kept, lufs: one.lufs };
    out.push({
      song: row.song,
      number: row.number,
      title: row.title,
      played,
      endTick: one.endTick,
      seconds: one.seconds,
      calls: one.calls,
    });
  }
  const { format, bits, kbps, rate, align, lufs } = kept;
  return {
    song: set.id,
    folder: set.folder,
    format,
    bits,
    kbps,
    rate,
    align,
    lufs,
    again,
    songs: out,
  };
}
