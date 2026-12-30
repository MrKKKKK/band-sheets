/**
 * The open song as a file gets it (#328, docs/export-design.md §2–§3): the
 * calls the playing engine gets, made by its own loaders from the text and
 * the MIX view's M / S, and what the person should know before.
 */
import {
  ASSUMED_RATE,
  framesToTicks,
  presentSolo,
  silentTracks,
  soundingPartMutes,
  trackKey,
  partKey,
  audible,
  type RowKey,
} from '../arrange';
import type { InsertEditor } from '../engine/engine';
import {
  chainKey,
  loadInserts,
  type InsertRunState,
  type InsertState,
} from '../engine/inserts';
import { loadMidi } from '../engine/midiTracks';
import { loadChannels, masterGain, SILENT_DB } from '../engine/mix';
import { mixModel, type MixModel, type MixStrip } from '../engine/mixView';
import { readEngineSong } from '../engine/readSong';
import { mixParams, secondsAt, type PartMutes } from '../engine/session';
import { loadSong, tempoParams, type EngineSong } from '../engine/songParts';
import { loadClips, placeOfTick } from '../engine/timeline';
import { parseSong } from '../parseSong';
import type { Song } from '../song';
import {
  DEFAULT_LUFS,
  lufsOk,
  type ExportCall,
  type ExportChoice,
  type ExportInsert,
  type ExportInsertState,
  type ExportRequest,
  type StemKind,
} from './songExport';

/** The MIX view's M / S (this device's). */
export interface ExportMix {
  mutes: PartMutes;
  trackMutes: PartMutes;
  solo: readonly RowKey[];
  returnMutes: PartMutes;
  masterMute: boolean;
}

export interface ExportSong {
  song: Song;
  engine: EngineSong;
  strips: MixModel;
}

/** The text read for a file; null when it cannot be read. */
export function readExportSong(text: string): ExportSong | null {
  const engine = readEngineSong(text, null);
  if (!engine) return null;
  const song = parseSong(text);
  return { song, engine, strips: mixModel(song, engine) };
}

const soloOf = ({ engine }: ExportSong, mix: ExportMix) =>
  presentSolo(
    mix.solo,
    engine.parts.map((p) => p.id),
    engine.trackIds ?? [],
  );

/** The clips that are heard: not of a track M / S silence. */
function heardClips(from: ExportSong, mix: ExportMix) {
  const clips = from.engine.clips ?? [];
  const silent = silentTracks(
    [...new Set(clips.map((c) => c.track))],
    mix.trackMutes,
    soloOf(from, mix),
  );
  return clips.filter((c) => !silent.has(c.track));
}

/** The MIDI tracks that are heard, each with its clips. */
function heardMidi(from: ExportSong, mix: ExportMix) {
  const tracks = (from.engine.midi ?? []).filter((m) => m.clips.length > 0);
  const silent = silentTracks(
    tracks.map((m) => m.id),
    mix.trackMutes,
    soloOf(from, mix),
  );
  return tracks.filter((m) => !silent.has(m.id));
}

/** Whether a track has something to play. */
const trackPlays = ({ engine }: ExportSong, track: string): boolean =>
  Boolean(
    engine.clips?.some((c) => c.track === track) ||
    engine.midi?.some((m) => m.id === track && m.clips.length > 0),
  );

/** Every clip that is heard, on audio and MIDI tracks: where it plays. */
function heardPlaces(
  from: ExportSong,
  mix: ExportMix,
): { id: string; track: string; tick: number }[] {
  return [
    ...heardClips(from, mix),
    ...heardMidi(from, mix).flatMap((m) =>
      m.clips.map((c) => ({ id: c.id, track: m.id, tick: c.tick })),
    ),
  ];
}

/** Where a clip ends, in ticks. */
function clipEnd(from: ExportSong, id: string): number {
  const midi = from.engine.midi
    ?.flatMap((m) => m.clips)
    .find((c) => c.id === id);
  if (midi) return midi.tick + midi.len;
  const clip = from.engine.clips?.find((c) => c.id === id);
  if (!clip) return 0;
  const rate = from.song.timeline?.clips.find(
    (c) => c.id === id && !c.duplicate,
  )?.rate;
  const { bpm } = tempoParams(from.engine);
  return clip.tick + framesToTicks(clip.len, rate ?? ASSUMED_RATE, bpm);
}

