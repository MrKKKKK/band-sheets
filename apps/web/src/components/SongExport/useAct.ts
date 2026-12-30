/** What the export's dialogs share: one action at a time, and its fault. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useT } from '../../hooks/useT';

export function useAct() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  // A button that was off for a while has lost the focus.
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    if (busy) return;
    const button = pressed.current;
    pressed.current = null;
    if (
      document.activeElement === document.body &&
      button instanceof HTMLElement
    )
      button.focus();
  }, [busy]);

  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    pressed.current = document.activeElement;
    setBusy(true);
    setProblem('');
    try {
      await work();
    } catch (e) {
      setProblem(t('export.problem', { message: String(e) }));
    } finally {
      setBusy(false);
    }
  };
  const refused = useCallback(
    (why: 'syncFolder' | 'exists') =>
      setProblem(
        t(
          why === 'syncFolder'
            ? 'export.refused.syncFolder'
            : 'export.refused.exists',
        ),
      ),
    [t],
  );
  return { busy, problem, setProblem, act, refused };
}

/** The button pressed goes with its contents: the heading takes the focus. */
export function useStageFocus(
  stage: string,
  heading: RefObject<HTMLElement | null>,
) {
  const shown = useRef(stage);
  useEffect(() => {
    if (shown.current === stage) return;
    shown.current = stage;
    heading.current?.focus();
  }, [stage, heading]);
}
