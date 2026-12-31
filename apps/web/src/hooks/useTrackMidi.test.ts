import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createFakeEngine } from '../lib/engine/fakeEngine';
import { createFakeMidi } from '../lib/midi/fakeMidi';
import { useTrackMidi } from './useTrackMidi';

describe('useTrackMidi (D11)', () => {
  it('shows a choice saved before the first read came', async () => {
    const engine = createFakeEngine();
    const midi = createFakeMidi({ inputs: ['aD5'] });
    const inputs = midi.inputs;
    let first = () => {};
    let held = true;
    midi.inputs = async () => {
      if (held) {
        held = false;
        await new Promise<void>((done) => {
          first = done;
        });
      }
      return inputs();
    };
    const { result } = renderHook(() => useTrackMidi(engine, midi, 's1', true));
    await act(() => result.current.set('m1', 'aD5'));
    await waitFor(() => expect(result.current.deviceOf('m1')).toBe('aD5'));
    // The first read ends last: it is old.
    await act(async () => first());
    expect(result.current.deviceOf('m1')).toBe('aD5');
    expect(result.current.now?.ports).toEqual(['aD5']);
  });

  it('shows what is kept when a later choice failed', async () => {
    const engine = createFakeEngine();
    const midi = createFakeMidi({ inputs: ['aD5'] });
    const { result } = renderHook(() => useTrackMidi(engine, midi, 's1', true));
    await waitFor(() => expect(result.current.now).not.toBeNull());
    const save = engine.setTrackMidi;
    engine.setTrackMidi = async (song, track, device) => {
      if (device === 'bad') throw new Error('disk full');
      return save(song, track, device);
    };
    await act(async () => {
      const one = result.current.set('m1', 'aD5');
      const two = result.current
        .set('m1', 'bad')
        .catch((e: Error) => e.message);
      await one;
      expect(await two).toBe('disk full');
    });
    await waitFor(() => expect(result.current.deviceOf('m1')).toBe('aD5'));
  });
});
