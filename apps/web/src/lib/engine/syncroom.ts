/**
 * Playing with SYNCROOM (D8-4, #283; docs/syncroom-design.md, canvas 「ICE
 * デスクトップUI案」 › SyncroomStart / SyncroomBridge): how the bridge is
 * doing, from the engine's status, and the words for it. Pure.
 */
import type { MessageKey } from '../i18n/i18n';
import { SEND_RATES, type EngineStatus } from './engine';
import { typedElsewhere } from './session';

export type SyncroomState =
  /** Not in use. */
  | 'off'
  /** Loading, or nothing sounded yet that would tell whether it is connected. */
  | 'loading'
  | 'running'
  /** The bridge gives back what it gets: SYNCROOM is not listening. */
  | 'through'
  /** The plugin is not on this PC. */
  | 'missing'
  /** It took the engine down twice in a minute: not loaded any more. */
  | 'crashed'
  /** It gave NaN: silent until it is loaded again. */
  | 'stopped'
  /** It did not load. */
  | 'failed'
  /** The engine itself gave up (it crashed too often). */
  | 'down'
  /** The output runs at a rate SYNCROOM cannot use. */
  | 'rate';

export function syncroomState(status: EngineStatus | null): SyncroomState {
  const use = status?.send ?? 'off';
  if (use !== 'on') return use;
  if (status?.state === 'down') return 'down';
  if (status?.state !== 'running') return 'loading';
  const hello = status.hello;
  if (hello && !hello.error && !SEND_RATES.includes(hello.sampleRate))
    return 'rate';
  const bridge = status.meters?.send?.bridge ?? 'loading';
  return bridge === 'checking' ? 'loading' : bridge;
}

/** Nothing is sent: the meter and the talk button are off. */
export function isDead(state: SyncroomState): boolean {
  return !(state === 'loading' || state === 'running' || state === 'through');
}

/** The mark in the header: `good`, `busy`, `warn` or `bad`. */
export const SYNCROOM_TONE: Record<
  SyncroomState,
  'off' | 'busy' | 'good' | 'warn' | 'bad'
> = {
  off: 'off',
  loading: 'busy',
  running: 'good',
  through: 'warn',
  missing: 'bad',
  crashed: 'bad',
  stopped: 'bad',
  failed: 'bad',
  down: 'bad',
  rate: 'bad',
};

export const SYNCROOM_HEADER: Record<SyncroomState, MessageKey> = {
  off: 'syncroom.header.off',
  loading: 'syncroom.header.loading',
  running: 'syncroom.header.running',
  through: 'syncroom.header.through',
  missing: 'syncroom.header.missing',
  crashed: 'syncroom.header.stopped',
  stopped: 'syncroom.header.stopped',
  failed: 'syncroom.header.stopped',
  down: 'syncroom.header.stopped',
  rate: 'syncroom.header.rate',
};

/** The status line's 「SYNCROOM VST：…」. */
export const SYNCROOM_FOOTER: Record<
  Exclude<SyncroomState, 'off'>,
  MessageKey
> = {
  loading: 'syncroom.footer.loading',
  running: 'syncroom.footer.running',
  through: 'syncroom.footer.through',
  missing: 'syncroom.footer.missing',
  crashed: 'syncroom.footer.stopped',
  stopped: 'syncroom.footer.stopped',
  failed: 'syncroom.footer.stopped',
  down: 'syncroom.footer.stopped',
  rate: 'syncroom.footer.rate',
};

/**
 * Whether a key press is 「押して話す」 (T): not with a modifier, not held on
 * (the first press counts), not typed into a field or a dialog.
 */
export function isTalkKey(
  e: Parameters<typeof typedElsewhere>[0] & {
    code: string;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
    repeat: boolean;
  },
): boolean {
  if (e.code !== 'KeyT') return false;
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.repeat)
    return false;
  return !typedElsewhere(e);
}
