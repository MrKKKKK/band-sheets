/**
 * The song's MIDI tracks as a `.mid` gets them (D11, #340,
 * docs/midi-design.md §4): where their clips are, from the text; the desktop
 * reads the notes and asks where the file goes.
 */
import type { EngineMidiClip } from '../engine/midiTracks';
import { tempoParams } from '../engine/songParts';
import type { MidiSound } from '../timeline';
import type { ExportMix, ExportSong } from './exportSong';

export interface MidiExportTrack {
  id: string;
  name: string;
  sound: MidiSound;
  kit?: string;
  /** The ones that sound. */
  clips: EngineMidiClip[];
}

/** Every MIDI track of the song, whatever its M / S. */
export function midiExportTracks({
  song,
  engine,
}: ExportSong): MidiExportTrack[] {
  return (engine.midi ?? []).map(({ id, sound, kit, clips }) => ({
    id,
    name:
      song.timeline?.tracks.find((t) => t.id === id && !t.duplicate)?.name ||
      id,
    sound,
    ...(kit ? { kit } : {}),
    clips,
  }));
}

/** M / S as nobody pressed them: a `.mid` holds what they silence too. */
export const NO_MIX: ExportMix = {
  mutes: {},
  trackMutes: {},
  solo: [],
  returnMutes: {},
  masterMute: false,
};

export interface MidiExportRequest {
  song: string;
  /** In the file. */
  title: string;
  /** The file's name to begin with, without its extension. */
  name: string;
  /** Quarter notes a minute. */
  bpm: number;
  /** Every bar's time signature. */
  bars: [number, number][];
  tracks: MidiExportTrack[];
}

/** `one` = the only track of it, by its id; null = all that have a clip. */
export function midiExportRequest(
  from: ExportSong,
  songId: string,
  title: string,
  one: string | null,
): MidiExportRequest {
  const all = midiExportTracks(from).filter((t) => t.clips.length > 0);
  const tracks = one === null ? all : all.filter((t) => t.id === one);
  return {
    song: songId,
    title,
    name: one !== null && tracks[0] ? `${title} - ${tracks[0].name}` : title,
    bpm: tempoParams(from.engine).bpm,
    bars: from.engine.barSizes.map(({ num, den }) => [num, den]),
    tracks,
  };
}

/** Clips left out: ids whose file has not come, and those not to be read. */
interface LeftOutClips {
  waiting: string[];
  failed: { id: string; error: string }[];
}

export interface MidiWritten extends LeftOutClips {
  path: string;
  tracks: number;
  notes: number;
}

export type MidiExported =
  | MidiWritten
  | { refused: 'syncFolder' | 'exists' }
  | ({ refused: 'empty' } & LeftOutClips);
