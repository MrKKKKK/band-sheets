/**
 * 「▶ これを聞く」 of the version picker (D11, #340, docs/midi-design.md §7):
 * one version of a MIDI clip alone, in the place it has in the song. It
 * plays in an engine project of its own, on its track's sound and channel
 * (without the inserts), while the song is silent; then the transport is put
 * back where it was. No React: Root makes one player, the workspace's frame
 * attaches the song that is open, the picker plays.
 */
import { parseSong } from '../parseSong';
import { midiClip } from '../sync/midiVersions';
import type { EngineCommands, EngineStatus } from './engine';
import { engineMidi, type EngineMidiTrack } from './midiTracks';
import { channelParams, masterGain } from './mix';
import { secondsAt } from './session';
import type { EngineSong } from './songParts';
import { resolveClips } from './timeline';

export const AUDITION_PROJECT = 'version';
const EVERY_MS = 50;
/** The last notes ring out. */
const TAIL_S = 0.5;
/** How long a stop may take to show in the meters. */
const HALT_MS = 1000;

/** What of the open song a version needs. */
export interface AuditionHost {
  /** Starts the engine and gives it the song. */
  prepare(): Promise<void>;
  /** Mutes the open song without changing its M. */
  silence(on: boolean): Promise<void>;
  /** Shows the transport's state now. */
  refresh(): Promise<void>;
  /** The open song's text, how the engine has it, and the tempo played at. */
  song(): { text: string | null; song: EngineSong | null; bpm: number };
}

export interface AuditionState {
  /** Something can be played now (a song is open, no take runs). */
  ready: boolean;
  /** The clip line that plays. */
  playing: string | null;
  /** Why the last one did not: its track or place is not in the song, or what failed. */
  error: 'cannot' | { message: string } | null;
}

export interface VersionPlayer {
  get(): AuditionState;
  subscribe(listener: () => void): () => void;
  /** Plays the version `line` alone, in place of one that plays. */
  play(line: string): void;
  /** Stops it and puts the song back. */
  stop(): void;
  /** The frame: the open song (null = it goes). */
  attach(host: AuditionHost | null): void;
  /** The frame: whether something can be played, whether the engine runs. */
  update(now: { ready: boolean; running: boolean }): void;
}

/** The version `line` of a clip as the only clip of its track; null = it has no place in the song. */
export function auditionOf(
  text: string,
  line: string,
  song: EngineSong,
): { track: EngineMidiTrack; start: number; end: number } | null {
  const clip = midiClip(line);
  const parsed = parseSong(text);
  if (!clip || !parsed.timeline) return null;
  const alone = {
    ...parsed,
    timeline: { ...parsed.timeline, clips: [{ ...clip, mute: false }] },
  };
  const track = engineMidi(alone, resolveClips(alone, song)).find(
    (t) => t.clips.length > 0,
  );
  if (!track) return null;
  const [{ tick, len }] = track.clips;
  return { track, start: tick, end: tick + len };
}

