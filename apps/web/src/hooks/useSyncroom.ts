/**
 * Playing with SYNCROOM from the workspace (D8-4, #283;
 * docs/syncroom-design.md): starts and stops the sending, the amount sent,
 * and push to talk. The settings (channels, microphone, 練習音源) are the
 * audio page's; they are read again when it closes (`settingsOpen`).
 *
 * The connection is not the song's: another song or 制作 keeps it. Push to
 * talk is open only while something holds it (`hold`: the T key, the
 * button, a MIDI control or pedal) and is let go of when the window loses the focus, the session
 * mode ends (`session`), the bridge or the engine goes, and the frame does.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SEND,
  SEND_RATES,
  type EngineCommands,
  type EngineStatus,
  type SendSettings,
} from '../lib/engine/engine';
import {
  isDead,
  isTalkKey,
  syncroomState,
  type SyncroomState,
} from '../lib/engine/syncroom';
import { TALK_ACTION, type MidiTrigger } from '../lib/midi/midi';
import { useMidi, useMidiActions } from './useMidiActions';
import { useT } from './useT';

/** Shutting the microphone is tried this often when a call fails. */
const SHUT_TRIES = 3;

/** A failure whose message is the whole thing to say. */
class Said extends Error {}

export type Syncroom = {
  state: SyncroomState;
  /** The settings as last read; null before. */
  send: SendSettings | null;
  /** The bridge's file; null = not found, undefined = not read yet. */
  bridge: string | null | undefined;
  /** 「送る量」 as shown (dB). */
  gain: number;
  setGain(db: number): void;
  /** A start, stop, … is under way. */
  busy: boolean;
  /** Why the last one failed. */
  error: string;
  /** All answer whether it went well. */
  start(): Promise<boolean>;
  stop(): Promise<boolean>;
  /** Loads the bridge again (a crashed one: with the engine). */
  retry(): Promise<boolean>;
  pickBridge(): Promise<boolean>;
  /** Puts the output on 48 kHz. */
  toRate(): Promise<boolean>;
  talking: boolean;
  /** Push to talk can be used. */
  canTalk: boolean;
  /** The MIDI control mapped to push to talk. */
  talkControl: MidiTrigger | null;
  /** `source` (a key, the button) holds or lets go of push to talk. */
  hold(source: string, on: boolean): void;
};

