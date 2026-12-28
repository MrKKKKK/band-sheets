/**
 * A setlist going on by itself in the session mode (#240): when the song's
 * end is reached while it plays, the setlist's 「次の曲へ」 decides. With a
 * next song to start (`gap`, `count`, `attacca`) the song fades out, the
 * next one opens at once (so its sheet can be read during the gap) and
 * starts when the gap is over and it has been read; 止まって待つ and the
 * last song only stop. `attacca` is a move with the shortest break: only
 * when the engine does not go on by itself at the end (`reserved`,
 * `useNextSong`), which this then leaves alone.
 *
 * A move anywhere else, ▶, a take or leaving the setlist ends the wait.
 */
import { useEffect, useRef, useState } from 'react';
import type { SetPlayContext, SetStep } from '../lib/setPlay';
import { LEAVE_FADE_MS, type WorkspaceEngine } from './useWorkspaceEngine';

/** How long what still rings at a song's end fades, at most. */
export const END_FADE_MS = 1000;
/** The engine's longest count. */
export const MAX_COUNT_IN = 16;
const STEP_MS = 100;

interface Wait {
  from: number;
  next: SetStep;
  /** Epoch ms the next song starts at (0 = as soon as it has been read). */
  until: number;
  /** Beats counted before it. */
  countIn: number;
  /** The next song is the open one now. */
  arrived: boolean;
  /**
   * The last song was seen stopped: playing from now on is a ▶ (the meters
   * may still say `playing` for a moment after the stop).
   */
  quiet: boolean;
  /** Its ▶ was sent: the engine loads it, then plays or counts. */
  started: boolean;
}

export interface SetAdvance {
  /** The song about to start, and the seconds left (0 = being opened). */
  waiting: { title: string; seconds: number; started: boolean } | null;
  startNow(): void;
  cancel(): void;
}

export function useSetAdvance({
  set,
  audio,
  tick,
  endTick,
  looping,
  reserved = false,
  hasText,
  onGo,
  onStopped,
}: {
  /** The setlist in the session mode, else null. */
  set: SetPlayContext | null;
  audio: Pick<
    WorkspaceEngine,
    'playing' | 'counting' | 'recording' | 'song' | 'play' | 'leaveSong'
  >;
  tick: number;
  /** Where the song ends (0 = not known). */
  endTick: number;
  looping: boolean;
  /** The engine starts the next song at the end by itself. */
  reserved?: boolean;
  /** The open song's text is there (not still being opened). */
  hasText(): boolean;
  /** To the `at`-th song, fading this one; false = it did not move. */
  onGo(at: number, fadeMs: number): Promise<boolean>;
  /** The song ended and nothing starts by itself. */
  onStopped(next: SetStep | null): void;
}): SetAdvance {
  const [wait, setWait] = useState<Wait | null>(null);
  const [seconds, setSeconds] = useState(0);
  const at = set?.at ?? null;
  if (wait) {
    if (at === wait.next.at) {
      const sounding = audio.playing || audio.counting !== null;
      if (audio.recording || (wait.quiet && sounding)) setWait(null);
      else if (!wait.arrived || (!wait.quiet && !sounding))
        setWait({ ...wait, arrived: true, quiet: !sounding });
    } else if (wait.arrived || at !== wait.from) setWait(null);
  }

  const ended = () => {
    if (!set) return;
    const { next, after } = set;
    const gap = after.kind === 'card' ? after.seconds : 0;
    if (!next || gap === null) {
      void audio.leaveSong(END_FADE_MS);
      onStopped(next);
      return;
    }
    setSeconds(Math.ceil(gap));
    setWait({
      from: set.at,
      next,
      until: gap > 0 ? Date.now() + gap * 1000 : 0,
      countIn: after.kind === 'go' ? Math.min(MAX_COUNT_IN, after.countIn) : 0,
      arrived: false,
      quiet: false,
      started: false,
    });
    const fade = Math.min(END_FADE_MS, Math.max(LEAVE_FADE_MS, gap * 500));
    void onGo(next.at, fade).then((moved) => {
      if (!moved) setWait((w) => (w?.arrived ? w : null));
    });
  };
  // The setlist's song that was heard before its end: only playing up to
  // the end ends it, never a ▶ after it.
  const heard = useRef<number | null>(null);
  useEffect(() => {
    if (
      at === null ||
      !audio.playing ||
      audio.recording ||
      looping ||
      endTick <= 0
    ) {
      heard.current = null;
    } else if (tick < endTick) {
      heard.current = at;
    } else if (heard.current === at && !reserved) {
      heard.current = null;
      ended();
    }
  });

  const live = useRef({ audio, hasText });
  useEffect(() => {
    live.current = { audio, hasText };
  });
  // The song whose ▶ is still wanted while the engine loads it.
  const starting = useRef<number | null>(null);
  useEffect(() => {
    if (!wait) starting.current = null;
    if (!wait || wait.started) return;
    let read = 0;
    const timer = window.setInterval(() => {
      const left = wait.until - Date.now();
      setSeconds(Math.max(0, Math.ceil(left / 1000)));
      const now = live.current;
      // Read twice in a row: the last song's may still be shown once.
      read =
        wait.quiet && now.hasText() && now.audio.song !== null ? read + 1 : 0;
      if (left > 0 || read < 2) return;
      window.clearInterval(timer);
      const { at } = wait.next;
      starting.current = at;
      setWait({ ...wait, started: true });
      // Shown until it plays (or counts); a ▶ that failed is over.
      void now.audio
        .play(wait.countIn, () => starting.current === at)
        .then((ok) => {
          if (!ok) setWait((w) => (w?.started ? null : w));
        });
    }, STEP_MS);
    return () => window.clearInterval(timer);
  }, [wait]);

  return {
    waiting: wait && {
      title: wait.next.title,
      seconds,
      started: wait.started,
    },
    startNow: () => {
      setSeconds(0);
      setWait((w) => (w && !w.started ? { ...w, until: 0 } : w));
    },
    cancel: () => {
      starting.current = null;
      setWait(null);
    },
  };
}
