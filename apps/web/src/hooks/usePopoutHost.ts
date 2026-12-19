/**
 * The main window's side of the pop-out performance panel (D5-3c, #231):
 * while `open`, sends the panel the song (on its hello and on every change)
 * and the transport (when it changes), runs its seeks, and notices when its
 * window went away (its 「bye」, then `popout_is_open`; also every second, in
 * case the page could not say it). `open` turning false or the frame going
 * closes the window.
 */
import { useEffect, useRef } from 'react';
import type { SongTextSource } from '../lib/engine/songText';
import {
  hostChannel,
  type ChannelFactory,
  type HostMessage,
  type PopoutCommands,
  type PopoutTransport,
} from '../lib/popout/popout';

export const POPOUT_CHECK_MS = 1000;

function sendSong(
  ch: { post(message: HostMessage): void },
  {
    songText,
    songId,
    title,
  }: { songText: SongTextSource | null; songId: string | null; title: string },
) {
  const text = songText?.get();
  if (songId && typeof text === 'string')
    ch.post({ type: 'song', songId, title, text });
}
/** After a 「bye」: long enough for a reload to come back. */
export const BYE_CHECK_MS = 500;

export interface PopoutHostOptions {
  popout: PopoutCommands | null;
  open: boolean;
  /** The window went away by itself (its ×, 「元の窓に戻す」). */
  onClosed(): void;
  songText: SongTextSource | null;
  songId: string | null;
  title: string;
  transport: PopoutTransport;
  onSeek(tick: number): void;
  channels?: ChannelFactory;
}

export function usePopoutHost({
  popout,
  open,
  onClosed,
  songText,
  songId,
  title,
  transport,
  onSeek,
  channels,
}: PopoutHostOptions): { post(message: HostMessage): void } {
  const live = useRef({ onClosed, songText, songId, title, transport, onSeek });
  useEffect(() => {
    live.current = { onClosed, songText, songId, title, transport, onSeek };
  });
  const channel = useRef<ReturnType<typeof hostChannel> | null>(null);
  const active = open && popout !== null;

  useEffect(() => {
    if (!active || !popout) return;
    const ch = hostChannel(channels);
    channel.current = ch;
    let stopped = false;
    const check = async () => {
      try {
        if (!(await popout.isOpen()) && !stopped) live.current.onClosed();
      } catch {
        // No answer this time: the next check asks again.
      }
    };
    let byeTimer: ReturnType<typeof setTimeout> | undefined;
    const unlisten = ch.listen((m) => {
      if (m.type === 'hello') {
        sendSong(ch, live.current);
        ch.post({ type: 'transport', transport: live.current.transport });
      } else if (m.type === 'seek') {
        live.current.onSeek(m.tick);
      } else {
        clearTimeout(byeTimer);
        byeTimer = setTimeout(() => void check(), BYE_CHECK_MS);
      }
    });
    const timer = setInterval(() => void check(), POPOUT_CHECK_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(byeTimer);
      unlisten();
      ch.close();
      channel.current = null;
      void popout.close().catch(() => {});
    };
  }, [active, popout, channels]);

  // The song: now (the panel may have said hello before this end listened,
  // or the song or its title changed) and on every change of its text. Runs
  // after the effect above opened the channel.
  useEffect(() => {
    const ch = channel.current;
    if (!active || !ch) return;
    const send = () => sendSong(ch, { songText, songId, title });
    send();
    return songText?.subscribe(send);
  }, [active, songText, songId, title]);

  const sent = useRef('');
  const json = active ? JSON.stringify(transport) : '';
  useEffect(() => {
    if (!active) {
      sent.current = '';
      return;
    }
    if (json === sent.current) return;
    sent.current = json;
    channel.current?.post({
      type: 'transport',
      transport: JSON.parse(json) as PopoutTransport,
    });
  }, [active, json]);

  return {
    post: (message) => channel.current?.post(message),
  };
}
