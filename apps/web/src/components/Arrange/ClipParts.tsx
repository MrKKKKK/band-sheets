/**
 * What editing a clip beyond moving and trimming it shows in the arrange
 * view (D14, #335, docs/clip-edit-design.md §7; canvas 「ICE デスクトップUI
 * 案」 › ClipSplit, ClipDupFine, ClipEntry): where a cut or a drag would go,
 * and the clip's own menu.
 */
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useT } from '../../hooks/useT';
import { xOfTick, type ArrangeBar, type ArrangeClip } from '../../lib/arrange';
import { splitClip } from '../../lib/clipEdit';
import { offBeat } from '../../lib/clipWords';
import type { EngineSong } from '../../lib/engine/songParts';
import type { TimelineClip } from '../../lib/timeline';
import styles from './ClipParts.module.css';

/** Where the clip under the pointer would be cut, or a fine drag puts it. */
export function PlaceMark({
  x,
  cut = false,
  fine,
  children,
}: {
  x: number;
  cut?: boolean;
  fine: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={`${styles.mark} ${cut ? styles.cut : ''}`}
      style={{ left: x }}
      aria-hidden="true"
      data-fine={fine || undefined}
      data-testid={cut ? 'clip-cut' : 'clip-place'}
    >
      <span className={styles.markLabel}>{children}</span>
    </span>
  );
}

/** The fine marks under the bar numbers, a bar around `tick`. */
export function FineMarks({
  bars,
  tick,
  zoom,
}: {
  bars: readonly ArrangeBar[];
  tick: number;
  zoom: number;
}) {
  const at = bars.findIndex((b) => tick < b.tick + b.ticks);
  const near = at < 0 ? [] : bars.slice(Math.max(0, at - 1), at + 2);
  return (
    <span className={styles.fine} aria-hidden="true" data-testid="fine-marks">
      {near.flatMap((b) => {
        // Sixteenths of a beat down to quarters, as many as there is room for.
        const parts =
          [16, 8, 4, 2].find((n) => xOfTick(b.beatTicks / n, zoom) >= 4) ?? 1;
        const step = b.beatTicks / parts;
        return Array.from({ length: Math.round(b.ticks / step) }, (_, i) => (
          <i
            key={`${b.bar}-${i}`}
            style={{ left: xOfTick(b.tick + i * step, zoom) }}
          />
        ));
      })}
    </span>
  );
}

interface ClipMenuItem {
  key: string;
  label: string;
  /** Its key on the clip, as shown. */
  keys?: string;
  /** Cannot be done now; the reason is shown below it. */
  disabled?: boolean;
  reason?: string;
  /** A switch: what it is now. */
  checked?: boolean;
  /** Edits nothing: can be used while the menu is `locked`. */
  always?: boolean;
  onChoose(): void;
}

/**
 * A clip's menu at the pointer (or under the clip, by the keyboard). The
 * items that cannot be used are there too, gray and with the reason.
 */
