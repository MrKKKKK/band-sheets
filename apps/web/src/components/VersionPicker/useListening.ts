/** 「▶ これを聞く」 of the version picker: what plays, and putting it back. */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useT } from '../../hooks/useT';
import type { AuditionState, VersionPlayer } from '../../lib/engine/audition';

const SILENT: AuditionState = { ready: false, playing: null, error: null };
const NOBODY = () => () => {};

export function useListening(
  /** Null = no 「▶ これを聞く」. */
  player: VersionPlayer | null,
  /** A version was chosen: nothing plays any more. */
  done: boolean,
  /** Says a text in the dialog's live region. */
  onSay: (text: string) => void,
): { heard: AuditionState; trouble: string } {
  const t = useT();
  const heard = useSyncExternalStore(
    player?.subscribe ?? NOBODY,
    player?.get ?? (() => SILENT),
  );
  // Another place, a choice made, the dialog closed: the song is put back.
  useEffect(() => {
    if (!player || done) return;
    return () => player.stop();
  }, [player, done]);
  const { error } = heard;
  const trouble =
    error === null
      ? ''
      : error === 'cannot'
        ? t('versions.midi.listenCannot')
        : error === 'waiting'
          ? t('versions.midi.listenWaiting')
          : t('versions.midi.listenFailed', { error: error.message });
  const sayRef = useRef(onSay);
  useEffect(() => {
    sayRef.current = onSay;
  });
  useEffect(() => {
    if (trouble) sayRef.current(trouble);
  }, [trouble]);
  return { heard, trouble };
}
