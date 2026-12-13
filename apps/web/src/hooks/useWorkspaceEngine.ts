/**
 * The workspace's transport on the audio engine (#231, D5-1b): reads the
 * engine's state while the frame is shown (faster while playing), starts the
 * engine on the first ▶, keeps its tempo in step with the open song, and
 * sends play / stop / seek / loop / click. Leaving the workspace stops the
 * playback.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_TEMPO } from '../lib/autoScroll';
import { beatsPerBar, loopRange } from '../lib/engine/audioSettings';
import type {
  EngineCommands,
  EngineMethod,
  EngineStatus,
} from '../lib/engine/engine';
import { useT } from './useT';

export const IDLE_EVERY_MS = 500;
export const PLAYING_EVERY_MS = 50;

export type WorkspaceEngine = {
  status: EngineStatus | null;
  playing: boolean;
  bpm: number;
  beats: number;
  /** The last failure, for the status line and the live region. */
  message: string;
  play(): void;
  stop(): void;
  toStart(): void;
  setClick(on: boolean): void;
  /** Inclusive bars; `null` turns the loop off. */
  setLoop(range: { first: number; last: number } | null): void;
};

export function useWorkspaceEngine(
  engine: EngineCommands | null,
  song: { tempo?: number; timeSig?: string },
): WorkspaceEngine {
  const t = useT();
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [message, setMessage] = useState('');
  const bpm = song.tempo ?? DEFAULT_TEMPO;
  const beats = beatsPerBar(song.timeSig);
  const running = status?.state === 'running';
  const playing = Boolean(running && status?.meters?.playing);
  const playingRef = useRef(false);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    if (!engine) return;
    let cancelled = false;
    const read = () =>
      engine
        .status()
        .then((s) => {
          if (!cancelled) setStatus(s);
        })
        .catch(() => {});
    void read();
    const timer = window.setInterval(
      () => void read(),
      playing ? PLAYING_EVERY_MS : IDLE_EVERY_MS,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [engine, playing]);

  // The open song's tempo, whenever the engine runs or the song changes.
  useEffect(() => {
    if (!engine || !running) return;
    void engine
      .call('transport.tempo', { bpm, beatsPerBar: beats })
      .catch(() => {});
  }, [engine, running, bpm, beats]);

  // Leaving the workspace stops the sound.
  useEffect(
    () => () => {
      if (engine && playingRef.current) {
        void engine.call('transport.stop').catch(() => {});
      }
    },
    [engine],
  );

  const send = useCallback(
    async (method: EngineMethod, params?: Record<string, unknown>) => {
      if (!engine) return;
      try {
        let s = status;
        if (s?.state !== 'running') {
          s = await engine.start();
          setStatus(s);
          if (s.state !== 'running') throw new Error(s.lastExit ?? s.state);
          await engine.call('transport.tempo', { bpm, beatsPerBar: beats });
        }
        await engine.call(method, params);
        setStatus(await engine.status());
        setMessage('');
      } catch (e) {
        setMessage(t('audio.callFailed', { error: String(e) }));
      }
    },
    [engine, status, bpm, beats, t],
  );

  return {
    status,
    playing,
    bpm,
    beats,
    message,
    play: () => void send('transport.play'),
    stop: () => void send('transport.stop'),
    toStart: () => void send('transport.seek', { seconds: 0 }),
    setClick: (on) => void send('transport.click', { on }),
    setLoop: (range) => {
      if (!range) {
        void send('transport.loop', { on: false });
        return;
      }
      const r = loopRange(range.first, range.last);
      if (r) void send('transport.loop', { on: true, ...r });
    },
  };
}