function ClipMenu({
  x,
  y,
  label,
  locked,
  groups,
  onClose,
}: {
  x: number;
  y: number;
  label: string;
  /** Why nothing can be edited now (recording), above the items. */
  locked?: string;
  groups: readonly (readonly ClipMenuItem[])[];
  /** `back` = the focus goes back to the clip. */
  onClose(back: boolean): void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  const [at, setAt] = useState({ x, y });
  // Kept whole within the window.
  useLayoutEffect(() => {
    const r = menu.current?.getBoundingClientRect();
    if (!r) return;
    setAt({
      x: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
  }, [x, y]);
  const items = () => [
    ...(menu.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ??
      []),
  ];
  useEffect(() => {
    const all = items();
    (
      all.find((i) => i.getAttribute('aria-disabled') !== 'true') ?? all[0]
    )?.focus();
    const away = (e: Event) => {
      if (!menu.current?.contains(e.target as Node)) close.current(false);
    };
    const gone = () => close.current(false);
    // Before anything there can keep the event to itself.
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('wheel', away, { passive: true, capture: true });
    window.addEventListener('blur', gone);
    window.addEventListener('resize', gone);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('wheel', away, true);
      window.removeEventListener('blur', gone);
      window.removeEventListener('resize', gone);
    };
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    // Nothing of it is the view's or the workspace's (Space plays there).
    e.stopPropagation();
    const all = items();
    const now = all.indexOf(document.activeElement as HTMLElement);
    const to = {
      ArrowDown: (now + 1) % all.length,
      ArrowUp: now <= 0 ? all.length - 1 : now - 1,
      Home: 0,
      End: all.length - 1,
    }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      all[to]?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      onClose(true);
    }
  };
  return (
    <div
      ref={menu}
      className={styles.menu}
      style={{ left: at.x, top: at.y }}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      data-testid="clip-menu"
    >
      {locked ? (
        <p className={styles.menuNote}>
          <span aria-hidden="true">● </span>
          {locked}
        </p>
      ) : null}
      {groups.map((group, i) => (
        <Fragment key={i}>
          {i > 0 ? <hr className={styles.line} /> : null}
          {group.map((item) => {
            const off = item.disabled || (locked && !item.always);
            return (
              <button
                key={item.key}
                type="button"
                role={
                  item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'
                }
                aria-checked={item.checked}
                aria-disabled={off ? true : undefined}
                tabIndex={-1}
                onClick={() => {
                  if (off) return;
                  // What it does may put the focus elsewhere.
                  onClose(true);
                  item.onChoose();
                }}
              >
                <span className={styles.itemName}>
                  {item.checked ? <span aria-hidden="true">✓ </span> : null}
                  {item.label}
                  {item.disabled && item.reason && !locked ? (
                    <small>{item.reason}</small>
                  ) : null}
                </span>
                {item.keys ? <kbd>{item.keys}</kbd> : null}
              </button>
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}

const NO_IDS: ReadonlySet<string> = new Set();

/** What can be done with a clip, by its menu. */
export function ClipActionsMenu({
  clip: c,
  song,
  at,
  playhead,
  recording,
  onOpenRoll,
  onSplit,
  onDuplicate,
  onBeat,
  onMute,
  onDelete,
  onClose,
}: {
  clip: ArrangeClip;
  song: EngineSong;
  /** In the window; `tick` = where on the clip (none by the keyboard). */
  at: { x: number; y: number; tick?: number };
  playhead: number;
  recording: boolean;
  onOpenRoll?(clip: TimelineClip): void;
  /** Without `tick` at the playhead. */
  onSplit(id: string, tick?: number): void;
  onDuplicate(id: string): void;
  onBeat(c: ArrangeClip): void;
  onMute(clip: TimelineClip): void;
  onDelete(clip: TimelineClip): void;
  onClose(back: boolean): void;
}) {
  const t = useT();
  const { clip } = c.place;
  const cuts = (tick: number) => splitClip(c, song, tick, NO_IDS) !== undefined;
  const here = at.tick;
  const groups: ClipMenuItem[][] = [
    c.midi && onOpenRoll
      ? [
          {
            key: 'roll',
            label: t('arrange.inspector.openRoll'),
            // Looking is possible while recording too.
            always: true,
            onChoose: () => onOpenRoll(clip),
          },
        ]
      : [],
    [
      ...(here === undefined
        ? []
        : [
            {
              key: 'here',
              label: t('arrange.menu.here'),
              keys: t('arrange.menu.ctrlClick'),
              disabled: !cuts(here),
              reason: t('arrange.split.noBeat'),
              onChoose: () => onSplit(clip.id, here),
            },
          ]),
      {
        key: 'split',
        label: t('arrange.menu.split'),
        keys: 'S',
        disabled: !cuts(playhead),
        reason: t('arrange.split.outside', { clip: clip.id }),
        onChoose: () => onSplit(clip.id),
      },
      {
        key: 'duplicate',
        label: t('arrange.menu.duplicate'),
        keys: 'Ctrl+D',
        onChoose: () => onDuplicate(clip.id),
      },
    ],
    [
      {
        key: 'beat',
        label: t('arrange.clip.toBeat'),
        disabled: offBeat(song, c.tick) === undefined,
        reason: t('arrange.menu.onBeat'),
        onChoose: () => onBeat(c),
      },
    ],
    [
      {
        key: 'mute',
        label: t('arrange.clip.mute'),
        keys: 'M',
        checked: Boolean(clip.mute),
        onChoose: () => onMute(clip),
      },
      {
        key: 'delete',
        label: t('arrange.clip.delete'),
        keys: 'Delete',
        onChoose: () => onDelete(clip),
      },
    ],
  ];
  return (
    <ClipMenu
      x={at.x}
      y={at.y}
      label={t('arrange.menu.label', { clip: clip.id })}
      locked={recording ? t('arrange.edit.recording') : undefined}
      groups={groups.filter((g) => g.length > 0)}
      onClose={onClose}
    />
  );
}
