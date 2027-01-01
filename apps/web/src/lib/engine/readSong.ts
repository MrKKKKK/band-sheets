/**
 * A song's text as the workspace sends it to the engine: its parts, clips,
 * MIDI tracks, mix and inserts, as a setlist plays it (`playAs`). Reading it imports
 * every part, so callers do it once per change. Null when it cannot be read.
 */
import { songEdges } from '../clipEdit';
import { parseSong } from '../parseSong';
import { isClipTrack } from '../timeline';
import { engineInserts } from './inserts';
import { engineMix } from './mix';
import { playAs, type PlayAs } from './playAs';
import { engineMidi } from './midiTracks';
import { songToEngine, type EngineSong } from './songParts';
import { engineClips, resolveClips } from './timeline';

export function readEngineSong(
  text: string,
  as: PlayAs | null | undefined,
): EngineSong | null {
  try {
    const parsed = parseSong(text);
    const song = songToEngine(parsed);
    const places = resolveClips(parsed, song);
    return playAs(
      {
        ...song,
        clips: engineClips(places, songEdges(places, song.tempo)),
        midi: engineMidi(parsed, places),
        mix: engineMix(parsed, song),
        inserts: engineInserts(parsed, song),
        trackIds: (parsed.timeline?.tracks ?? [])
          .filter((tr) => !tr.duplicate && isClipTrack(tr))
          .map((tr) => tr.id),
      },
      as,
    );
  } catch {
    return null;
  }
}
