/**
 * 「▶ これを聞く」 of the version picker (D11, #340, docs/midi-design.md §7):
 * one version of a MIDI or an audio clip (D14) alone, in the place it has in
 * the song. It plays in an engine project of its own, on its track's sound
 * and channel (without the inserts), while the song is silent; then the
 * transport is put back where it was. No React: Root makes one player, the workspace's frame
 * attaches the song that is open, the picker plays.
 */
import { parseSong } from '../parseSong';
import { songEdges } from '../clipEdit';
import { audioClip } from '../sync/clipVersions';
import { midiClip } from '../sync/midiVersions';
import type { EngineCommands, EngineStatus } from './engine';
import { engineMidi, type EngineMidiTrack } from './midiTracks';
import { channelParams, masterGain } from './mix';
import { secondsAt } from './session';
import type { EngineSong } from './songParts';
import {
  clipParams,
  engineClips,
  resolveClips,
  type EngineClip,
} from './timeline';

/** The sync folder does not have the version's file yet. */
class NotCome extends Error {}

export const AUDITION_PROJECT = 'version';
const EVERY_MS = 50;
/** The last notes ring out. */
const TAIL_S = 0.5;
/** How long a stop may take to show in the meters. */
const HALT_MS = 1000;
/** Meters may be this old (they come 30 times a second). */
const SETTLE_MS = 100;
/** A version not heard of for this long is given up. */
const LOST_MS = 3000;
/** How often, and how many times, a dead engine is asked again. */
const CLEAN_EVERY_MS = 1000;
const CLEAN_TIMES = 30;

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
  /** Why the last one did not: its track or place is not in the song, its file has not come, or what failed. */
  error: 'cannot' | 'waiting' | { message: string } | null;
}

export interface VersionPlayer {
  get(): AuditionState;
  subscribe(listener: () => void): () => void;
  /** Plays the version `line` alone, in place of one that plays. */
  play(line: string): void;
  /** Stops it and puts the song back. */
  stop(): void;
  /** The frame: the open song (null = it goes, and what plays stops). */
  attach(host: AuditionHost | null): void;
  /** The frame: whether something can be played; if not, what plays stops. */
  setReady(ready: boolean): void;
}

/** What plays for a version: a MIDI track, or an audio clip. */
export type Audition = { start: number } & (
  | { track: EngineMidiTrack; end: number }
  /** `seconds` = its length (audio is not stretched), rather too long than too short. */
  | { clip: EngineClip; seconds: number }
);

