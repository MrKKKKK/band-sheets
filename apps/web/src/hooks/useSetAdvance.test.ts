import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetAfter, SetPlayContext } from '../lib/setPlay';
import { useSetAdvance } from './useSetAdvance';

const END = 3840;

function context(at: number, after: SetAfter, last = false): SetPlayContext {
  return {
    name: '冬ライブ',
    kindLabel: 'セットリスト',
    at,
    total: 3,
    prev: null,
    next: last ? null : { at: at + 1, title: `曲${at + 1}` },
    nextKey: '',
    skipped: [],
    list: [],
    after,
  };
}

function setup(after: SetAfter, last = false) {
  const play = vi.fn(
    async (_countIn?: number, _wanted?: () => boolean) => true,
  );
  const leaveSong = vi.fn(async () => true);
  const onGo = vi.fn(async (_at: number, _fadeMs: number) => true);
  const onStopped = vi.fn();
  const base = {
    set: context(1, after, last) as SetPlayContext | null,
    playing: true,
    recording: null as null | 'running',
    tick: 100,
    looping: false,
    reserved: false,
    text: true,
  };
  const h = renderHook(
    (p: typeof base) =>
      useSetAdvance({
        set: p.set,
        audio: {
          playing: p.playing,
          counting: null,
          recording: p.recording,
          song: p.text ? ({} as never) : null,
          play,
          leaveSong,
        },
        tick: p.tick,
        endTick: END,
        looping: p.looping,
        reserved: p.reserved,
        hasText: () => p.text,
        onGo,
        onStopped,
      }),
    { initialProps: base },
  );
  let now = base;
  const change = async (over: Partial<typeof base>) => {
    now = { ...now, ...over };
    await act(async () => h.rerender(now));
  };
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  return { h, change, pass, play, leaveSong, onGo, onStopped };
}

