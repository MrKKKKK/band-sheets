/**
 * The open song's key for the visualizer's window (#342), which does not
 * know the song: the main window sends it over a `BroadcastChannel`, like
 * the pop-out panel's messages, when the window asks and when it changes.
 */
import { useEffect, useRef, useState } from 'react';
import {
  browserChannel,
  openChannel,
  typeOf,
  type ChannelFactory,
} from '../lib/popout/popout';

export const VISUALIZER_CHANNEL = 'band-sheets:visualizer';

/** `key` as `parseKey` reads it; null = no song, or no key. */
type KeyMessage = { type: 'key'; key: string | null };
type HelloMessage = { type: 'hello' };

const isKey = (m: unknown): m is KeyMessage => {
  if (typeOf(m) !== 'key') return false;
  const { key } = m as { key?: unknown };
  return key === null || typeof key === 'string';
};
const isHello = (m: unknown): m is HelloMessage => typeOf(m) === 'hello';

/** The main window's end; `on` = there may be a visualizer. */
export function useSendSongKey(
  key: string | null,
  on: boolean,
  factory: ChannelFactory = browserChannel,
): void {
  const live = useRef(key);
  const send = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!on) return;
    const channel = openChannel<KeyMessage, HelloMessage>(
      VISUALIZER_CHANNEL,
      isHello,
      factory,
    );
    const post = () => channel.post({ type: 'key', key: live.current });
    // Also when the page is loaded again.
    const gone = () => channel.post({ type: 'key', key: null });
    const unlisten = channel.listen(post);
    window.addEventListener('pagehide', gone);
    send.current = post;
    return () => {
      send.current = null;
      window.removeEventListener('pagehide', gone);
      unlisten();
      gone();
      channel.close();
    };
  }, [on, factory]);
  // After the channel is open.
  useEffect(() => {
    live.current = key;
    send.current?.();
  }, [key, on, factory]);
}

/** The visualizer's end. */
export function useSongKey(
  factory: ChannelFactory = browserChannel,
): string | null {
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    const channel = openChannel<HelloMessage, KeyMessage>(
      VISUALIZER_CHANNEL,
      isKey,
      factory,
    );
    const unlisten = channel.listen((m) => setKey(m.key));
    channel.post({ type: 'hello' });
    return () => {
      unlisten();
      channel.close();
    };
  }, [factory]);
  return key;
}
