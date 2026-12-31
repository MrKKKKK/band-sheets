import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import styles from './Dialog.module.css';

/**
 * Open dialogs, oldest first. Only the newest handles Esc and Tab, so a
 * dialog opened over another (a confirm over the settings) closes alone.
 */
const stack: object[] = [];

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Tab stops once in a group of radio buttons: at the checked one. */
function tabStop(el: HTMLElement, all: readonly HTMLElement[]): HTMLElement {
  const isRadio = (x: HTMLElement): x is HTMLInputElement =>
    x instanceof HTMLInputElement && x.type === 'radio' && x.name !== '';
  if (!isRadio(el)) return el;
  const group = all.filter(isRadio).filter((x) => x.name === el.name);
  return group.find((x) => x.checked) ?? group[0];
}

export type DialogProps = {
  open: boolean;
  /** Esc. Backdrop clicks deliberately do NOT close (avoids lost choices). */
  onClose: () => void;
  title: ReactNode;
  /** Optional icon shown left of the title (decorative). */
  icon?: ReactNode;
  /** Rendered under the title; wired to aria-describedby. */
  description?: ReactNode;
  children?: ReactNode;
  /** Button row, right-aligned. */
  footer?: ReactNode;
  /** Element to focus on open; default = first focusable inside. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  size?: 'sm' | 'md' | 'lg';
  /**
   * Dark like the workspace's frame, and only `children`: `title` (a
   * string) names it, the content has its own headings and buttons.
   */
  frame?: boolean;
};

/**
 * Generic modal: role="dialog" + aria-modal, Tab cycles inside, Esc closes,
 * focus moves in on open and back to the previously focused element on close.
 */
export function Dialog({
  open,
  onClose,
  title,
  icon,
  description,
  children,
  footer,
  initialFocusRef,
  size = 'md',
  frame = false,
}: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    const root = ref.current;
    if (!root) return;
    const previous =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const focusables = () =>
      Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el, _, all) => el === tabStop(el, all),
      );
    (initialFocusRef?.current ?? focusables()[0] ?? root).focus();
    const token = {};
    stack.push(token);

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== token) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (active === first || active === root)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      stack.splice(stack.indexOf(token), 1);
      if (previous?.isConnected) previous.focus();
    };
    // initialFocusRef is a stable ref object; only (re)run on open/close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;
  if (frame)
    return createPortal(
      <div className={styles.backdrop}>
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label={String(title)}
          tabIndex={-1}
          className={styles.frame}
        >
          {children}
        </div>
      </div>,
      document.body,
    );
  return createPortal(
    <div className={styles.backdrop}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
        className={`${styles.dialog} ${styles[size]}`}
      >
        <div className={styles.head}>
          {icon ? (
            <span className={styles.icon} aria-hidden="true">
              {icon}
            </span>
          ) : null}
          <h2 id={titleId} className={styles.title}>
            {title}
          </h2>
        </div>
        {description ? (
          <p id={descId} className={styles.description}>
            {description}
          </p>
        ) : null}
        {children}
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}
