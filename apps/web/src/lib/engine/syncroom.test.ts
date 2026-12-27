import { describe, expect, it } from 'vitest';
import type { EngineStatus, SendMeters } from './engine';
import { FAKE_HELLO, fakeMeters } from './fakeEngine';
import { isDead, isTalkKey, syncroomState } from './syncroom';

const status = (
  over: Partial<EngineStatus>,
  bridge?: SendMeters['bridge'],
): EngineStatus => ({
  state: 'running',
  hello: { ...FAKE_HELLO, sampleRate: 48000 },
  meters: {
    ...(fakeMeters({}) as NonNullable<EngineStatus['meters']>),
    send: bridge ? { bridge, peak: 0 } : null,
  },
  lastExit: null,
  crashes: 0,
  restartMs: null,
  send: 'on',
  ...over,
});

describe('syncroomState', () => {
  it('is off, missing or crashed as the desktop says', () => {
    expect(syncroomState(null)).toBe('off');
    expect(syncroomState(status({ send: undefined }))).toBe('off');
    expect(syncroomState(status({ send: 'missing' }))).toBe('missing');
    expect(syncroomState(status({ send: 'crashed' }))).toBe('crashed');
  });

  it('follows the bridge while on', () => {
    expect(syncroomState(status({}))).toBe('loading');
    expect(syncroomState(status({}, 'checking'))).toBe('loading');
    expect(syncroomState(status({}, 'running'))).toBe('running');
    expect(syncroomState(status({}, 'through'))).toBe('through');
    expect(syncroomState(status({}, 'failed'))).toBe('failed');
    expect(syncroomState(status({ state: 'restarting' }, 'running'))).toBe(
      'loading',
    );
    expect(syncroomState(status({ state: 'down' }))).toBe('down');
  });

  it('says the rate is wrong before anything of the bridge', () => {
    const hello = { ...FAKE_HELLO, sampleRate: 96000 };
    expect(syncroomState(status({ hello }, 'failed'))).toBe('rate');
  });

  it('sends nothing without a working bridge', () => {
    expect(isDead('running')).toBe(false);
    expect(isDead('loading')).toBe(false);
    expect(isDead('missing')).toBe(true);
    expect(isDead('off')).toBe(true);
  });
});

describe('isTalkKey', () => {
  const press = (over: object = {}) => ({
    code: 'KeyT',
    key: 't',
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    target: document.body,
    ...over,
  });
  it('takes a plain T only', () => {
    expect(isTalkKey(press())).toBe(true);
    expect(isTalkKey(press({ code: 'KeyR' }))).toBe(false);
    expect(isTalkKey(press({ ctrlKey: true }))).toBe(false);
    expect(isTalkKey(press({ repeat: true }))).toBe(false);
    expect(isTalkKey(press({ isComposing: true }))).toBe(false);
  });
  it('leaves fields and dialogs alone', () => {
    expect(isTalkKey(press({ target: document.createElement('input') }))).toBe(
      false,
    );
  });
});
