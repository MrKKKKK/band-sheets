/**
 * The performance panel in its own window (D5-3c, #231; canvas
 * 「ICE デスクトップUI案」 › Popout): `#/popout`, opened by the session
 * mode's 「⧉ ポップアウト」 (`main.tsx` renders this instead of Root, so the
 * window runs no sync, engine or MIDI poll of its own).
 *
 * Everything comes from the main window over the channel
 * (`lib/popout/popout.ts`): the song (shown in the `Viewer`), the
 * transport (the position, the section chips and the song's progress) and
 * the viewer's MIDI actions (given to the viewer through a `MidiContext` of
 * its own). A section chip asks the main window to seek. 「常に手前」 /
 * 「全画面」 / 「⇲ 元の窓に戻す」 are the window's (`popout_*`); closing it
 * shows the viewer in the main window again.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { NextSongLine } from '../components/Session/NextSongLine';
import { SessionStrip } from '../components/Session/SessionStrip';
import { Viewer } from '../components/Viewer/Viewer';
import {
  MidiContext,
  type MidiAccepts,
  type MidiHub,
  type MidiListener,
} from '../hooks/useMidiActions';
import { useT } from '../hooks/useT';
import { barBeatTick } from '../lib/engine/audioSettings';
import type { MidiCommands } from '../lib/midi/midi';
import { parseSong } from '../lib/parseSong';
import {
  panelChannel,
  type ChannelFactory,
  type PanelMessage,
  type PopoutCommands,
  type PopoutSet,
  type PopoutTransport,
} from '../lib/popout/popout';
import type { KeyValueStorage } from '../lib/storage';
import type { ViewerClock } from '../components/Viewer/viewerClock';
import styles from './PopoutScreen.module.css';

export type PopoutScreenProps = {
  popout: PopoutCommands | null;
  storage: KeyValueStorage | null;
  /** Tests: the channels between the windows. */
  channels?: ChannelFactory;
  clock?: ViewerClock;
};

const noMidi = () => Promise.reject(new Error('演奏パネルの窓では使えません'));
/** The panel never runs a poll or the settings page. */
const PANEL_MIDI: MidiCommands = {
  devices: noMidi,
  inputs: noMidi,
  mappings: noMidi,
  learn: noMidi,
  cancelLearn: noMidi,
  clear: noMidi,
  nextAction: noMidi,
  monitor: noMidi,
};

