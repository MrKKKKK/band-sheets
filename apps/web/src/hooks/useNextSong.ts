/**
 * The setlist's next song made ready while this one plays, so that it can
 * follow without a gap (「すぐ続ける」, #240; docs/attacca-design.md §3).
 *
 * Once the open song has played, the next one goes into the engine project
 * the open one does not use (`project.set {standby}`: silent, on a clock of
 * its own), then `transport.next` reserves it at the open song's end. The
 * engine makes the switch itself; the meters' `songs` say when it did
 * (`wentOn`), and the workspace takes the loaded project over (`take`).
 * What cannot be made ready (no text on this device, a file that has not
 * come, something that fails to load) is taken out again: `cannot`, and the
 * song starts after a short break as before.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { EngineCommands, EngineStatus } from '../lib/engine/engine';
import { loadInserts, type InsertState } from '../lib/engine/inserts';
import { loadMidi, type SentMidiTrack } from '../lib/engine/midiTracks';
import { loadChannels, masterGain } from '../lib/engine/mix';
import type { PlayAs } from '../lib/engine/playAs';
import { readEngineSong } from '../lib/engine/readSong';
import { mixParams, speedBpm, type PartMutes } from '../lib/engine/session';
import {
  loadParts,
  tempoParams,
  type EnginePart,
  type EngineSong,
  type SentParts,
} from '../lib/engine/songParts';
import { loadClips } from '../lib/engine/timeline';

/** The engine's projects for the open song and the next one, in turns. */
export const SONG_PROJECTS = ['workspace', 'workspace-2'] as const;
/** How often a reservation the engine does not have is asked for again. */
export const RESERVE_EVERY_MS = 1000;

/** The song that follows without a gap; stable while nothing changes. */
export interface NextSong {
  songId: string;
  /** Its text on this device; null = there is none. */
  text: string | null;
  as: PlayAs;
  /** The mutes it opens with (the setlist's scene). */
  mutes(parts: readonly EnginePart[]): PartMutes;
}

/** A song in the engine, with what was sent of it. */
export interface LoadedSong {
  songId: string;
  project: string;
  song: EngineSong;
  mutes: PartMutes;
  parts: SentParts;
  clips: Map<string, string>;
  midi: Map<string, SentMidiTrack>;
  channels: Map<string, string>;
  inserts: Map<string, string>;
  states: Map<string, InsertState[]>;
}

type Slot = Omit<LoadedSong, 'song'> & {
  song: EngineSong | null;
  /** What `song` was read from. */
  from: NextSong | null;
};

export interface NextSongState {
  state: 'none' | 'loading' | 'ready' | 'cannot';
  /** The engine goes on by itself at the end (or just did). */
  reserved: boolean;
  /** It plays now: the open song has to follow (`take`). */
  wentOn: boolean;
  /** The next song's tempo and beats, known before its editor says them. */
  known: { songId: string; tempo: number; beats: number } | null;
  /** The open song's text was read: `known` follows it. */
  learn(songId: string | null, song: EngineSong): void;
  /** The project of `songId` if it is the one that went on; the caller's now. */
  take(songId: string | null): LoadedSong | null;
  /** Takes the next song back (a move by hand); it may be made ready again. */
  drop(): Promise<void>;
  /** The scene changed: the next song's mutes again. */
  remix(): void;
}

function knownOf(songId: string, song: EngineSong) {
  return {
    songId,
    tempo: song.tempo,
    beats: tempoParams(song).beatsPerBar,
  };
}

