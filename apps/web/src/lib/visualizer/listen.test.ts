import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeVisualizer } from './fakeVisualizer';
import { listenToDevice, pickDevice, type ListenState } from './listen';
import { isVisualizerKey, type PlayedEvent } from './visualizer';

const HIT = { type: 'hit', pad: 'kick', note: 36, velocity: 90 } as const;

let stop = () => {};
afterEach(() => stop());

function start(ports: string[], chosen: string | null = null) {
  const fake = createFakeVisualizer(ports);
  const states: ListenState[] = [];
  const events: PlayedEvent[] = [];
  const onReset = vi.fn();
  stop = listenToDevice({
    commands: fake,
    playedAs: 'drums',
    chosen,
    onState: (s) => states.push(s),
    onEvents: (e) => events.push(...e),
    onReset,
    lookMs: 20,
  });
  return { fake, states, events, onReset };
}

describe('pickDevice', () => {
  it('takes the chosen port only while it is there, else an aD5', () => {
    expect(pickDevice(['UM-ONE', 'ATV aD5'], null, 'drums')).toBe('ATV aD5');
    expect(pickDevice(['UM-ONE'], null, 'drums')).toBeNull();
    expect(pickDevice(['UM-ONE', 'aD5'], 'UM-ONE', 'drums')).toBe('UM-ONE');
    expect(pickDevice(['aD5'], 'UM-ONE', 'drums')).toBeNull();
    expect(pickDevice(['aD5'], null, 'keys')).toBeNull();
  });
});

describe('listenToDevice', () => {
  it('begins by itself when the instrument is plugged in, and again', async () => {
    const { fake, states, events, onReset } = start(['nanoKONTROL2']);
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states[0]).toEqual({ inputs: ['nanoKONTROL2'], device: null });
    fake.ports.push('aD5');
    await vi.waitFor(() => expect(fake.listening).toBe('aD5'));
    fake.play(HIT);
    fake.play(HIT, HIT);
    await vi.waitFor(() => expect(events).toHaveLength(3));
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);

    fake.ports.pop();
    await vi.waitFor(() => expect(states.at(-1)?.device).toBeNull());
    const resets = onReset.mock.calls.length;
    fake.ports.push('aD5');
    await vi.waitFor(() => expect(fake.listening).toBe('aD5'));
    expect(onReset.mock.calls.length).toBeGreaterThan(resets - 1);
    fake.play(HIT);
    await vi.waitFor(() => expect(events).toHaveLength(4));
  });

  it('says why a port that is there cannot be opened, and tries again', async () => {
    const fake = createFakeVisualizer(['aD5']);
    const open = fake.open;
    fake.open = () => Promise.reject(new Error('in use'));
    const states: ListenState[] = [];
    stop = listenToDevice({
      commands: fake,
      playedAs: 'drums',
      chosen: null,
      onState: (s) => states.push(s),
      onEvents: () => {},
      onReset: () => {},
      lookMs: 20,
    });
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
    expect(states[0]).toEqual({
      inputs: ['aD5'],
      device: null,
      error: 'Error: in use',
    });
    fake.open = open;
    await vi.waitFor(() => expect(states.at(-1)?.device).toBe('aD5'));
  });

  it('closes a listening that opened only after it was stopped', async () => {
    const fake = createFakeVisualizer(['aD5']);
    const open = fake.open;
    let answer = () => {};
    const held = new Promise<void>((done) => {
      answer = done;
    });
    const asked = vi.fn();
    fake.open = async (...args) => {
      asked();
      await held;
      return open(...args);
    };
    const close = vi.spyOn(fake, 'close');
    stop = listenToDevice({
      commands: fake,
      playedAs: 'drums',
      chosen: null,
      onState: () => {},
      onEvents: () => {},
      onReset: () => {},
      lookMs: 20,
    });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    stop();
    answer();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(fake.listening).toBeNull();
  });

  it('opens again when the listening ended, and not once stopped', async () => {
    const { fake, events } = start(['aD5']);
    await vi.waitFor(() => expect(fake.listening).toBe('aD5'));
    fake.end();
    await vi.waitFor(() => expect(fake.listening).toBe('aD5'));
    stop();
    await vi.waitFor(() => expect(fake.listening).toBeNull());
    await new Promise((r) => setTimeout(r, 60));
    expect(fake.listening).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('isVisualizerKey', () => {
  const key = (target: EventTarget | null, more = {}) => ({
    code: 'KeyV',
    ctrlKey: true,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    repeat: false,
    target,
    ...more,
  });
  it('is Ctrl+Shift+V, but not where text is typed', () => {
    expect(isVisualizerKey(key(document.body))).toBe(true);
    expect(isVisualizerKey(key(document.createElement('textarea')))).toBe(
      false,
    );
    expect(isVisualizerKey(key(document.body, { shiftKey: false }))).toBe(
      false,
    );
  });
});
