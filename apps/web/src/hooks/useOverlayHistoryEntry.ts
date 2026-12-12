import { useEffect, useRef, useState } from 'react';

/**
 * One history entry for a screen shown over another one without a route of
 * its own (the humming screens): `enter` pushes an entry with the same URL,
 * so the hash routing does not see it, and the browser's back then means
 * 「やめて戻る」 (`backRequest` changes; the screen decides, and may `stay`).
 * Leaving by a button consumes the entry (`leave`), so back from the screen
 * underneath still goes where it went before. `release` forgets the entry
 * without going back, for a caller that replaces it with a new route at once
 * (`history.back()` is asynchronous and would undo a push made right after it).
 */
export function useOverlayHistoryEntry() {
  const [active, setActive] = useState(false);
  /** A new value = the browser's back button was pressed on the screen. */
  const [backRequest, setBackRequest] = useState(0);
  /** The entry was already popped by the browser (do not consume it again). */
  const popped = useRef(false);
  /** Our own history.back() (consuming the entry) must not count as the user's back. */
  const ignorePop = useRef(false);

  useEffect(() => {
    if (!active) return;
    const onPop = () => {
      if (ignorePop.current) {
        ignorePop.current = false;
        return;
      }
      popped.current = true;
      setBackRequest((n) => n + 1);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [active]);

  const push = () =>
    window.history.pushState(
      { bandSheetsOverlay: true },
      '',
      window.location.href,
    );

  return {
    backRequest,
    enter: () => {
      push();
      popped.current = false;
      ignorePop.current = false;
      setActive(true);
    },
    leave: () => {
      if (!popped.current) {
        ignorePop.current = true;
        window.history.back();
      }
      popped.current = false;
      setActive(false);
    },
    release: () => {
      popped.current = false;
      setActive(false);
    },
    /** The browser's back was cancelled (a confirmation): the entry goes back in place. */
    stay: () => {
      push();
      popped.current = false;
    },
  };
}
