import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineMethod } from '../lib/engine/engine';
import { createFakeAudioEngine } from '../lib/engine/fakeAudioEngine';
import { createSongTextStore } from '../lib/engine/songText';
import { RESERVE_EVERY_MS, type NextSong } from './useNextSong';
import { useWorkspaceEngine } from './useWorkspaceEngine';

/** Two bars of 4/4: 7680 ticks, 4 s at 120. */
const text = (tempo: number, chords = '[C]---- ---- | [G]---- ---- |') =>
  `{title: t}\n{tempo: ${tempo}}\n{time: 4/4}\n\n{start_of_verse: A}\n${chords}\n{end_of_verse}\n`;
const song = (songId: string, tempo = 90, over: Partial<NextSong> = {}) =>
  ({
    songId,
    text: text(tempo),
    as: { transpose: 0 },
    mutes: () => ({}),
    ...over,
  }) satisfies NextSong;

function setup(next: NextSong | null) {
  const engine = createFakeAudioEngine();
  const songText = createSongTextStore();
  songText.set(text(120));
  const onWentOn = vi.fn();
  const base = {
    key: 'one',
    info: { tempo: 120, timeSig: '4/4' } as {
      tempo?: number;
      timeSig?: string;
    },
    next,
  };
  const h = renderHook(
    (p: typeof base) =>
      useWorkspaceEngine(
        engine,
        p.info,
        songText,
        p.key,
        null,
        null,
        p.next,
        onWentOn,
      ),
    { initialProps: base },
  );
  let now = base;
  const change = (over: Partial<typeof base>) => {
    now = { ...now, ...over };
    return act(async () => h.rerender(now));
  };
  // In steps: React commits between them.
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += 50)
      await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
  };
  const play = async () => {
    await act(async () => void (await h.result.current.play()));
    await pass(300);
  };
  const songs = async () => (await engine.status()).meters?.songs;
  const of = (method: EngineMethod) =>
    engine.calls.filter((c) => c.method === method).map((c) => c.params);
  return { h, engine, songText, onWentOn, change, pass, play, songs, of };
}