export function useNextSong({
  engine,
  status,
  songId,
  next,
  project,
  playing,
  endTick,
  speed,
}: {
  engine: EngineCommands | null;
  status: EngineStatus | null;
  songId: string | null;
  next: NextSong | null;
  /** The open song's project. */
  project: RefObject<string>;
  playing: boolean;
  /** Where the open song ends (0 = not known). */
  endTick: number;
  speed: number;
}): NextSongState {
  const running = status?.state === 'running';
  const songs = running ? status?.meters?.songs : undefined;
  // Only once the open song has played: until then it may still load.
  const [begunFor, setBegunFor] = useState<string | null>(null);
  if (playing && songId !== null && begunFor !== songId) setBegunFor(songId);
  // Taken back: not again before it stops (or another song is open).
  const [heldFor, setHeldFor] = useState<string | null>(null);
  if (heldFor !== null && (!playing || heldFor !== songId)) {
    setHeldFor(null);
    if (heldFor === songId) setBegunFor(null);
  }
  const held = heldFor !== null && heldFor === songId;
  const possible =
    next !== null && next.text !== null && next.songId !== songId;
  const wanted =
    possible && begunFor === songId && !held && running ? next : null;

  const slot = useRef<Slot | null>(null);
  const went = useRef(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const newest = useRef(0);
  const [shown, setShown] = useState<{
    next: NextSong;
    project: string;
    state: 'loading' | 'ready' | 'cannot';
  } | null>(null);
  const [known, setKnown] = useState<NextSongState['known']>(null);
  // The project of the song that ended, until it rings no longer.
  const [ringing, setRinging] = useState<string | null>(null);
  const ringingRef = useRef<string | null>(null);

  // The removal under way: nothing goes into that project before it is over.
  const removing = useRef<Promise<unknown>>(Promise.resolve());
  /**
   * Takes the slot's project out of the engine, whatever it does (its
   * reservation goes with it).
   */
  const remove = useCallback(async () => {
    const s = slot.current;
    slot.current = null;
    went.current = false;
    if (engine && s) {
      const before = removing.current;
      const now = engine
        .call('project.remove', { id: s.project })
        .catch(() => {});
      removing.current = Promise.all([before, now]);
    }
    await removing.current;
  }, [engine]);

  useEffect(() => {
    const id = ++newest.current;
    const stale = () => newest.current !== id;
    if (!running) {
      // A restarted engine gets back only the song that plays.
      slot.current = null;
      went.current = false;
      ringingRef.current = null;
    }
    const fill = async (to: NextSong): Promise<boolean> => {
      if (!engine) return false;
      let s = slot.current;
      const song =
        s?.from === to ? s.song : readEngineSong(to.text ?? '', to.as);
      if (!song) return false;
      if (!s) {
        const other =
          SONG_PROJECTS.find((p) => p !== project.current) ?? SONG_PROJECTS[1];
        await engine.call('project.remove', { id: other });
        if (stale()) return false;
        s = {
          songId: to.songId,
          project: other,
          song: null,
          from: null,
          mutes: {},
          parts: new Map(),
          clips: new Map(),
          midi: new Map(),
          channels: new Map(),
          inserts: new Map(),
          states: new Map(),
        };
        slot.current = s;
      }
      setShown({ next: to, project: s.project, state: 'loading' });
      await engine.call('project.set', {
        id: s.project,
        standby: true,
        ...tempoParams({ ...song, tempo: speedBpm(song.tempo, speed) }),
        gain: masterGain(song.mix?.masterDb ?? 0),
        mute: false,
      });
      if (stale()) return false;
      await loadParts(engine, s.project, song.parts, s.parts);
      if (stale()) return false;
      s.mutes = to.mutes(song.parts);
      await engine.call('part.mix', {
        project: s.project,
        parts: mixParams(song.parts, s.mutes),
      });
      if (stale()) return false;
      const channels = await loadChannels(
        engine,
        s.project,
        song.mix?.channels ?? [],
        s.channels,
      );
      s.channels = channels.sent;
      if (stale()) return false;
      const inserts = await loadInserts(
        engine,
        s.project,
        song.inserts ?? [],
        s.inserts,
      );
      s.inserts = inserts.sent;
      for (const [key, list] of inserts.states) s.states.set(key, list);
      if (stale()) return false;
      const clips = await loadClips(
        engine,
        s.project,
        song.clips ?? [],
        s.clips,
        speed !== 100,
      );
      s.clips = clips.sent;
      if (stale()) return false;
      const midi = await loadMidi(engine, s.project, song.midi ?? [], s.midi);
      s.midi = midi.sent;
      s.song = song;
      s.from = to;
      if (stale()) return false;
      setKnown(knownOf(to.songId, song));
      // A plugin this PC does not have is left out either way.
      return (
        !channels.failed &&
        !inserts.failed &&
        !inserts.waiting &&
        ![...s.states.values()].flat().some((i) => i.state === 'failed') &&
        clips.waiting.length === 0 &&
        clips.failed.length === 0 &&
        midi.waiting.length === 0 &&
        midi.failed.length === 0
      );
    };
    const run = async () => {
      await removing.current;
      // Gone on: it plays, and is about to be taken over.
      if (stale() || went.current) return;
      if (slot.current && slot.current.songId !== wanted?.songId) {
        await remove();
        if (stale()) return;
      }
      if (!wanted) {
        setShown(null);
        return;
      }
      if (ringingRef.current !== null) return;
      const ok = await fill(wanted).catch(() => false);
      if (stale()) return;
      const at = slot.current?.project ?? '';
      if (!ok) {
        // Reserved before and gone on meanwhile: it plays, leave it.
        await engine?.call('transport.next', { project: null }).catch(() => {});
        const now = await engine?.status().catch(() => null);
        if (stale() || now?.meters?.songs?.[at] === 'current') return;
        await remove();
        if (stale()) return;
      }
      setShown({ next: wanted, project: at, state: ok ? 'ready' : 'cannot' });
    };
    queue.current = queue.current.then(run).catch(() => {});
  }, [engine, running, wanted, speed, ringing, project, remove]);

  const mine = shown !== null && shown.next === wanted ? shown : null;
  const at = shown && songs?.[shown.project];
  const ready = mine?.state === 'ready';
  // Its place in the engine: reserved at the open song's end, again when
  // that moves or the engine dropped it (a take, another output).
  const reservedEnd = useRef(0);
  const readyProject = ready ? mine.project : null;
  useEffect(() => {
    if (!engine || readyProject === null || endTick <= 0) return;
    if (at !== 'waiting' && at !== 'next') return;
    const reserve = () => {
      if (at === 'next' && reservedEnd.current === endTick) return;
      const project = readyProject;
      if (slot.current?.project !== project) return;
      // Refused near the end: it starts after a short break then.
      void engine
        .call('transport.next', { project, endTick })
        .then(() => {
          reservedEnd.current = endTick;
        })
        .catch(() => {});
    };
    reserve();
    const timer = window.setInterval(reserve, RESERVE_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [engine, readyProject, endTick, at]);

  const wentOn = at === 'current';
  useEffect(() => {
    if (wentOn && slot.current?.project === shown?.project) went.current = true;
  }, [wentOn, shown]);

  const take = useCallback(
    (id: string | null): LoadedSong | null => {
      const s = slot.current;
      if (!went.current || !s?.song || s.songId !== id) {
        went.current = false;
        return null;
      }
      newest.current += 1;
      slot.current = null;
      went.current = false;
      setShown(null);
      ringingRef.current = project.current;
      setRinging(project.current);
      return { ...s, song: s.song };
    },
    [project],
  );
  // The last song's project goes once it rings no longer.
  const ended =
    ringing !== null && songs !== undefined && songs[ringing] !== 'ringing';
  useEffect(() => {
    if (!engine || ringing === null) return;
    if (running && !ended) return;
    let gone = false;
    const done = () => {
      if (ringingRef.current === ringing) ringingRef.current = null;
      if (!gone) setRinging(null);
    };
    if (!running) done();
    else
      void engine
        .call('project.remove', { id: ringing })
        .catch(() => {})
        .then(done);
    return () => {
      gone = true;
    };
  }, [engine, running, ringing, ended]);

  const drop = useCallback(async () => {
    newest.current += 1;
    setShown(null);
    setKnown(null);
    setHeldFor(songId);
    await remove();
  }, [remove, songId]);

  const nextRef = useRef(wanted);
  useEffect(() => {
    nextRef.current = wanted;
  }, [wanted]);
  const remix = useCallback(() => {
    queue.current = queue.current
      .then(async () => {
        const s = slot.current;
        const to = nextRef.current;
        if (!engine || !s?.song || !to || s.songId !== to.songId) return;
        s.mutes = to.mutes(s.song.parts);
        await engine.call('part.mix', {
          project: s.project,
          parts: mixParams(s.song.parts, s.mutes),
        });
      })
      .catch(() => {});
  }, [engine]);

  // Leaving the workspace takes both out.
  useEffect(
    () => () => {
      newest.current += 1;
      void remove();
      if (engine && ringingRef.current !== null)
        void engine
          .call('project.remove', { id: ringingRef.current })
          .catch(() => {});
    },
    [engine, remove],
  );

  return {
    state:
      next === null ? 'none' : !possible ? 'cannot' : (mine?.state ?? 'none'),
    reserved: wentOn || (ready && at === 'next'),
    wentOn,
    known,
    learn: useCallback(
      (id, song) =>
        setKnown((k) => (k?.songId === id ? knownOf(k.songId, song) : k)),
      [],
    ),
    take,
    drop,
    remix,
  };
}