/** How long the song is, and what it lasts until. */
export function exportLength(
  from: ExportSong,
  mix: ExportMix,
): { seconds: number; until: 'chart' | 'clip' } {
  const last = Math.max(
    0,
    ...heardPlaces(from, mix).map((c) => clipEnd(from, c.id)),
  );
  const { bpm } = tempoParams(from.engine);
  return {
    seconds: secondsAt(Math.max(last, from.engine.endTick), bpm),
    until: last > from.engine.endTick ? 'clip' : 'chart',
  };
}

/** What `export_start` gets. `project` = the open song's in the engine. */
export async function exportRequest(
  from: ExportSong,
  mix: ExportMix,
  to: {
    song: string;
    project: string;
    choice: ExportChoice;
    skip?: InsertEditor[];
    /** Its channels, a file each, in place of the song. */
    stems?: {
      folder: string;
      overwrite: string | null;
      channels: { strip: MixStrip; name: string }[];
    };
  },
): Promise<ExportRequest> {
  const calls: ExportCall[] = [];
  const engine = {
    call: async (
      method: ExportCall['method'],
      params: Record<string, unknown> = {},
    ) => {
      calls.push({ method, params });
      return null;
    },
  };
  const { project } = to;
  const song = from.engine;
  await engine.call('project.set', {
    id: project,
    gain: masterGain(song.mix?.masterDb ?? 0),
    mute: mix.masterMute,
  });
  await loadSong(engine, project, song, new Map());
  await engine.call('part.mix', {
    project,
    parts: mixParams(
      song.parts,
      soundingPartMutes(song.parts, mix.mutes, soloOf(from, mix)),
    ),
  });
  const muted = Object.keys(mix.returnMutes).filter((k) => mix.returnMutes[k]);
  const channels = song.mix?.channels ?? [];
  await loadChannels(engine, project, channels, new Map(), new Set(muted));
  // Stems leave before the master.
  const chains = (song.inserts ?? []).filter(
    (chain) => !to.stems || chain.kind !== 'master',
  );
  await loadInserts(engine, project, chains, new Map());
  await loadClips(engine, project, heardClips(from, mix), new Map(), false);
  await loadMidi(engine, project, heardMidi(from, mix), new Map());
  const stems = to.stems?.channels.map(({ strip, name }) => ({
    kind: strip.kind as StemKind,
    id: strip.id,
    name,
  }));
  // A track without a mix line is no channel yet when its clips are missing.
  for (const { kind, id } of stems ?? []) {
    if (
      kind === 'track' &&
      !channels.some((c) => c.kind === kind && c.id === id)
    )
      await engine.call('channel.set', { project, kind, id });
  }
  return {
    song: to.song,
    format: to.choice.format,
    bits: to.choice.bits,
    kbps: to.choice.kbps,
    rate: to.choice.rate,
    align: to.choice.align,
    // A number half typed is not kept.
    lufs: lufsOk(to.choice.lufs) ? to.choice.lufs : DEFAULT_LUFS,
    endTick: song.endTick,
    seconds: exportLength(from, mix).seconds,
    calls,
    skip: to.skip ?? [],
    ...(to.stems && stems
      ? {
          stems: {
            folder: to.stems.folder,
            overwrite: to.stems.overwrite,
            project,
            channels: stems,
          },
        }
      : {}),
  };
}

/** A channel as a stem. */
export interface StemRow {
  strip: MixStrip;
  /** Its place in the MIX view, from 1. */
  number: number;
  /** Why it has nothing to write. */
  silent: 'mute' | 'solo' | 'empty' | null;
}

/** Every channel in the MIX view's order, the returns last. */
export function stemRows(from: ExportSong, mix: ExportMix): StemRow[] {
  const why = new Map(
    silentStrips(from, mix).strips.map((s) => [s.strip.key, s.why]),
  );
  const sounds = (strip: MixStrip) =>
    strip.kind === 'track'
      ? trackPlays(from, strip.id)
      : from.engine.parts.some((p) => p.id === strip.id && p.notes.length > 0);
  const { strips, returns } = from.strips;
  const heard = strips.filter((s) => sounds(s) && !why.has(s.key));
  return [...strips, ...returns].map((strip, i) => ({
    strip,
    number: i + 1,
    silent:
      why.get(strip.key) ??
      ((
        strip.kind === 'return'
          ? heard.some((s) => (s.sends[strip.id] ?? SILENT_DB) > SILENT_DB)
          : sounds(strip)
      )
        ? null
        : 'empty'),
  }));
}