describe('useNextSong (#240)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is made ready once the song plays, and reserved at its end', async () => {
    const { h, play, pass, songs, of } = setup(song('two'));
    await pass(1000);
    expect(of('transport.next')).toEqual([]);
    await play();
    expect(h.result.current.next).toBe('ready');
    expect(h.result.current.nextReserved).toBe(true);
    expect(await songs()).toEqual({
      workspace: 'current',
      'workspace-2': 'next',
    });
    expect(of('project.set').at(-1)).toMatchObject({
      id: 'workspace-2',
      standby: true,
      bpm: 90,
      beatsPerBar: 4,
    });
    expect(of('transport.next')).toEqual([
      {
        project: 'workspace-2',
        endTick: h.result.current.song?.endTick,
      },
    ]);
    // The transport's tempo stays the open song's.
    expect(new Set(of('transport.tempo').map((p) => p?.bpm))).toEqual(
      new Set([120]),
    );
  });

  it('takes over what plays, then makes the next one ready in its turn', async () => {
    const mutes = vi.fn(() => ({ 'chart:bass': true }));
    const { h, engine, songText, onWentOn, change, play, pass, songs, of } =
      setup(song('two', 90, { mutes }));
    await play();
    engine.advance(4.1);
    await pass(60);
    expect(onWentOn).toHaveBeenCalledOnce();
    const before = engine.calls.length;
    songText.set(null);
    await change({ key: 'two', info: {}, next: song('three', 70) });
    expect(h.result.current.project).toBe('workspace-2');
    expect(h.result.current.bpm).toBe(90);
    expect(h.result.current.song?.parts.length).toBeGreaterThan(0);
    expect(h.result.current.mutes).toEqual({ 'chart:bass': true });
    songText.set(text(90));
    await change({ info: { tempo: 90, timeSig: '4/4' } });
    await pass(500);
    const sent = engine.calls.slice(before);
    expect(sent.filter((c) => /^part\.(set|remove)$/.test(c.method))).toEqual(
      [],
    );
    for (const c of sent.filter((c) => c.method === 'transport.tempo'))
      expect(c.params?.bpm).toBe(90);
    // The third waits until the first rings no longer.
    expect(await songs()).toEqual({
      workspace: 'ringing',
      'workspace-2': 'current',
    });
    engine.ringOut();
    await pass(300);
    expect(await songs()).toEqual({
      workspace: 'next',
      'workspace-2': 'current',
    });
    expect(of('project.set').at(-1)).toMatchObject({
      id: 'workspace',
      bpm: 70,
    });
    engine.advance(6);
    await pass(60);
    expect(onWentOn).toHaveBeenCalledTimes(2);
  });

  it('sends the scene and the practice speed to it too', async () => {
    let muted = false;
    const next = song('two', 90, { mutes: () => ({ 'chart:bass': muted }) });
    const { h, play, pass, of, songs } = setup(next);
    await play();
    muted = true;
    act(() => h.result.current.setMutes({ 'chart:bass': true }));
    await pass(100);
    expect(of('part.mix').filter((p) => p?.project === 'workspace-2')).toEqual([
      expect.objectContaining({
        parts: expect.objectContaining({ 'chart:bass': { mute: false } }),
      }),
      expect.objectContaining({
        parts: expect.objectContaining({ 'chart:bass': { mute: true } }),
      }),
    ]);
    act(() => h.result.current.setSpeed(50));
    await pass(100);
    expect(of('project.set').at(-1)).toMatchObject({
      id: 'workspace-2',
      bpm: 45,
    });
    expect((await songs())?.['workspace-2']).toBe('next');
  });

  it('is taken back by a move, and made ready again after the next ▶', async () => {
    const { h, play, pass, songs } = setup(song('two'));
    await play();
    let left: Promise<boolean> | undefined;
    act(() => {
      left = h.result.current.leaveSong();
    });
    await pass(1000);
    expect(await left).toBe(true);
    expect(await songs()).toEqual({ workspace: 'current' });
    await pass(1000);
    expect(await songs()).toEqual({ workspace: 'current' });
    await play();
    expect((await songs())?.['workspace-2']).toBe('next');
  });

  it('leaves nothing behind when taken back while it loads', async () => {
    const { h, engine, play, pass, songs, of } = setup(song('two'));
    const call = engine.call;
    let release = () => {};
    let held = false;
    engine.call = async (method, params) => {
      if (method === 'part.set' && params?.project === 'workspace-2' && !held) {
        held = true;
        await new Promise<void>((r) => (release = r));
      }
      return call(method, params);
    };
    await play();
    expect(held).toBe(true);
    act(() => void h.result.current.leaveSong());
    await pass(500);
    release();
    await pass(500);
    expect(await songs()).toEqual({ workspace: 'current' });
    expect(of('transport.next')).toEqual([]);
    await play();
    expect((await songs())?.['workspace-2']).toBe('next');
  });

  it('keeps an edit of the ended song away from the one that plays', async () => {
    const { engine, songText, change, play, pass } = setup(song('two'));
    await play();
    // The open song is read again just before its end, and its load hangs.
    const call = engine.call;
    let release = () => {};
    engine.call = async (method, params) => {
      if (method === 'project.set' && !params?.standby)
        await new Promise<void>((r) => (release = r));
      return call(method, params);
    };
    songText.set(text(120, '[Am]---- ---- | [F]---- ---- |'));
    await pass(1100);
    engine.advance(4.1);
    await pass(60);
    songText.set(null);
    await change({ key: 'two', info: {}, next: null });
    const before = engine.calls.length;
    engine.call = call;
    release();
    songText.set(text(90));
    await change({ info: { tempo: 90, timeSig: '4/4' } });
    await pass(500);
    const sent = engine.calls.slice(before);
    expect(sent.filter((c) => c.method === 'part.set')).toEqual([]);
    for (const c of sent.filter((c) => c.method === 'transport.tempo'))
      expect(c.params?.bpm).toBe(90);
  });

  it('goes when the setlist no longer has it, and with the workspace', async () => {
    const { h, play, pass, change, songs } = setup(song('two'));
    await play();
    await change({ next: null });
    await pass(100);
    expect(await songs()).toEqual({ workspace: 'current' });
    expect(h.result.current.next).toBe('none');
    await change({ next: song('three') });
    await pass(100);
    expect((await songs())?.['workspace-2']).toBe('next');
    h.unmount();
    await pass(100);
    expect(await songs()).toEqual({});
  });

  it('is reserved again when the engine dropped it, and after a restart', async () => {
    const { engine, play, pass, songs, of } = setup(song('two'));
    await play();
    // Another output: the reservation is gone.
    await engine.call('transport.next', { project: null });
    await pass(RESERVE_EVERY_MS + 100);
    expect((await songs())?.['workspace-2']).toBe('next');
    // A restarted engine has only the song that played.
    const sets = of('part.set').length;
    engine.set({ state: 'restarting' });
    await pass(600);
    await engine.call('project.remove', { id: 'workspace-2' }).catch(() => {});
    engine.set({ state: 'running' });
    await pass(1200);
    expect((await songs())?.['workspace-2']).toBe('next');
    expect(of('part.set').length).toBeGreaterThan(sets);
  });

  it('says when it cannot follow at once, and leaves nothing in the engine', async () => {
    // Never opened on this device; the same song twice in a row.
    expect(setup(song('two', 90, { text: null })).h.result.current.next).toBe(
      'cannot',
    );
    expect(setup(song('one')).h.result.current.next).toBe('cannot');
    // A part the engine refuses.
    const { h, engine, play, songs } = setup(song('two'));
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'part.set' && params?.project === 'workspace-2')
        throw new Error('too many');
      return call(method, params);
    };
    await play();
    expect(h.result.current.next).toBe('cannot');
    expect(h.result.current.nextReserved).toBe(false);
    expect(await songs()).toEqual({ workspace: 'current' });
  });
});
