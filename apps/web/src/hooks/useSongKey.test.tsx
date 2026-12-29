import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createFakeChannels } from '../lib/popout/fakePopout';
import { useSendSongKey, useSongKey } from './useSongKey';

describe('the open song’s key', () => {
  it('reaches a visualizer opened before or after the song', async () => {
    const channels = createFakeChannels();
    const early = renderHook(() => useSongKey(channels));
    expect(early.result.current).toBeNull();
    const main = renderHook(
      ({ key }: { key: string | null }) => useSendSongKey(key, true, channels),
      { initialProps: { key: 'Bb' as string | null } },
    );
    await waitFor(() => expect(early.result.current).toBe('Bb'));
    const late = renderHook(() => useSongKey(channels));
    await waitFor(() => expect(late.result.current).toBe('Bb'));

    const seen: (string | null)[] = [];
    const spy = renderHook(() => {
      const heard = useSongKey(channels);
      if (seen.at(-1) !== heard) seen.push(heard);
    });
    await waitFor(() => expect(seen).toEqual([null, 'Bb']));
    main.rerender({ key: 'F#m' });
    await waitFor(() => expect(late.result.current).toBe('F#m'));
    // Without a moment of none between.
    expect(seen).toEqual([null, 'Bb', 'F#m']);
    spy.unmount();
    // The song is closed.
    main.unmount();
    await waitFor(() => expect(late.result.current).toBeNull());
    await waitFor(() => expect(early.result.current).toBeNull());
  });

  it('is not sent where there is no visualizer', async () => {
    const channels = createFakeChannels();
    renderHook(() => useSendSongKey('C', false, channels));
    const { result } = renderHook(() => useSongKey(channels));
    await new Promise((done) => setTimeout(done, 20));
    expect(result.current).toBeNull();
  });
});
