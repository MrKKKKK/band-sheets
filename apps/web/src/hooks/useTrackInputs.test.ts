import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AUDIO_SETTINGS,
  type AudioDevice,
  type AudioSettings,
} from '../lib/engine/engine';
import {
  TRACK_INPUTS_EVERY_MS,
  useTrackInputs,
  type TrackInputCommands,
} from './useTrackInputs';

const device = (id: string, channels: number): AudioDevice => ({
  id,
  name: id,
  isDefault: id === 'mic',
  sampleRates: [48000],
  defaultSampleRate: 48000,
  channels,
  formats: ['f32'],
});

function commands(inputs: AudioDevice[]) {
  let settings: AudioSettings = { ...DEFAULT_AUDIO_SETTINGS };
  const calls = { devices: 0 };
  const engine: TrackInputCommands & {
    choose(input: string | null): void;
    inputs: AudioDevice[];
  } = {
    inputs,
    choose: (input) => {
      settings = { ...settings, input };
    },
    audioSettings: async () => settings,
    devices: async () => {
      calls.devices++;
      return { outputs: [], inputs: engine.inputs };
    },
    setTrackInput: async (song, track, channel, stereo) => {
      settings = {
        ...settings,
        trackInputs: channel ? [{ song, track, channel, stereo }] : [],
      };
      return settings;
    },
  };
  return { engine, calls };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('useTrackInputs', () => {
  it('says the engine is stopped, and lists nothing then', async () => {
    const { engine, calls } = commands([device('mic', 2)]);
    const { result } = renderHook(() =>
      useTrackInputs(engine, false, 's1', ['a1']),
    );
    expect(result.current.input).toEqual({ state: 'stopped' });
    await act(async () => {});
    expect(calls.devices).toBe(0);
  });

  it('reads the input the settings choose, else the default', async () => {
    const { engine } = commands([device('mic', 2), device('iface', 4)]);
    const { result } = renderHook(() =>
      useTrackInputs(engine, true, 's1', ['a1']),
    );
    expect(result.current.input).toEqual({ state: 'reading' });
    await waitFor(() =>
      expect(result.current.input).toMatchObject({
        state: 'ready',
        device: { id: 'mic' },
      }),
    );
    engine.choose('iface');
    act(() => result.current.refresh());
    await waitFor(() =>
      expect(result.current.input).toMatchObject({
        device: { id: 'iface', channels: 4 },
      }),
    );
  });

  it('says when no input is found', async () => {
    const { engine } = commands([]);
    const { result } = renderHook(() =>
      useTrackInputs(engine, true, 's1', ['a1']),
    );
    await waitFor(() =>
      expect(result.current.input).toEqual({ state: 'none' }),
    );
  });

  it('reads again while a track is shown, not while none is', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { engine, calls } = commands([device('mic', 2)]);
    const { result, rerender } = renderHook(
      ({ tracks }: { tracks: string[] }) =>
        useTrackInputs(engine, true, 's1', tracks),
      { initialProps: { tracks: ['a1'] } },
    );
    await waitFor(() => expect(result.current.input.state).toBe('ready'));
    // An input chosen in the settings meanwhile comes in by itself.
    engine.inputs = [device('mic', 1), device('iface', 8)];
    engine.choose('iface');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TRACK_INPUTS_EVERY_MS);
    });
    await waitFor(() =>
      expect(result.current.input).toMatchObject({
        device: { id: 'iface' },
      }),
    );
    rerender({ tracks: [] });
    const read = calls.devices;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * TRACK_INPUTS_EVERY_MS);
    });
    expect(calls.devices).toBe(read);
    // What was read stays.
    expect(result.current.input).toMatchObject({ device: { id: 'iface' } });
  });

  it('keeps a channel per song and track', async () => {
    const { engine } = commands([device('mic', 2)]);
    const { result } = renderHook(() =>
      useTrackInputs(engine, true, 's1', ['a1']),
    );
    const mono = (channel: number) => ({ channel, stereo: false });
    expect(result.current.choiceOf('a1')).toEqual(mono(1));
    await act(() => result.current.set('a1', mono(2)));
    expect(result.current.choiceOf('a1')).toEqual(mono(2));
    expect(result.current.choiceOf('a2')).toEqual(mono(1));
    // Channels 1–2 as a pair are kept; channel 1 alone is the default.
    await act(() => result.current.set('a1', { channel: 1, stereo: true }));
    expect(result.current.choiceOf('a1')).toEqual({ channel: 1, stereo: true });
    await act(() => result.current.set('a1', mono(1)));
    expect((await engine.audioSettings()).trackInputs).toEqual([]);
  });

  it('keeps a choice over settings read before it was saved', async () => {
    const { engine } = commands([device('mic', 2)]);
    const { result } = renderHook(() =>
      useTrackInputs(engine, true, 's1', ['a1']),
    );
    await waitFor(() => expect(result.current.known).toBe(true));
    const old = await engine.audioSettings();
    let answer = () => {};
    engine.audioSettings = () =>
      new Promise((done) => (answer = () => done(old)));
    act(() => result.current.refresh());
    const two = { channel: 2, stereo: false };
    await act(() => result.current.set('a1', two));
    await act(async () => answer());
    expect(result.current.choiceOf('a1')).toEqual(two);
  });
});
