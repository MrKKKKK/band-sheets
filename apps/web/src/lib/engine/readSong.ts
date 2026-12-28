/**
 * A song's text as the workspace sends it to the engine: its parts, clips,
 * mix and inserts, as a setlist plays it (`playAs`). Reading it imports
 * every part, so callers do it once per change. Null when it cannot be read.
 */
import { parseSong } from '../parseSong';
import { engineInserts } from './inserts';
import { engineMix } from './mix';
import { playAs, type PlayAs } from './playAs';
import { songToEngine, type EngineSong } from './songParts';
import { engineClips, resolveClips } from './timeline';

export function readEngineSong(
  text: string,
  as: PlayAs | null | undefined,
): EngineSong | null {
  try {
    const parsed = parseSong(text);
    const song = songToEngine(parsed);
    return playAs(
      {
        ...song,
        clips: engineClips(resolveClips(parsed, song)),
        mix: engineMix(parsed, song),
        inserts: engineInserts(parsed, song),
        trackIds: (parsed.timeline?.tracks ?? [])
          .filter((tr) => !tr.duplicate && tr.kind === 'audio')
          .map((tr) => tr.id),
      },
      as,
    );
  } catch {
    return null;
  }
}