describe('useSetAdvance (#240)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('opens the next song at the end and plays it when the gap is over', async () => {
    const s = setup({ kind: 'card', seconds: 5 });
    await s.change({ tick: END - 1 });
    expect(s.onGo).not.toHaveBeenCalled();
    await s.change({ tick: END });
    await s.change({ tick: END + 50 });
    expect(s.onGo.mock.calls).toEqual([[2, 1000]]);
    expect(s.h.result.current.waiting).toEqual({
      title: '曲2',
      seconds: 5,
      started: false,
    });
    await s.change({
      set: context(2, { kind: 'card', seconds: null }),
      playing: false,
      tick: 0,
    });
    await s.pass(3000);
    expect(s.h.result.current.waiting?.seconds).toBe(2);
    expect(s.play).not.toHaveBeenCalled();
    await s.pass(2100);
    expect(s.play.mock.calls.map((c) => c[0])).toEqual([0]);
    // Shown until the engine has loaded it and plays.
    expect(s.h.result.current.waiting).toEqual({
      title: '曲2',
      seconds: 0,
      started: true,
    });
    await s.pass(3000);
    expect(s.play).toHaveBeenCalledTimes(1);
    await s.change({ playing: true });
    expect(s.h.result.current.waiting).toBeNull();
  });

  it('counts in the next song once it has been read', async () => {
    const s = setup({ kind: 'go', countIn: 4 });
    await s.change({ tick: END });
    expect(s.onGo.mock.calls).toEqual([[2, 300]]);
    await s.change({
      set: context(2, { kind: 'go', countIn: 0 }),
      playing: false,
      tick: 0,
      text: false,
    });
    await s.pass(2000);
    expect(s.play).not.toHaveBeenCalled();
    await s.change({ text: true });
    await s.pass(300);
    expect(s.play.mock.calls.map((c) => c[0])).toEqual([4]);
  });

  it('only stops before 止まって待つ and after the last song', async () => {
    for (const last of [false, true]) {
      const s = setup({ kind: 'card', seconds: null }, last);
      await s.change({ tick: END });
      expect(s.leaveSong).toHaveBeenCalledWith(1000);
      expect(s.onStopped).toHaveBeenCalledWith(
        last ? null : { at: 2, title: '曲2' },
      );
      expect(s.onGo).not.toHaveBeenCalled();
      s.h.unmount();
    }
  });

  it('does not end a song that loops, is recorded or starts past its end', async () => {
    const s = setup({ kind: 'card', seconds: 5 });
    await s.change({ looping: true });
    await s.change({ tick: END });
    await s.change({ looping: false });
    await s.change({ tick: 0, recording: 'running' });
    await s.change({ tick: END });
    await s.change({ recording: null, playing: false });
    await s.change({ playing: true });
    expect(s.onGo).not.toHaveBeenCalled();
  });

  it('leaves the end to the engine while the next song is reserved', async () => {
    const { change, onGo, leaveSong } = setup({ kind: 'go', countIn: 0 });
    await change({ reserved: true, tick: END });
    expect(onGo).not.toHaveBeenCalled();
    expect(leaveSong).not.toHaveBeenCalled();
    // Dropped at the last moment: the short break after all.
    await change({ reserved: false });
    expect(onGo).toHaveBeenCalledOnce();
  });

  it('starts now, or not at all', async () => {
    const s = setup({ kind: 'card', seconds: 30 });
    await s.change({ tick: END });
    await s.change({
      set: context(2, { kind: 'card', seconds: 30 }),
      playing: false,
      tick: 0,
    });
    act(() => s.h.result.current.startNow());
    await s.pass(300);
    expect(s.play).toHaveBeenCalledTimes(1);
    await s.change({ playing: true, tick: 10 });
    await s.change({ tick: END });
    await s.change({
      set: context(3, { kind: 'card', seconds: null }, true),
      playing: false,
      tick: 0,
    });
    act(() => s.h.result.current.cancel());
    await s.pass(40_000);
    expect(s.play).toHaveBeenCalledTimes(1);
  });

  it('waits for the meters to say that the last song stopped', async () => {
    const s = setup({ kind: 'go', countIn: 0 });
    await s.change({ tick: END });
    // Moved, with the meters of a moment ago.
    await s.change({ set: context(2, { kind: 'go', countIn: 0 }) });
    await s.pass(500);
    expect(s.h.result.current.waiting).not.toBeNull();
    expect(s.play).not.toHaveBeenCalled();
    await s.change({ playing: false, tick: 0 });
    await s.pass(300);
    expect(s.play).toHaveBeenCalledTimes(1);
  });

  it('takes its ▶ back while the song loads, and ends when it fails', async () => {
    const s = setup({ kind: 'go', countIn: 0 });
    const next = {
      set: context(2, { kind: 'go', countIn: 0 }),
      playing: false,
      tick: 0,
    };
    await s.change({ tick: END });
    await s.change(next);
    await s.pass(300);
    const wanted = s.play.mock.calls[0][1]!;
    expect(wanted()).toBe(true);
    act(() => s.h.result.current.cancel());
    expect(wanted()).toBe(false);
    s.h.unmount();

    const f = setup({ kind: 'go', countIn: 0 });
    f.play.mockResolvedValueOnce(false);
    await f.change({ tick: END });
    await f.change(next);
    await f.pass(300);
    expect(f.play).toHaveBeenCalledTimes(1);
    expect(f.h.result.current.waiting).toBeNull();
  });

  it('is over when another song is chosen, ▶ is pressed or it did not move', async () => {
    const away = [
      { set: context(1, { kind: 'card', seconds: 5 }) },
      { set: null },
      { playing: true },
      { recording: 'running' as const },
    ];
    for (const over of away) {
      const s = setup({ kind: 'card', seconds: 5 });
      await s.change({ tick: END });
      await s.change({
        set: context(2, { kind: 'card', seconds: 5 }),
        playing: false,
        tick: 0,
      });
      await s.change(over);
      expect(s.h.result.current.waiting).toBeNull();
      await s.pass(10_000);
      expect(s.play).not.toHaveBeenCalled();
      s.h.unmount();
    }
    const s = setup({ kind: 'card', seconds: 5 });
    s.onGo.mockResolvedValueOnce(false);
    await s.change({ tick: END });
    expect(s.h.result.current.waiting).toBeNull();
  });
});