export function PopoutScreen({
  popout,
  storage,
  channels,
  clock,
}: PopoutScreenProps) {
  const t = useT();
  const [song, setSong] = useState<{
    songId: string;
    title: string;
    text: string;
    set?: PopoutSet;
  } | null>(null);
  const [transport, setTransport] = useState<PopoutTransport | null>(null);
  const [onTop, setOnTop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [error, setError] = useState('');
  const send = useRef<(m: PanelMessage) => void>(() => {});
  const listeners = useRef<{ listener: MidiListener; accepts: MidiAccepts }[]>(
    [],
  );
  const hub = useMemo<MidiHub>(
    () => ({
      commands: PANEL_MIDI,
      listen(listener, accepts) {
        const entry = { listener, accepts };
        listeners.current = [...listeners.current, entry];
        return () => {
          listeners.current = listeners.current.filter((l) => l !== entry);
        };
      },
    }),
    [],
  );

  useEffect(() => {
    const ch = panelChannel(channels);
    send.current = (m) => ch.post(m);
    const unlisten = ch.listen((m) => {
      if (m.type === 'song') setSong(m);
      else if (m.type === 'transport') setTransport(m.transport);
      else
        listeners.current
          .findLast((l) => l.accepts(m.action))
          ?.listener(m.action, 'down');
    });
    ch.post({ type: 'hello' });
    const bye = () => ch.post({ type: 'bye' });
    window.addEventListener('pagehide', bye);
    return () => {
      window.removeEventListener('pagehide', bye);
      unlisten();
      ch.close();
      send.current = () => {};
    };
  }, [channels]);

  // 「常に手前」 as kept, and whether the window is full screen: read at
  // the start and after each resize (the window may change by other means).
  useEffect(() => {
    if (!popout) return;
    let gone = false;
    const read = (first: boolean) =>
      popout
        .settings()
        .then((s) => {
          if (gone) return;
          if (first) setOnTop(s.onTop);
          setFullscreen(s.fullscreen);
        })
        .catch(() => {});
    void read(true);
    const onResize = () => void read(false);
    window.addEventListener('resize', onResize);
    return () => {
      gone = true;
      window.removeEventListener('resize', onResize);
    };
  }, [popout]);

  useEffect(() => {
    document.title = song
      ? t('popout.windowTitle', { title: song.title })
      : t('popout.brand');
  }, [song, t]);

  const parsed = useMemo(() => (song ? parseSong(song.text) : null), [song]);
  const run = async (action: () => Promise<void>) => {
    setError('');
    try {
      await action();
    } catch (e) {
      setError(t('popout.actionFailed', { message: String(e) }));
    }
  };
  const close = () => void run(async () => popout?.close());
  const keyTime = transport
    ? t('popout.keyTime', {
        key: transport.key ?? '—',
        time: transport.timeSig ?? '—/—',
      })
    : '';

  return (
    <div
      className={`${styles.screen} ${song?.set ? styles.inSet : ''}`}
      data-testid="popout-screen"
    >
      <header className={styles.top}>
        <span className={styles.brand}>{t('popout.brand')}</span>
        <span
          className={styles.position}
          aria-label={t('workspace.transport.position')}
          data-testid="popout-position"
        >
          {transport
            ? barBeatTick(transport.seconds, transport.bpm, transport.beats)
            : '—'}
        </span>
        <span className={styles.tempo}>
          {transport ? `♩${Math.round(transport.bpm)}` : '♩—'}
        </span>
        {song ? (
          <span className={styles.song} title={song.title}>
            {song.title}
            <span className={styles.keyTime}>{keyTime}</span>
          </span>
        ) : (
          <span className={styles.song} />
        )}
        <label className={styles.onTop}>
          <input
            type="checkbox"
            checked={onTop}
            disabled={!popout}
            onChange={(e) => {
              const on = e.target.checked;
              void run(async () => {
                await popout?.setOnTop(on);
                setOnTop(on);
              });
            }}
          />
          {t('popout.onTop')}
        </label>
        <button
          type="button"
          aria-pressed={fullscreen}
          disabled={!popout}
          onClick={() =>
            void run(async () => {
              await popout?.setFullscreen(!fullscreen);
              setFullscreen(!fullscreen);
            })
          }
        >
          {t('popout.fullscreen')}
        </button>
        <button type="button" disabled={!popout} onClick={close}>
          {t('popout.return')}
        </button>
      </header>
      <div className={styles.strip}>
        <SessionStrip
          sections={transport?.sections ?? []}
          current={transport?.current ?? -1}
          progress={transport?.progress ?? 0}
          onSeek={(s) => send.current({ type: 'seek', tick: s.startTick })}
        />
      </div>
      <main className={styles.view}>
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
        {song && parsed ? (
          <MidiContext.Provider value={hub}>
            <Viewer
              key={
                song.set ? `${song.songId}:${song.set.context.at}` : song.songId
              }
              set={
                song.set
                  ? {
                      ...song.set.context,
                      after: { kind: 'card', seconds: null },
                      onGo: (at) => send.current({ type: 'go', at }),
                      ownFullscreen: true,
                    }
                  : undefined
              }
              song={parsed}
              songId={song.songId}
              storage={storage}
              onExit={close}
              backLabel={t('popout.viewerBack')}
              clock={clock}
            />
          </MidiContext.Provider>
        ) : (
          <p className={styles.waiting} role="status">
            {t('popout.waiting')}
          </p>
        )}
      </main>
      {song?.set ? (
        <NextSongLine
          next={song.set.next}
          pedal={song.set.pedal}
          note={transport?.nextNote}
          waiting={transport?.waiting}
        />
      ) : null}
    </div>
  );
}
