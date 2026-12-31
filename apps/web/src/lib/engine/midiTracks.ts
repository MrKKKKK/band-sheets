/**
 * The song's MIDI tracks as the engine plays them (D11, #340,
 * docs/midi-design.md §5): the page sends each track's clips with `midi.set`
 * and the desktop reads their files into notes. Unlike audio clips they
 * follow the tempo (a practice speed, a setlist's) and the transpose.
 */
import type { Song } from '../song';
import { MIDI_KIND, type MidiSound } from '../timeline';
import type { EngineCommands } from './engine';
import type { ClipPlace } from './timeline';

export interface EngineMidiClip {
  id: string;
  /** `<sha256>.mid`: the desktop finds the file. */
  blob: string;
  /** Where it plays, in the song's ticks. */
  tick: number;
  /** Ticks of the file: the first one played, and how many. */
  in: number;
  len: number;
  /** Open in the piano roll with changes: these play, not the file. */
  edit?: number;
  /** Which of its changes (so that each is sent). */
  rev?: number;
}

/** A clip with changes that are not in its file yet. */
export interface PlayedEdit {
  clip: string;
  edit: number;
  rev: number;
}

/** `tracks` with the clip that is being edited as it is now. */
export function withPlayedEdit(
  tracks: readonly EngineMidiTrack[],
  played: PlayedEdit | null,
): readonly EngineMidiTrack[] {
  if (!played) return tracks;
  const { clip: id, edit, rev } = played;
  return tracks.map((t) =>
    t.clips.some((c) => c.id === id)
      ? {
          ...t,
          clips: t.clips.map((c) => (c.id === id ? { ...c, edit, rev } : c)),
        }
      : t,
  );
}

export interface EngineMidiTrack {
  id: string;
  sound: MidiSound;
  /** The track line's `kit:`, for a drum track. */
  kit?: string;
  /** Semitones (a setlist's); the desktop leaves drums as they are. */
  transpose?: number;
  clips: EngineMidiClip[];
}

/** Every MIDI track of the song, each with the clips that sound. */
export function engineMidi(
  song: Song,
  places: readonly ClipPlace[],
): EngineMidiTrack[] {
  return (song.timeline?.tracks ?? [])
    .filter((t) => !t.duplicate && t.kind === MIDI_KIND)
    .map((t) => ({
      id: t.id,
      sound: t.sound ?? 'chords',
      ...(t.sound === 'drums' && t.kit ? { kit: t.kit } : {}),
      clips: places.flatMap(({ clip, tick, midi, problem }) =>
        midi &&
        !problem &&
        !clip.mute &&
        clip.track === t.id &&
        tick !== undefined
          ? [
              {
                id: clip.id,
                blob: clip.blob,
                tick,
                in: clip.in ?? 0,
                len: clip.len ?? 0,
              },
            ]
          : [],
      ),
    }));
}

/** What the engine was sent of each MIDI track, by its id. */
export type SentMidi = ReadonlyMap<string, SentMidiTrack>;

export interface SentMidiTrack {
  /** The params without `mute`, as JSON; '' = what it has is not known. */
  notes: string;
  mute: boolean;
  /** The engine did not take it. */
  refused?: true;
}

/** What it has of each track is not known any more (it stopped). */
export function forgetMidi(sent: SentMidi): Map<string, SentMidiTrack> {
  return new Map(
    [...sent.keys()].map((id) => [id, { notes: '', mute: false }]),
  );
}

/**
 * Removes the tracks the song no longer has (`midi.remove`), before the
 * channels are sent: it frees their slots, as `removeGoneClips` does.
 */
export async function removeGoneMidi(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  tracks: readonly EngineMidiTrack[],
  sent: SentMidi,
): Promise<Map<string, SentMidiTrack>> {
  const ids = new Set(tracks.map((t) => t.id));
  const kept = new Map<string, SentMidiTrack>();
  for (const [track, was] of sent) {
    if (ids.has(track)) kept.set(track, was);
    else await engine.call('midi.remove', { project, track });
  }
  return kept;
}

export interface MidiLoaded {
  sent: Map<string, SentMidiTrack>;
  /** Clips whose file has not come into the sync folder yet. */
  waiting: string[];
  /**
   * Clips that cannot be read (or a track the engine refused), with why.
   * `notes` = what was sent then: it holds until that changes.
   */
  failed: { id: string; error: string; notes: string }[];
  /** The `notes` not sent again: what failed of them then still does. */
  kept: Set<string>;
}

/**
 * Sends the MIDI tracks that changed since `sent` (`midi.set`; only `mute`
 * when only that did) and removes the ones gone. A track with a clip whose
 * file has not come plays without it and does not count as sent, so the next
 * call asks for it again.
 */
export async function loadMidi(
  engine: Pick<EngineCommands, 'call'>,
  project: string,
  tracks: readonly EngineMidiTrack[],
  sent: SentMidi,
  silentTracks: ReadonlySet<string> = new Set(),
): Promise<MidiLoaded> {
  const next = await removeGoneMidi(engine, project, tracks, sent);
  const waiting: string[] = [];
  const failed: MidiLoaded['failed'] = [];
  const kept = new Set<string>();
  for (const { id: track, ...rest } of tracks) {
    const mute = silentTracks.has(track);
    const params = { project, track, ...rest };
    const notes = JSON.stringify(params);
    const was = next.get(track);
    if (was?.notes === notes) {
      if (was.mute === mute) {
        kept.add(notes);
        continue;
      }
      try {
        // A track the engine refused has nothing to mute.
        if (!was.refused)
          await engine.call('midi.set', { project, track, mute });
        next.set(track, { ...was, mute });
        kept.add(notes);
        continue;
      } catch {
        // The whole track is sent, which says why when that fails too.
      }
    }
    try {
      const answer = (await engine.call('midi.set', { ...params, mute })) as {
        waiting?: string[];
        failed?: { id: string; error: string }[];
      } | null;
      for (const f of answer?.failed ?? []) failed.push({ ...f, notes });
      const late = answer?.waiting ?? [];
      waiting.push(...late);
      next.set(track, { notes: late.length > 0 ? '' : notes, mute });
    } catch (e) {
      failed.push({ id: track, error: String(e), notes });
      // What it played before is not the song any more, nor can be muted.
      if (was && !was.refused)
        await engine.call('midi.remove', { project, track }).catch(() => {});
      next.set(track, { notes, mute, refused: true });
    }
  }
  return { sent: next, waiting, failed, kept };
}
