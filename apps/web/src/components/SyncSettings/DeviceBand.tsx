import type { DesktopDevice } from '../../lib/sync/desktopSync';
import { deviceLabel } from '../../lib/sync/desktopFolder';
import { Button } from '../Button/Button';
import styles from './DeviceBand.module.css';

export type DeviceBandProps =
  | {
      /** Devices announced in the folder that are not mine (yet). */
      kind: 'unregistered';
      devices: readonly DesktopDevice[];
      onRegister: (device: DesktopDevice) => void;
      /** 「あとで」: hidden until the list changes. */
      onLater: () => void;
    }
  | {
      /** This device writes no mainline yet (#156 C2, step 1 of registering). */
      kind: 'waiting';
      code: string;
      onOpenSettings: () => void;
    }
  | {
      /** Songs received from a linked desktop (#162, the web app). */
      kind: 'received';
      count: number;
      /** The desktop's name when one desktop is linked. */
      from?: string;
      onClose: () => void;
    };

/** A band under the desktop list's top bar about devices (issue #156 C2). */
export function DeviceBand(props: DeviceBandProps) {
  if (props.kind === 'received')
    return (
      <div
        className={`${styles.band} ${styles.info}`}
        role="status"
        data-testid="device-band-received"
      >
        <p>
          {props.from ? `「${props.from}」` : 'デスクトップ'}から {props.count}{' '}
          曲を受け取りました。
        </p>
        <Button onClick={props.onClose}>閉じる</Button>
      </div>
    );
  if (props.kind === 'waiting')
    return (
      <div
        className={`${styles.band} ${styles.info}`}
        data-testid="device-band-waiting"
      >
        <p>
          この端末はまだ本線に登録されていません。曲は開けますが、編集は「提案」として届きます。自分の別の端末の「同期・端末」で、この端末のコード{' '}
          <span className={styles.code}>{props.code}</span>{' '}
          を照らし合わせて登録すると、本線を直接書けるようになります。
        </p>
        <Button onClick={props.onOpenSettings}>同期・端末を開く</Button>
      </div>
    );
  const [first] = props.devices;
  if (!first) return null;
  const more = props.devices.length - 1;
  return (
    <div
      className={`${styles.band} ${styles.warning}`}
      data-testid="device-band-unregistered"
    >
      <p>
        未登録の端末が {props.devices.length} 台見つかりました：「
        {deviceLabel(first)}」（
        <span className={styles.code}>{first.code}</span>）
        {more > 0 ? `ほか ${more} 台` : ''}
        。自分の別の端末なら、本線の書き手に登録できます。
      </p>
      <Button variant="primary" onClick={() => props.onRegister(first)}>
        確かめて登録する
      </Button>
      <Button onClick={props.onLater}>あとで</Button>
    </div>
  );
}