export function useSyncroom(
  engine: EngineCommands | null,
  status: EngineStatus | null,
  refresh: () => Promise<void>,
  session: boolean,
  settingsOpen: boolean,
): Syncroom {
  const t = useT();
  const state = syncroomState(status);
  const active = session || state !== 'off';
  const [send, setSend] = useState<SendSettings | null>(null);
  const [bridge, setBridge] = useState<string | null | undefined>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');

  const read = useCallback(async () => {
    if (!engine) return { now: DEFAULT_SEND, path: null };
    const [audio, found] = await Promise.all([
      engine.audioSettings(),
      engine.sendBridge(),
    ]);
    const now = audio.send ?? DEFAULT_SEND;
    setSend(now);
    setBridge(found.path);
    return { now, path: found.path };
  }, [engine]);
  useEffect(() => {
    if (!engine || !active || settingsOpen) return;
    void (async () => {
      const { now, path } = await read();
      // Found since (its place was added in the settings): put it on.
      if (state !== 'missing' || !path) return;
      await engine.setSend(now);
      await refresh();
    })().catch(() => {});
  }, [engine, active, settingsOpen, read, state, refresh]);

  const run = async (work: (e: EngineCommands) => Promise<void>) => {
    if (!engine || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await work(engine);
      return true;
    } catch (e) {
      setError(
        e instanceof Said
          ? e.message
          : t('syncroom.failed', { error: String(e) }),
      );
      return false;
    } finally {
      await refresh().catch(() => {});
      busyRef.current = false;
      setBusy(false);
    }
  };

  // The amount sent while its slider moves: only the latest value waits.
  const [moving, setMoving] = useState<number | null>(null);
  const waiting = useRef<number | null>(null);
  const sending = useRef(false);
  const setGain = (db: number) => {
    if (!engine) return;
    setMoving(db);
    waiting.current = db;
    if (sending.current) return;
    sending.current = true;
    void (async () => {
      try {
        while (waiting.current !== null) {
          const gain = waiting.current;
          waiting.current = null;
          // Over the settings as they are now: the audio page changes them.
          const now = (await engine.audioSettings()).send ?? DEFAULT_SEND;
          await engine.setSend({ ...now, gain });
          setSend({ ...now, gain });
        }
        setError('');
      } catch (e) {
        waiting.current = null;
        setError(t('syncroom.failed', { error: String(e) }));
      } finally {
        sending.current = false;
        setMoving(null);
      }
    })();
  };

  // Push to talk: what is wanted, and one loop that brings the engine to
  // it, so a quick press and release never ends open.
  // A restarted engine has it shut; so has a bridge being loaded again.
  const canTalk =
    session &&
    !settingsOpen &&
    !busy &&
    status?.state === 'running' &&
    !isDead(state) &&
    send?.talk != null;
  const holders = useRef(new Set<string>());
  const [talking, setTalking] = useState(false);
  const told = useRef(false);
  const telling = useRef(false);
  const follow = useCallback(() => {
    const want = () => holders.current.size > 0;
    setTalking(want());
    if (!engine || telling.current) return;
    telling.current = true;
    void (async () => {
      let tries = 0;
      while (told.current !== want()) {
        const on = want();
        try {
          await engine.call('send.talk', { on });
          told.current = on;
          tries = 0;
        } catch {
          // Not opened: let go. Not shut: again (a dead engine is shut).
          if (on) holders.current.clear();
          tries += 1;
          if (on || tries >= SHUT_TRIES) told.current = false;
        }
      }
      telling.current = false;
      setTalking(want());
    })();
  }, [engine]);
  const canTalkRef = useRef(canTalk);
  useEffect(() => {
    canTalkRef.current = canTalk;
    if (canTalk) return;
    holders.current.clear();
    follow();
  }, [canTalk, follow]);
  const hold = useCallback(
    (source: string, on: boolean) => {
      if (on && !canTalkRef.current) return;
      if (on) holders.current.add(source);
      else if (!holders.current.delete(source)) return;
      follow();
    },
    [follow],
  );
  // A MIDI control or pedal, also while another window has the focus. One
  // without a release (a program change) opens and shuts by turns.
  useMidiActions(
    (_, phase) =>
      hold(
        'midi',
        phase === 'down' ||
          (phase === 'toggle' && !holders.current.has('midi')),
      ),
    (action) => action === TALK_ACTION,
  );
  // Which one it is; the settings may have changed it.
  const midi = useMidi();
  const [talkControl, setTalkControl] = useState<MidiTrigger | null>(null);
  useEffect(() => {
    if (!midi || !session || settingsOpen) return;
    let gone = false;
    midi
      .mappings()
      .then(({ mappings }) => {
        const m = mappings.find((x) => x.action === TALK_ACTION);
        if (!gone) setTalkControl(m?.trigger ?? null);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [midi, session, settingsOpen]);
  useEffect(() => {
    if (!canTalk) return;
    const letGo = () => {
      holders.current.clear();
      follow();
    };
    const onDown = (e: KeyboardEvent) => {
      if (isTalkKey(e)) {
        e.preventDefault();
        hold('key', true);
      }
    };
    // Wherever the focus went meanwhile.
    const onUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyT') hold('key', false);
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') letGo();
    };
    document.addEventListener('keydown', onDown);
    document.addEventListener('keyup', onUp);
    window.addEventListener('blur', letGo);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      document.removeEventListener('keydown', onDown);
      document.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', letGo);
      document.removeEventListener('visibilitychange', onHidden);
      letGo();
    };
  }, [canTalk, hold, follow]);

  return {
    state,
    send,
    bridge,
    gain: moving ?? send?.gain ?? 0,
    setGain,
    busy,
    error,
    start: () =>
      run(async (e) => {
        const { now } = await read();
        const s = await e.start();
        if (s.state !== 'running') throw new Error(s.lastExit ?? s.state);
        await e.setSend(now, true);
      }),
    stop: () =>
      run(async (e) => {
        await e.setSend((await read()).now, false);
      }),
    retry: () =>
      run(async (e) => {
        // A crashed one stays out until the engine is started again, which
        // also gets the sending back.
        if (state === 'crashed' || state === 'down') await e.restart();
        else {
          const { now } = await read();
          await e.setSend(now, false);
          await e.setSend(now, true);
        }
      }),
    pickBridge: () =>
      run(async (e) => {
        await e.pickBridge();
        // One already on takes the file chosen.
        await e.setSend((await read()).now);
      }),
    toRate: () =>
      run(async (e) => {
        const s = await e.setAudio({
          ...(await e.audioSettings()),
          sampleRate: 48000,
        });
        const rate = s.hello?.sampleRate;
        if (rate !== undefined && !SEND_RATES.includes(rate))
          throw new Said(t('syncroom.rate.windows'));
      }),
    talking,
    canTalk,
    talkControl,
    hold,
  };
}