/** A channel that is not heard. */
export interface SilentStrip {
  strip: MixStrip;
  why: 'mute' | 'solo';
}

/** The channels with something to play that M / S silence. */
export function silentStrips(
  from: ExportSong,
  mix: ExportMix,
): { strips: SilentStrip[]; master: boolean } {
  const solo = soloOf(from, mix);
  const out: SilentStrip[] = [];
  const add = (strip: MixStrip, key: RowKey, muted: boolean) => {
    if (!audible(key, muted, solo))
      out.push({ strip, why: muted ? 'mute' : 'solo' });
  };
  for (const strip of from.strips.strips) {
    if (strip.kind === 'track') {
      if (trackPlays(from, strip.id))
        add(strip, trackKey(strip.id), Boolean(mix.trackMutes[strip.id]));
    } else if (
      from.engine.parts.some((p) => p.id === strip.id && p.notes.length > 0)
    )
      add(strip, partKey(strip.id), Boolean(mix.mutes[strip.id]));
  }
  for (const strip of from.strips.returns)
    if (mix.returnMutes[strip.id]) out.push({ strip, why: 'mute' });
  return { strips: out, master: mix.masterMute };
}

const PASSED_BY: Partial<Record<InsertRunState, ExportInsertState>> = {
  missing: 'missing',
  waiting: 'waiting',
  crashed: 'stopped',
  stopped: 'stopped',
  failed: 'failed',
};

/**
 * The inserts that would be passed by, as they run now: the last
 * `insert.set` answers, over them the meters' (`live`). One the person
 * bypasses is meant so.
 */
export function troubledInserts(
  from: ExportSong,
  project: string,
  states: Readonly<Record<string, readonly InsertState[]>>,
  live: Record<string, Record<string, 'failed' | 'stopped'>> = {},
): ExportInsert[] {
  return (from.engine.inserts ?? []).flatMap((chain) => {
    const key = chainKey(chain.kind, chain.id);
    return chain.inserts.flatMap((insert): ExportInsert[] => {
      const state =
        PASSED_BY[
          live[key]?.[insert.id] ??
            states[key]?.find((s) => s.id === insert.id)?.state ??
            'running'
        ];
      if (!state || insert.bypass) return [];
      return [
        {
          project,
          kind: chain.kind,
          ...(chain.kind === 'master' ? {} : { id: chain.id }),
          insert: insert.id,
          state,
        },
      ];
    });
  });
}

/** An insert's channel and plugin, as the song names them. */
export function findInsert(
  { strips }: ExportSong,
  who: InsertEditor,
): { strip: MixStrip; plugin: string } | null {
  const key = who.kind === 'master' ? 'master' : `${who.kind}:${who.id ?? ''}`;
  const all = [...strips.strips, ...strips.returns, strips.master];
  const strip = all.find((s) => s.key === key);
  const insert = strip?.inserts.find((i) => i.id === who.insert);
  if (!strip || !insert) return null;
  return { strip, plugin: insert.name || insert.plugin };
}

export interface ExportClip {
  id: string;
  track: string;
  /** Its first and last bar. */
  first: number;
  last: number;
}

/** The clips of `ids` that would be heard, with where they are. */
export function namedClips(
  from: ExportSong,
  mix: ExportMix,
  ids: readonly string[],
): ExportClip[] {
  return heardPlaces(from, mix)
    .filter((c) => ids.includes(c.id))
    .map((c) => {
      const track = from.strips.strips.find(
        (s) => s.key === `track:${c.track}`,
      );
      const first = placeOfTick(from.engine, c.tick).bar;
      // One that ends on a bar's line does not reach into that bar, also
      // when rounding puts it a hair (≈ 1 ms) over.
      const last = placeOfTick(from.engine, clipEnd(from, c.id) - 2).bar;
      return {
        id: c.id,
        track: track?.name ?? c.track,
        first,
        last: Math.max(first, last),
      };
    });
}