export function createVersionPlayer(
  engine: Pick<EngineCommands, 'call' | 'status'>,
): VersionPlayer {
  let state: AuditionState = { ready: false, playing: null, error: null };
  const listeners = new Set<() => void>();
  const set = (over: Partial<AuditionState>) => {
    state = { ...state, ...over };
    for (const l of [...listeners]) l();
  };
  let host: AuditionHost | null = null;
  let running = false;
  // The latest play or stop: what an older one still does ends.
  let turn = 0;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<void>) => {
    queue = queue.then(job).catch(() => {});
  };
  /** Where the transport was before the first version played. */
  let before: {
    seconds: number;
    loop: { startBar: number; endBar: number } | null;
  } | null = null;
  /** The engine (or the desktop, for a restarted one) has the project. */
  let made = false;
  const pause = () => new Promise((r) => setTimeout(r, EVERY_MS));

  /** Stops the transport; later meters are of what plays next. */
  const halt = async (): Promise<EngineStatus> => {
    let now = await engine.status();
    if (now.state !== 'running') return now;
    if (now.meters?.playing || now.meters?.countIn)
      await engine.call('transport.stop');
    for (let i = 0; i < HALT_MS / EVERY_MS; i++) {
      now = await engine.status();
      if (!now.meters?.playing) break;
      await pause();
    }
    return now;
  };
  const removeProject = async () => {
    await engine.call('project.remove', { id: AUDITION_PROJECT });
    made = false;
  };
  const putBack = async () => {
    if (!before && !made) return;
    const was = before;
    before = null;
    // Each step whatever became of the others: the song must sound again.
    const steps: (() => Promise<unknown>)[] = [halt, removeProject];
    if (host) {
      const h = host;
      steps.push(() => h.silence(false));
      if (was?.loop)
        steps.push(() =>
          engine.call('transport.loop', {
            on: true,
            startBar: was.loop!.startBar,
            endBar: was.loop!.endBar,
          }),
        );
      if (was)
        steps.push(() =>
          engine.call('transport.seek', { seconds: was.seconds }),
        );
      steps.push(() => h.refresh());
    }
    for (const step of steps) await step().catch(() => {});
  };

  /** Waits until the version has played (or was stopped otherwise). */
  const watch = async (mine: () => boolean, end: number) => {
    let seen = false;
    while (mine()) {
      await pause();
      if (!mine()) return;
      const now = await engine.status().catch(() => null);
      if (!now) continue;
      const m = now.meters;
      if (m?.playing) seen = true;
      if (
        now.state !== 'running' ||
        (seen && (!m?.playing || m.seconds >= end))
      )
        break;
    }
    if (mine()) stop();
  };

  const start = async (line: string, mine: () => boolean) => {
    const h = host;
    if (!h) return;
    await h.prepare();
    if (!mine()) return;
    const { text, song, bpm } = h.song();
    const found = song && text !== null ? auditionOf(text, line, song) : null;
    if (!song || !found) {
      await putBack();
      if (mine()) set({ playing: null, error: 'cannot' });
      return;
    }
    const now = await halt();
    if (!mine()) return;
    before ??= {
      seconds: now.meters?.seconds ?? 0,
      loop: now.meters?.loop ?? null,
    };
    await h.silence(true);
    made = true;
    await engine.call('project.set', {
      id: AUDITION_PROJECT,
      gain: masterGain(song.mix?.masterDb ?? 0),
    });
    const { id, ...rest } = found.track;
    const channel = song.mix?.channels.find(
      (c) => c.kind === 'track' && c.id === id,
    );
    if (channel)
      await engine.call(
        'channel.set',
        channelParams(AUDITION_PROJECT, { ...channel, sends: {} }),
      );
    const answer = (await engine.call('midi.set', {
      project: AUDITION_PROJECT,
      track: id,
      ...rest,
      mute: false,
    })) as { waiting?: string[]; failed?: { error: string }[] } | null;
    if (answer?.waiting?.length) throw new Error('the file has not come yet');
    if (answer?.failed?.length) throw new Error(answer.failed[0].error);
    if (now.meters?.loop) await engine.call('transport.loop', { on: false });
    await engine.call('transport.seek', {
      seconds: secondsAt(found.start, bpm),
    });
    if (!mine()) return;
    await engine.call('transport.play');
    await h.refresh().catch(() => {});
    // Not in the queue: a stop must not wait for the end.
    void watch(mine, secondsAt(found.end, bpm) + TAIL_S);
  };

  const play = (line: string) => {
    if (!state.ready) return;
    const n = ++turn;
    const mine = () => turn === n;
    set({ playing: line, error: null });
    enqueue(async () => {
      if (!mine()) return;
      try {
        await start(line, mine);
      } catch (e) {
        await putBack();
        if (mine()) set({ playing: null, error: { message: String(e) } });
      }
    });
  };
  const stop = () => {
    turn += 1;
    if (state.playing !== null || state.error !== null)
      set({ playing: null, error: null });
    enqueue(putBack);
  };

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play,
    stop,
    attach: (next) => {
      host = next;
      if (!next) {
        set({ ready: false });
        stop();
      }
    },
    update: (now) => {
      // One that died with the project gets it back when it starts again.
      if (now.running && !running && made && state.playing === null)
        enqueue(async () => {
          if (made && state.playing === null) await removeProject();
        });
      running = now.running;
      if (now.ready !== state.ready) set({ ready: now.ready });
    },
  };
}