/** The version `line` of a clip as the only clip of its track; null = it has no place in the song. */
export function auditionOf(
  text: string,
  line: string,
  song: EngineSong,
): Audition | null {
  const clip = midiClip(line) ?? audioClip(line);
  const parsed = parseSong(text);
  if (!clip || !parsed.timeline) return null;
  const alone = {
    ...parsed,
    timeline: { ...parsed.timeline, clips: [{ ...clip, mute: false }] },
  };
  const places = resolveClips(alone, song);
  // Its written fades only: the clips it would crossfade with are silent.
  const [audio] = engineClips(places, songEdges(places, song.tempo));
  if (audio)
    return {
      clip: audio,
      start: audio.tick,
      seconds: audio.len / (clip.rate ?? 44100),
    };
  const track = engineMidi(alone, places).find((t) => t.clips.length > 0);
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
  // The latest play or stop: what an older one still does ends.
  let turn = 0;
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (job: () => Promise<void>) => {
    queue = queue.then(job).catch(() => {});
  };
  /** The song made silent, and where its transport was. */
  let before: {
    host: AuditionHost;
    seconds: number;
    loop: { startBar: number; endBar: number } | null;
  } | null = null;
  /** The engine (or the desktop, for a restarted one) has the project. */
  let made = false;
  const pause = () => new Promise((r) => setTimeout(r, EVERY_MS));

  /**
   * Stops the transport, also one whose play the meters do not show yet, and
   * waits until they are of after the stop.
   */
  const halt = async (): Promise<EngineStatus> => {
    let now = await engine.status();
    if (now.state !== 'running') return now;
    await engine.call('transport.stop');
    for (let ms = 0; ms < HALT_MS; ms += EVERY_MS) {
      await pause();
      now = await engine.status();
      const busy = now.meters?.playing || now.meters?.countIn;
      if (!busy && ms + EVERY_MS >= SETTLE_MS) break;
    }
    return now;
  };
  const removeProject = async () => {
    if (!made) return;
    await engine.call('project.remove', { id: AUDITION_PROJECT });
    made = false;
  };
  /** An engine that died gets the project back when it starts again. */
  const cleanLater = (times: number) => {
    if (times === 0) return;
    setTimeout(
      () =>
        enqueue(async () => {
          if (state.playing !== null) return;
          await removeProject().catch(() => cleanLater(times - 1));
        }),
      CLEAN_EVERY_MS,
    );
  };
  const putBack = async () => {
    const was = before;
    before = null;
    // Each step whatever became of the others: the song must sound again.
    const attempt = (step: () => Promise<unknown>) => step().catch(() => {});
    if (was) await attempt(halt);
    await removeProject().catch(() => cleanLater(CLEAN_TIMES));
    if (!was) return;
    await attempt(() => was.host.silence(false));
    const { loop, seconds } = was;
    if (loop)
      await attempt(() => engine.call('transport.loop', { on: true, ...loop }));
    await attempt(() => engine.call('transport.seek', { seconds }));
    await attempt(() => was.host.refresh());
  };

  /** Waits until the version has played (or was stopped otherwise). */
  const watch = async (mine: () => boolean, end: number) => {
    let seen = false;
    let lost = 0;
    while (mine() && lost < LOST_MS) {
      await pause();
      if (!mine()) return;
      const now = await engine.status().catch(() => null);
      if (now && now.state !== 'running') break;
      const m = now?.meters;
      const over = !m?.playing || m.seconds >= end;
      // Until it shows, the meters may be of before the seek.
      if (now && seen && over) break;
      if (now && !over) {
        seen = true;
        lost = 0;
      } else lost += EVERY_MS;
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
    const loop = now.meters?.loop;
    before ??= {
      host: h,
      seconds: now.meters?.seconds ?? 0,
      loop: loop ? { startBar: loop.startBar, endBar: loop.endBar } : null,
    };
    await h.silence(true);
    // The last version may be on another track.
    await removeProject();
    made = true;
    await engine.call('project.set', {
      id: AUDITION_PROJECT,
      gain: masterGain(song.mix?.masterDb ?? 0),
    });
    const id = 'track' in found ? found.track.id : found.clip.track;
    const channel = song.mix?.channels.find(
      (c) => c.kind === 'track' && c.id === id,
    );
    if (channel)
      await engine.call(
        'channel.set',
        channelParams(AUDITION_PROJECT, { ...channel, sends: {} }),
      );
    let waiting: boolean;
    if ('track' in found) {
      const { id: track, ...rest } = found.track;
      const answer = (await engine.call('midi.set', {
        project: AUDITION_PROJECT,
        track,
        ...rest,
        mute: false,
      })) as { waiting?: string[]; failed?: { error: string }[] } | null;
      waiting = Boolean(answer?.waiting?.length);
      if (answer?.failed?.length) throw new Error(answer.failed[0].error);
    } else {
      const answer = (await engine.call(
        'clip.set',
        clipParams(AUDITION_PROJECT, found.clip, false),
      )) as { waiting?: boolean } | null;
      waiting = Boolean(answer?.waiting);
    }
    if (waiting) throw new NotCome();
    if (loop) await engine.call('transport.loop', { on: false });
    await engine.call('transport.seek', {
      seconds: secondsAt(found.start, bpm),
    });
    if (!mine()) return;
    await engine.call('transport.play');
    await h.refresh().catch(() => {});
    // Not in the queue: a stop must not wait for the end.
    const end =
      'track' in found
        ? secondsAt(found.end, bpm)
        : secondsAt(found.start, bpm) + found.seconds;
    void watch(mine, end + TAIL_S);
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
        if (mine())
          set({
            playing: null,
            error: e instanceof NotCome ? 'waiting' : { message: String(e) },
          });
      }
    });
  };
  const stop = () => {
    turn += 1;
    if (state.playing !== null || state.error !== null)
      set({ playing: null, error: null });
    enqueue(putBack);
  };

  const setReady = (ready: boolean) => {
    if (ready === state.ready) return;
    set({ ready });
    if (!ready) stop();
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
      if (!next) setReady(false);
    },
    setReady,
  };
}
