/**
 * The setlist bar under the viewer's toolbar while a setlist plays (#186;
 * canvas 「セットリストの画面案（Web 版）」 boards 5, 8): ‹ the previous
 * song / 「<name> ・ n / N 曲目 ▾」 (the list of songs to jump to) and
 * this setlist's chips / the next song ›. Missing songs are skipped by
 * 前 / 次 and cannot be chosen in the list.
 */
import { useRef, useState } from 'react';
import type { SetPlayContext } from '../../lib/setPlay';
import { Button } from '../Button/Button';
import { Popover, PopoverAnchor } from '../Popover/Popover';
import styles from './SetBar.module.css';

export type SetBarProps = {
  set: SetPlayContext;
  /** 「移調 −2 ・ キー A♭（セットリスト）」, 「テンポ 90（セットリスト）」. */
  chips: readonly string[];
  onGo: (at: number) => void;
};

export function SetBar({ set, chips, onGo }: SetBarProps) {
  const [open, setOpen] = useState(false);
  const listBtnRef = useRef<HTMLButtonElement>(null);
  const go = (at: number) => {
    setOpen(false);
    onGo(at);
  };
  return (
    <nav
      className={styles.bar}
      aria-label={`${set.kindLabel}の曲`}
      data-testid="set-bar"
    >
      <span className={styles.side}>
        {set.prev && (
          <Button
            variant="secondary"
            className={styles.step}
            aria-label={`前の曲: ${set.prev.at} 曲目「${set.prev.title}」`}
            onClick={() => go(set.prev!.at)}
          >
            <span className={styles.fixed}>‹ 前の曲</span>
            <span className={styles.stepTitle}>: {set.prev.title}</span>
          </Button>
        )}
      </span>
      <span className={styles.middle}>
        <PopoverAnchor>
          <Button
            ref={listBtnRef}
            variant="ghost"
            className={styles.where}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <strong className={styles.name}>{set.name}</strong>
            <span>
              ・ {set.at} / {set.total} 曲目
            </span>
            <span aria-hidden="true">▾</span>
          </Button>
          <Popover
            open={open}
            onClose={() => setOpen(false)}
            anchorRef={listBtnRef}
            aria-label="曲へ飛ぶ"
            className={styles.popover}
          >
            <p className={styles.hint}>
              曲を選ぶと、その曲の頭から（移調・テンポはこの
              {set.kindLabel}の設定）
            </p>
            <ol className={styles.list}>
              {set.list.map((item) => (
                <li key={item.at}>
                  <button
                    type="button"
                    className={styles.item}
                    aria-current={item.current || undefined}
                    disabled={item.missing}
                    onClick={() => go(item.at)}
                    data-testid={`set-jump-${item.at}`}
                  >
                    <span className={styles.num}>{item.at}</span>
                    <strong className={styles.title}>{item.title}</strong>
                    {item.detail && (
                      <span className={styles.detail}>{item.detail}</span>
                    )}
                  </button>
                </li>
              ))}
            </ol>
          </Popover>
        </PopoverAnchor>
        {chips.map((c) => (
          <span key={c} className={styles.chip}>
            {c}
          </span>
        ))}
      </span>
      <span className={`${styles.side} ${styles.end}`}>
        {set.next && (
          <Button
            variant="secondary"
            className={styles.step}
            aria-label={`次の曲: ${set.next.at} 曲目「${set.next.title}」`}
            onClick={() => go(set.next!.at)}
          >
            <span className={styles.fixed}>次の曲</span>
            <span className={styles.stepTitle}>: {set.next.title}</span>
            <span className={styles.fixed}>&nbsp;›</span>
          </Button>
        )}
      </span>
    </nav>
  );
}
