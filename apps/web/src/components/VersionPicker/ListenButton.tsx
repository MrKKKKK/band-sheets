import { useT } from '../../hooks/useT';
import type { AuditionState, VersionPlayer } from '../../lib/engine/audition';
import { Button } from '../Button/Button';
import styles from './MidiVersions.module.css';

/** Plays the version `line` alone, or stops it. */
export function ListenButton({
  player,
  heard,
  line,
  name,
  disabled = false,
}: {
  player: VersionPlayer;
  heard: AuditionState;
  line: string;
  name: string;
  disabled?: boolean;
}) {
  const t = useT();
  const plays = heard.playing === line;
  const label = t(plays ? 'versions.midi.listenStop' : 'versions.midi.listen');
  return (
    <Button
      className={styles.listen}
      disabled={!heard.ready || disabled}
      aria-label={`${name}: ${label}`}
      onClick={() => (plays ? player.stop() : player.play(line))}
    >
      {label}
    </Button>
  );
}
