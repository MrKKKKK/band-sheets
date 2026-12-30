/**
 * The waveforms of the arrange view's audio clips (D6-3a,
 * docs/arrange-design.md §2) and the notes of its MIDI clips (D11).
 */
import {
  decodePeaks,
  type BlobNote,
  type EngineCommands,
} from '../lib/engine/engine';
import { useBlobReads, type BlobEntry } from './useBlobReads';

export type PeaksEntry = BlobEntry<{
  rate: number;
  frames: number;
  every: number;
  data: Uint8Array;
}>;

async function readPeaks(engine: Pick<EngineCommands, 'peaks'>, blob: string) {
  const answer = await engine.peaks(blob);
  if ('waiting' in answer) return null;
  const { rate, frames, every, peaks } = answer;
  return { rate, frames, every, data: decodePeaks(peaks) };
}

/** Read only while the engine runs. */
export function useBlobPeaks(
  engine: Pick<EngineCommands, 'peaks'> | null,
  running: boolean,
  blobs: readonly string[],
): ReadonlyMap<string, PeaksEntry> {
  return useBlobReads(engine, readPeaks, running, blobs);
}

export type NotesEntry = BlobEntry<{ notes: readonly BlobNote[] }>;

async function readNotes(
  engine: Pick<EngineCommands, 'midiNotes'>,
  blob: string,
) {
  const answer = await engine.midiNotes(blob);
  return 'waiting' in answer ? null : { notes: answer.notes };
}

/** Read by the app itself: also while the engine does not run. */
export function useBlobNotes(
  engine: Pick<EngineCommands, 'midiNotes'> | null,
  blobs: readonly string[],
): ReadonlyMap<string, NotesEntry> {
  return useBlobReads(engine, readNotes, true, blobs);
}
