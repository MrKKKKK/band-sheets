import { cloneElement } from 'react';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceFrame, type WorkspaceMode } from './WorkspaceFrame';
import { parseSong } from '../../lib/parseSong';
import { createMemoryStorage, saveSessionPart } from '../../lib/storage';
import {
  createFakeAudioEngine,
  FAKE_DEVICES,
} from '../../lib/engine/fakeAudioEngine';
import {
  AUDITION_PROJECT,
  createVersionPlayer,
} from '../../lib/engine/audition';
import type { EngineCommands, InsertEditor } from '../../lib/engine/engine';
import { fakeStateName } from '../../lib/engine/fakeEngine';
import {
  createSongTextStore,
  type SongTextSource,
} from '../../lib/engine/songText';
import {
  LOAD_AFTER_MS,
  SONG_PROJECT,
  WAITING_CLIPS_EVERY_MS,
  useWorkspaceEngine,
} from '../../hooks/useWorkspaceEngine';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { MidiProvider } from '../MidiProvider/MidiProvider';
import { createRef, useState } from 'react';
import type { MidiCommands } from '../../lib/midi/midi';
import {
  createFakeChannels,
  createFakePopout,
  type FakePopout,
} from '../../lib/popout/fakePopout';
import {
  panelChannel,
  type ChannelFactory,
  type HostMessage,
} from '../../lib/popout/popout';
import { POPOUT_CHECK_MS } from '../../hooks/usePopoutHost';
import { parseBandset } from '../../lib/bandset';
import { setPlayContext, type SetPlayContext } from '../../lib/setPlay';
import { SAVE_MAX_MS } from '../../lib/sync/saveCadence';

const user = () => userEvent.setup();

const lastLoop = (engine: { calls: { method: string; params?: unknown }[] }) =>
  engine.calls.filter((c) => c.method === 'transport.loop').at(-1);

function frame(
  engine: EngineCommands | null,
  songText: SongTextSource | null = null,
  songId?: string,
) {
  return (
    <WorkspaceFrame
      title="帰り道"
      transport={{ tempo: 120, timeSig: '3/4', key: 'G' }}
      place="同期フォルダに保存"
      view="score"
      onView={() => {}}
      inboxCount={0}
      side={null}
      engine={engine}
      songText={songText}
      songId={songId}
    >
      <p>view</p>
    </WorkspaceFrame>
  );
}

it('says under the sheet that the next song cannot follow at once (#240)', () => {
  const set = setPlayContext(
    parseBandset('{song: a | A | next: attacca}\n{song: b | B}\n'),
    ['a', 'b'].map((songId) => ({
      songId,
      title: songId,
      summary: '',
      parts: '',
    })),
    1,
  );
  render(
    <WorkspaceFrame
      title="A"
      transport={{ tempo: 120 }}
      place=""
      view="score"
      onView={() => {}}
      inboxCount={0}
      side={null}
      engine={createFakeAudioEngine()}
      songText={createSongTextStore()}
      songId="a"
      mode="session"
      set={set}
      following={{ songId: 'b', text: null }}
    >
      <p>view</p>
    </WorkspaceFrame>,
  );
  expect(screen.getByTestId('next-song-line')).toHaveTextContent(
    '次：b短い間を空けて始めます',
  );
});

describe('WorkspaceFrame transport (#231 D5-1b)', () => {
  it('stays off without an engine', () => {
    render(frame(null));
    expect(screen.getByRole('button', { name: '再生' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'クリック' })).toBeDisabled();
    expect(screen.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：停止中（譜面のみ）',
    );
  });

  it('starts the engine on ▶ with the song tempo, and stops', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(frame(engine));
    expect(engine.calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    expect(engine.calls[0]).toEqual({
      method: 'transport.tempo',
      params: { bpm: 120, beatsPerBar: 3 },
    });
    const stop = await screen.findByRole('button', { name: '停止' });
    expect(screen.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：動作中（別プロセス） · 48 kHz · WASAPI 共有',
    );
    // 120 bpm in 3/4: 2 s = 4 beats = bar 2, beat 2.
    engine.advance(2);
    await waitFor(() =>
      expect(screen.getByTestId('transport-position')).toHaveTextContent(
        '002.2.000',
      ),
    );
    await user.click(stop);
    expect(await screen.findByRole('button', { name: '再生' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '先頭へ' }));
    await waitFor(() =>
      expect(screen.getByTestId('transport-position')).toHaveTextContent(
        '001.1.000',
      ),
    );
  });

  it('loops a range of bars and turns the click on', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    render(frame(engine));
    await user.click(screen.getByRole('button', { name: 'ループ' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'ループ' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(lastLoop(engine)).toEqual({
      method: 'transport.loop',
      params: { on: true, startBar: 1, endBar: 5 },
    });
    fireEvent.change(screen.getByLabelText('ループの最後の小節'), {
      target: { value: '8' },
    });
    await waitFor(() =>
      expect(lastLoop(engine)).toEqual({
        method: 'transport.loop',
        params: { on: true, startBar: 1, endBar: 9 },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'クリック' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'クリック' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    await user.click(screen.getByRole('button', { name: 'ループ' }));
    await waitFor(() =>
      expect(screen.queryByLabelText('ループの最後の小節')).toBeNull(),
    );
  });

  it('stops playing when the workspace closes', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    const { unmount } = render(frame(engine));
    await user.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    act(() => unmount());
    expect(engine.calls.at(-1)?.method).toBe('transport.stop');
  });

  it('says when the engine cannot start', async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine({ status: { state: 'down' } });
    render(frame(engine));
    await user.click(screen.getByRole('button', { name: '再生' }));
    expect(
      await screen.findByText(/エンジンに伝えられませんでした/),
    ).toBeInTheDocument();
  });
});

const SONG = `{title: 帰り道}
{tempo: 120}
{start_of_verse: A}
[C] [G]
{end_of_verse}
{start_of_part: Lead}
\\section "A"
:1 C4 | D4 |
{end_of_part}
`;

const HERE = `${'ab'.repeat(32)}.wav`;
const COMING = `${'cd'.repeat(32)}.wav`;
const WITH_CLIPS = `${SONG}{x_track: t1 | 録音 | audio}
{x_clip: c1 | t1 | ${HERE} | bar: 2.1 | in: 0 | len: 48000 | gain: -3}
{x_clip: c2 | t1 | ${COMING} | bar: 1.1 | in: 0 | len: 100}
{x_clip: c3 | t1 | ${HERE} | bar: 1.1}
`;

/** `engine` whose `clip.set` waits for the blobs in `missing`, like the desktop. */
function withMissingBlobs(
  engine: ReturnType<typeof createFakeAudioEngine>,
  missing: Set<string>,
) {
  const call = engine.call;
  engine.call = async (method, params) => {
    if (method === 'clip.set' && missing.has(String(params?.blob))) {
      engine.calls.push({ method, params });
      return { waiting: true };
    }
    return call(method, params);
  };
  return engine;
}

const clipSets = (engine: { calls: { method: string; params?: unknown }[] }) =>
  engine.calls
    .filter((c) => c.method === 'clip.set')
    .map((c) => c.params as Record<string, unknown>);

describe('WorkspaceFrame アレンジ view (#242 D6-3a)', () => {
  const lastMix = (engine: { calls: { method: string; params?: unknown }[] }) =>
    (
      engine.calls.filter((c) => c.method === 'part.mix').at(-1)?.params as
        { parts: Record<string, { mute: boolean }> } | undefined
    )?.parts ?? {};
  /** The last `clip.set` of c1 (the clips go in their text's order). */
  const lastClip = (engine: {
    calls: { method: string; params?: unknown }[];
  }) =>
    clipSets(engine)
      .filter((p) => p.id === 'c1')
      .at(-1);

  it("sends the rows' M and S to the engine, and the session mode takes S off", async () => {
    const user = userEvent.setup();
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(WITH_CLIPS);
    const arrange = (mode: WorkspaceMode) => (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="arrange"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
        mode={mode}
        onMode={() => {}}
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const view = render(arrange('production'));
    expect(
      screen.getByRole('region', { name: 'アレンジ' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    expect(lastClip(engine)).toMatchObject({ id: 'c1', mute: false });

    await user.click(screen.getByRole('button', { name: 'Leadをソロ' }));
    await waitFor(() => expect(lastClip(engine)).toMatchObject({ mute: true }));
    const mix = lastMix(engine);
    expect(Object.entries(mix).filter(([, m]) => !m.mute)).toHaveLength(1);
    expect(Object.values(mix).filter((m) => m.mute).length).toBeGreaterThan(0);

    // The session mode has no S: everything sounds again.
    view.rerender(arrange('session'));
    await waitFor(() =>
      expect(Object.values(lastMix(engine)).every((m) => !m.mute)).toBe(true),
    );
    expect(lastClip(engine)).toMatchObject({ id: 'c1', mute: false });
    expect(screen.queryByRole('region', { name: 'アレンジ' })).toBeNull();

    // An audio track's M mutes its clips (their lines unchanged).
    view.rerender(arrange('production'));
    await user.click(screen.getByRole('button', { name: '録音をミュート' }));
    await waitFor(() => expect(lastClip(engine)).toMatchObject({ mute: true }));
    expect(text.get()).toBe(WITH_CLIPS);
  });
});

describe("WorkspaceFrame and the song's audio clips (#242 D6-2)", () => {
  it("sends the song's mix lines as channels, and the master as the bus gain (D7-1)", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_track: rv | リバーブ | return}
{x_mix: master | gain: -6}
{x_mix: track:t1 | gain: -3 | pan: L50 | send: rv -12}
{x_mix: part:Lead | gain: -2}
`);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const sets = engine.calls
      .filter((c) => c.method === 'channel.set')
      .map((c) => c.params);
    expect(sets).toEqual([
      {
        project: SONG_PROJECT,
        kind: 'part',
        id: 'Lead',
        gain: -2,
        pan: 0,
        sends: {},
      },
      {
        project: SONG_PROJECT,
        kind: 'track',
        id: 't1',
        gain: -3,
        pan: -0.5,
        sends: { rv: -12 },
      },
      {
        project: SONG_PROJECT,
        kind: 'return',
        id: 'rv',
        gain: 0,
        pan: 0,
        sends: {},
        mute: false,
      },
    ]);
    const project = engine.calls.find((c) => c.method === 'project.set');
    expect((project?.params as { gain: number } | undefined)?.gain).toBeCloseTo(
      0.501,
      3,
    );
    // The channels come before the clips that sound on them.
    const methods = engine.calls.map((c) => c.method);
    expect(methods.lastIndexOf('channel.set')).toBeLessThan(
      methods.indexOf('clip.set'),
    );
  });

  it('opens the MIX view from the arrange inspector and sends its faders while they move (D7-1)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_track: rv | リバーブ | return}
{x_mix: track:t1 | gain: -3}
`);
    text.setEditor((change) => {
      text.set(change(text.get()!));
      return true;
    });
    function Host() {
      const [view, setView] = useState<'arrange' | 'mix'>('arrange');
      return (
        <WorkspaceFrame
          title="帰り道"
          transport={{ tempo: 120 }}
          place="同期フォルダに保存"
          view={view}
          onView={(v) => setView(v as 'arrange' | 'mix')}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId="s1"
        >
          <p>view</p>
        </WorkspaceFrame>
      );
    }
    render(<Host />);
    await user().click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    await user().click(screen.getByRole('button', { name: /^録音\s*音声$/ }));
    await user().click(screen.getByTestId('arrange-open-mix'));
    expect(screen.getByRole('region', { name: 'MIX' })).toBeInTheDocument();
    expect(screen.getByTestId('strip-track:t1')).toHaveClass(/chosen/);

    const fader = screen.getByRole('slider', { name: '録音のフェーダー' });
    fireEvent.keyDown(fader, { key: 'PageUp' });
    await waitFor(() =>
      expect(engine.calls.at(-1)).toEqual({
        method: 'channel.set',
        params: {
          project: SONG_PROJECT,
          kind: 'track',
          id: 't1',
          gain: 0,
          pan: 0,
          sends: {},
        },
      }),
    );
    expect(text.get()).toContain('{x_mix: track:t1 | gain: -3}');
    fireEvent.keyUp(fader, { key: 'PageUp' });
    expect(text.get()).toContain('{x_mix: track:t1 | gain: 0}');

    // A return's M goes with its channel, the master's with the bus.
    await user().click(
      screen.getByRole('button', { name: 'リバーブをミュート' }),
    );
    await waitFor(() =>
      expect(engine.calls.at(-1)?.params).toMatchObject({
        kind: 'return',
        id: 'rv',
        mute: true,
      }),
    );
    await user().click(
      screen.getByRole('button', { name: 'マスターをミュート' }),
    );
    await waitFor(() =>
      expect(engine.calls.at(-1)).toEqual({
        method: 'project.set',
        params: { id: SONG_PROJECT, mute: true },
      }),
    );
  });

  it("sends the song's inserts after the channels and opens a plugin's window from the MIX view (D7-3)", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | track:t1 | clap:a.eq | EQ}
{x_insert: fx2 | master | clap:a.lim | Limiter | bypass: 1}
`);
    function Host() {
      return (
        <WorkspaceFrame
          title="帰り道"
          transport={{ tempo: 120 }}
          place="同期フォルダに保存"
          view="mix"
          onView={() => {}}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId="s1"
        >
          <p>view</p>
        </WorkspaceFrame>
      );
    }
    render(<Host />);
    await user().click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const sets = engine.calls
      .filter((c) => c.method === 'insert.set')
      .map((c) => c.params);
    expect(sets).toEqual([
      {
        project: SONG_PROJECT,
        kind: 'track',
        id: 't1',
        inserts: [{ id: 'fx1', plugin: 'clap:a.eq' }],
      },
      {
        project: SONG_PROJECT,
        kind: 'master',
        inserts: [{ id: 'fx2', plugin: 'clap:a.lim', bypass: true }],
      },
    ]);
    const methods = engine.calls.map((c) => c.method);
    expect(methods.indexOf('insert.set')).toBeLessThan(
      methods.indexOf('clip.set'),
    );

    const chip = await screen.findByRole('button', {
      name: 'EQ（動作中）の画面を開く（録音）',
    });
    await user().click(chip);
    await waitFor(() =>
      expect(engine.calls.at(-1)).toEqual({
        method: 'insert.editor',
        params: {
          project: SONG_PROJECT,
          kind: 'track',
          id: 't1',
          insert: 'fx1',
          open: true,
          title: 'EQ — 録音',
        },
      }),
    );
  });

  it("stores a plugin's state when its window closes, and on Ctrl+S (D7-3b)", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | track:t1 | clap:a.eq | EQ}
{x_insert: fx2 | master | clap:a.lim | Limiter}
`);
    text.setEditor((change) => {
      text.set(change(text.get()!));
      return true;
    });
    render(
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="mix"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
      >
        <p>view</p>
      </WorkspaceFrame>,
    );
    await user().click(screen.getByRole('button', { name: '再生' }));
    await user().click(
      await screen.findByRole('button', {
        name: 'EQ（動作中）の画面を開く（録音）',
      }),
    );
    const eq: InsertEditor = {
      project: SONG_PROJECT,
      kind: 'track',
      id: 't1',
      insert: 'fx1',
    };
    await waitFor(() =>
      expect(engine.calls.at(-1)?.method).toBe('insert.editor'),
    );
    // Ctrl+S stores it once the status lists the window (it stays open).
    await waitFor(
      async () => {
        fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true });
        expect(engine.stateCalls).toContainEqual(eq);
      },
      { timeout: 3000 },
    );
    await waitFor(() => expect(text.get()).toContain('EQ | state: '));
    const first = fakeStateName(1);
    expect(text.get()).toContain(
      `{x_insert: fx1 | track:t1 | clap:a.eq | EQ | state: ${first}}`,
    );

    // Closing it stores it again (a newer state), into the same line.
    const before = engine.stateCalls.length;
    engine.closeEditor(eq);
    await waitFor(() => expect(engine.stateCalls.length).toBe(before + 1), {
      timeout: 3000,
    });
    const last = fakeStateName(before + 1);
    await waitFor(() => expect(text.get()).toContain(`EQ | state: ${last}}`));
    // Only the window opened: the limiter's line names no state.
    expect(text.get()).toContain(
      '{x_insert: fx2 | master | clap:a.lim | Limiter}\n',
    );
    // The engine is given the state the line names now.
    await waitFor(
      () =>
        expect(
          engine.calls.filter((c) => c.method === 'insert.set').at(-1)?.params,
        ).toEqual({
          project: SONG_PROJECT,
          kind: 'track',
          id: 't1',
          inserts: [{ id: 'fx1', plugin: 'clap:a.eq', state: last }],
        }),
      { timeout: 3000 },
    );
  });

  it("stores a window's state closed right after it opened, and none of a song left (D7-3b)", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | track:t1 | clap:a.eq | EQ}
`);
    text.setEditor((change) => {
      text.set(change(text.get()!));
      return true;
    });
    const frameOf = (songId: string) => (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="mix"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId={songId}
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const { rerender } = render(frameOf('s1'));
    await user().click(screen.getByRole('button', { name: '再生' }));
    const chip = () =>
      screen.findByRole('button', { name: 'EQ（動作中）の画面を開く（録音）' });
    await user().click(await chip());
    const eq: InsertEditor = {
      project: SONG_PROJECT,
      kind: 'track',
      id: 't1',
      insert: 'fx1',
    };
    expect(engine.stateCalls).toEqual([]);
    engine.closeEditor(eq);
    await waitFor(() => expect(text.get()).toContain('EQ | state: '), {
      timeout: 3000,
    });

    // Open again, then go to another song: its window closes unsaved and
    // the engine's project is emptied before the next song loads.
    await user().click(await chip());
    await waitFor(() =>
      expect(engine.calls.at(-1)?.method).toBe('insert.editor'),
    );
    const saved = engine.stateCalls.length;
    const before = text.get();
    // A change not written yet is not said in the next song, nor written.
    engine.changeInsert(eq);
    await waitFor(() =>
      expect(screen.getByTestId('workspace-status')).toHaveTextContent(
        'EQ の変更はまだ曲に入っていません',
      ),
    );
    engine.calls.length = 0;
    rerender(frameOf('s2'));
    engine.closeEditor(eq);
    await waitFor(() =>
      expect(screen.getByTestId('workspace-status')).not.toHaveTextContent(
        '曲に入っていません',
      ),
    );
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true });
    await user().click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('project.remove'),
    );
    await new Promise((r) => setTimeout(r, 700));
    expect(engine.stateCalls.length).toBe(saved);
    expect(text.get()).toBe(before);
  });

  it("writes a changed plugin's state at the autosave's time and on Ctrl+S, saying so until then (D7-3b)", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | track:t1 | clap:a.eq | EQ}
{x_insert: fx2 | master | clap:a.lim | Limiter}
`);
    text.setEditor((change) => {
      text.set(change(text.get()!));
      return true;
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <WorkspaceFrame
          title="帰り道"
          transport={{ tempo: 120 }}
          place="同期フォルダに保存"
          view="mix"
          onView={() => {}}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId="s1"
        >
          <p>view</p>
        </WorkspaceFrame>,
      );
      fireEvent.click(screen.getByRole('button', { name: '再生' }));
      await screen.findByRole('button', {
        name: 'EQ（動作中）の画面を開く（録音）',
      });
      const limiter: InsertEditor = {
        project: SONG_PROJECT,
        kind: 'master',
        insert: 'fx2',
      };
      // Changed (its window was never opened here): said, then Ctrl+S
      // writes it.
      engine.changeInsert(limiter);
      await waitFor(() =>
        expect(screen.getByTestId('workspace-status')).toHaveTextContent(
          'Limiter の変更はまだ曲に入っていません（Ctrl+S で入れます）',
        ),
      );
      fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true });
      await waitFor(() => expect(engine.stateCalls).toEqual([limiter]));
      const first = fakeStateName(1);
      await waitFor(() =>
        expect(text.get()).toContain(
          `{x_insert: fx2 | master | clap:a.lim | Limiter | state: ${first}}`,
        ),
      );
      await waitFor(() =>
        expect(screen.getByTestId('workspace-status')).not.toHaveTextContent(
          '曲に入っていません',
        ),
      );

      // Changed again: written by itself within the autosave's longest wait.
      engine.changeInsert(limiter);
      await waitFor(() =>
        expect(screen.getByTestId('workspace-status')).toHaveTextContent(
          'Limiter の変更',
        ),
      );
      await act(async () => {
        vi.advanceTimersByTime(SAVE_MAX_MS - 1000);
      });
      expect(engine.stateCalls).toHaveLength(1);
      await act(async () => {
        vi.advanceTimersByTime(1500);
      });
      await waitFor(() => expect(engine.stateCalls).toHaveLength(2));
      await waitFor(() =>
        expect(text.get()).toContain(`Limiter | state: ${fakeStateName(2)}}`),
      );
      // Turned on while each save runs, so no status read shows it saved:
      // still written every turn.
      const store = engine.insertState;
      engine.insertState = (who) => {
        // In the same turn: no status read can come between.
        const answer = store(who);
        engine.changeInsert(who);
        return answer;
      };
      const notice = () => screen.getByTestId('workspace-status');
      await waitFor(() =>
        expect(notice()).not.toHaveTextContent('曲に入っていません'),
      );
      engine.changeInsert(limiter);
      await waitFor(() =>
        expect(notice()).toHaveTextContent('曲に入っていません'),
      );
      for (const calls of [3, 4]) {
        await act(async () => {
          vi.advanceTimersByTime(SAVE_MAX_MS);
        });
        await waitFor(() => expect(engine.stateCalls).toHaveLength(calls));
      }
      // The EQ nobody changed keeps its line.
      expect(text.get()).toContain(
        '{x_insert: fx1 | track:t1 | clap:a.eq | EQ}\n',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('measures the song for the initial balance and writes the faders (D7-4)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_clip: c4 | t1 | ${HERE} | bar: 3.1 | in: 0 | len: 10 | mute: 1}
`);
    text.setEditor((change) => {
      text.set(change(text.get()!));
      return true;
    });
    render(
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="mix"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
        storage={createMemoryStorage()}
      >
        <p>view</p>
      </WorkspaceFrame>,
    );
    // The engine starts for it, with the song loaded first.
    await user().click(
      await screen.findByRole('button', { name: '測って適用' }),
    );
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('loudness.measure'),
    );
    const methods = engine.calls.map((c) => c.method);
    expect(methods.indexOf('clip.set')).toBeLessThan(
      methods.indexOf('loudness.measure'),
    );
    // The song's tempo and the clips its lines leave unmuted.
    expect(
      engine.calls.find((c) => c.method === 'loudness.measure')?.params,
    ).toEqual({ project: SONG_PROJECT, bpm: 120, clips: ['c1', 'c2'] });
    // 「録音」 is other (−7 LU) at −18 LUFS: −20 − 7 + 18.
    await waitFor(() =>
      expect(text.get()).toContain('{x_mix: track:t1 | gain: -9}'),
    );
  });

  it('says how late the plugins make the song in the MIX view (D7-3c)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | master | clap:a.lim | Limiter}
`);
    render(
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="mix"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
      >
        <p>view</p>
      </WorkspaceFrame>,
    );
    await user().click(screen.getByRole('button', { name: '再生' }));
    const status = await engine.status();
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    expect(
      screen.queryByTestId('workspace-cpu')?.textContent ?? '',
    ).not.toContain('遅れ');
    // 480 frames at 48 kHz.
    engine.set({ meters: { ...status.meters!, latency: 480 } });
    await waitFor(() =>
      expect(screen.getByTestId('workspace-cpu')).toHaveTextContent(
        'プラグインの遅れ 10.0 ms',
      ),
    );
  });

  it('shows an insert the desktop stopped, says so and sends the chains again (D7-3b)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`${WITH_CLIPS}{x_insert: fx1 | track:t1 | clap:a.eq | EQ}
`);
    render(
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="mix"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
      >
        <p>view</p>
      </WorkspaceFrame>,
    );
    await user().click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', {
      name: 'EQ（動作中）の画面を開く（録音）',
    });
    const sets = () => engine.calls.filter((c) => c.method === 'insert.set');
    const before = sets().length;
    engine.set({
      stopped: [
        { project: SONG_PROJECT, kind: 'track', id: 't1', insert: 'fx1' },
      ],
    });
    expect(
      await screen.findByRole('button', {
        name: /^EQ（止めました（エンジンが落ちたため））/,
      }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('workspace-status')).toHaveTextContent(
      'EQ を止めました（続けてエンジンを落としたため）',
    );
    await waitFor(() => expect(sets().length).toBeGreaterThan(before));

    engine.set({ stopped: [], withoutPlugins: true });
    await waitFor(() =>
      expect(screen.getByTestId('workspace-status')).toHaveTextContent(
        'プラグインなしで起動しました',
      ),
    );
  });

  it('sends the clips that play, and a waiting one again until its file comes', async () => {
    const missing = new Set([COMING]);
    const engine = withMissingBlobs(createFakeAudioEngine(), missing);
    const text = createSongTextStore();
    text.set(WITH_CLIPS);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(frame(engine, text));
      fireEvent.click(screen.getByRole('button', { name: '再生' }));
      await waitFor(() =>
        expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
      );
      const methods = engine.calls.map((c) => c.method);
      expect(methods.indexOf('clip.set')).toBeGreaterThan(
        methods.indexOf('part.mix'),
      );
      // c3 has no range: not sent. The text is 4/4: bar 2 = 3840. (The
      // engine running may already have sent the waiting c2 again.)
      expect(clipSets(engine).slice(0, 2)).toEqual([
        {
          project: SONG_PROJECT,
          id: 'c1',
          blob: HERE,
          in: 0,
          len: 48000,
          tick: 3840,
          gain: -3,
          mute: false,
          start: null,
          end: null,
          track: 't1',
        },
        expect.objectContaining({ id: 'c2', blob: COMING }),
      ]);

      engine.calls.length = 0;
      missing.clear();
      await act(async () => {
        vi.advanceTimersByTime(WAITING_CLIPS_EVERY_MS + 100);
      });
      await waitFor(() =>
        expect(clipSets(engine).map((p) => p.id)).toEqual(['c2']),
      );
      // Nothing waits any more: nothing is sent again.
      engine.calls.length = 0;
      await act(async () => {
        vi.advanceTimersByTime(WAITING_CLIPS_EVERY_MS * 2);
      });
      expect(clipSets(engine)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceFrame and MIDI tracks (#340 D11)', () => {
  const MID = `${'5'.repeat(64)}.mid`;
  const midiCalls = (engine: ReturnType<typeof createFakeAudioEngine>) =>
    engine.calls.filter((c) => c.method.startsWith('midi.'));

  it('sends them with the song, a late file again, and takes them out', async () => {
    const engine = createFakeAudioEngine();
    let late = true;
    const call = engine.call;
    engine.call = async (method, params) => {
      const answer = await call(method, params);
      return method === 'midi.set'
        ? { waiting: late ? ['k1'] : [], failed: [] }
        : answer;
    };
    const text = createSongTextStore();
    text.set(`{title: 帰り道}
{x_track: m1 | ピアノ | midi}
{x_clip: k1 | m1 | ${MID} | bar: 2.1 | in: 0 | len: 960}
`);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(frame(engine, text));
      fireEvent.click(screen.getByRole('button', { name: '再生' }));
      await waitFor(() =>
        expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
      );
      expect(midiCalls(engine)[0].params).toEqual({
        project: SONG_PROJECT,
        track: 'm1',
        sound: 'chords',
        clips: [{ id: 'k1', blob: MID, tick: 3840, in: 0, len: 960 }],
        mute: false,
      });
      const pass = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      engine.calls.length = 0;
      late = false;
      await pass(WAITING_CLIPS_EVERY_MS + 100);
      expect(midiCalls(engine)).toHaveLength(1);
      engine.calls.length = 0;
      await pass(WAITING_CLIPS_EVERY_MS * 2);
      expect(midiCalls(engine)).toEqual([]);

      act(() => text.set('{title: 帰り道}\n'));
      await pass(LOAD_AFTER_MS + 100);
      expect(midiCalls(engine)).toEqual([
        {
          method: 'midi.remove',
          params: { project: SONG_PROJECT, track: 'm1' },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

const NO_SONG = {};

describe('WorkspaceFrame and a version of a MIDI clip (#340 D11)', () => {
  it('plays it alone: the song is silent until it stops, whatever is loaded', async () => {
    const engine = createFakeAudioEngine();
    const player = createVersionPlayer(engine);
    const clip = (file: string) =>
      `{x_clip: k1 | m1 | ${file.repeat(64)}.mid | bar: 2.1 | in: 0 | len: 960}`;
    const text = createSongTextStore();
    const song = `{title: 帰り道}\n{x_track: m1 | ピアノ | midi}\n${clip('5')}\n`;
    text.set(song);
    const mutes = () =>
      engine.calls
        .filter(
          (c) =>
            c.method === 'project.set' &&
            (c.params as { id: string }).id === SONG_PROJECT,
        )
        .map((c) => (c.params as { mute: boolean }).mute);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const pass = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      const view = render(
        cloneElement(frame(engine, text), { versionPlayer: player }),
      );
      await pass(50);
      act(() => player.play(clip('6')));
      await pass(300);
      expect(player.get()).toMatchObject({ error: null, playing: clip('6') });
      expect(mutes().at(-1)).toBe(true);
      expect(engine.calls).toContainEqual({
        method: 'midi.set',
        params: expect.objectContaining({ project: AUDITION_PROJECT }),
      });
      // A load meanwhile leaves it silent.
      act(() =>
        text.set(song.replace('帰り道', '別の題').replace('2.1', '3.1')),
      );
      await pass(LOAD_AFTER_MS + 300);
      expect(mutes().at(-1)).toBe(true);
      act(() => player.stop());
      await pass(300);
      expect(mutes().at(-1)).toBe(false);
      view.unmount();
      expect(player.get().ready).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceFrame and a MIDI clip that could not be read (#340 D11)', () => {
  it('forgets the failure once the track was sent again', async () => {
    const engine = createFakeAudioEngine();
    let bad = true;
    const call = engine.call;
    engine.call = async (method, params) => {
      const answer = await call(method, params);
      return method === 'midi.set'
        ? {
            waiting: bad ? ['k2'] : [],
            failed: bad ? [{ id: 'k1', error: 'not MIDI' }] : [],
          }
        : answer;
    };
    const text = createSongTextStore();
    text.set(`{title: 帰り道}
{x_track: m1 | ピアノ | midi}
{x_clip: k1 | m1 | ${'5'.repeat(64)}.mid | bar: 2.1 | in: 0 | len: 960}
{x_clip: k2 | m1 | ${'6'.repeat(64)}.mid | bar: 3.1 | in: 0 | len: 960}
`);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = renderHook(() =>
        useWorkspaceEngine(engine, NO_SONG, text, 's1'),
      );
      await act(async () => {
        await result.current.prepare();
      });
      expect(result.current.failedClips).toEqual(['k1']);
      bad = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WAITING_CLIPS_EVERY_MS + 600);
      });
      expect(result.current.failedClips).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('WorkspaceFrame and audio clips that cannot play (#242 D6-2)', () => {
  const ONLY_CLIPS = `{title: 帰り道}
{x_track: t1 | 録音 | audio}
{x_clip: c1 | t1 | ${HERE} | bar: 1.1 | in: 0 | len: 10}
`;

  it('keeps saying a clip could not be read after ▶', async () => {
    const engine = createFakeAudioEngine();
    const call = engine.call;
    engine.call = async (method, params) => {
      if (method === 'clip.set') {
        engine.calls.push({ method, params });
        throw new Error('not a WAV file');
      }
      return call(method, params);
    };
    const text = createSongTextStore();
    text.set(ONLY_CLIPS);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    expect(
      await screen.findByText(/音声クリップ c1 を読めませんでした/),
    ).toBeInTheDocument();
  });

  it('takes a song of clips only out when the frame goes', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(ONLY_CLIPS);
    const { unmount } = render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    expect(clipSets(engine).map((p) => p.id)).toEqual(['c1']);
    engine.calls.length = 0;
    unmount();
    // (The tempo the running engine got may land in between.)
    await waitFor(() =>
      expect(
        engine.calls
          .map((c) => c.method)
          .filter((m) => m !== 'transport.tempo'),
      ).toEqual(['transport.stop', 'project.remove']),
    );
  });
});

describe('WorkspaceFrame records takes (#242 D6-2)', () => {
  /** A song store whose "editor" applies edits to its text. */
  function editable(text: string) {
    const store = createSongTextStore();
    store.set(text);
    store.setEditor((change) => {
      store.set(change(store.get() ?? ''));
      return true;
    });
    return store;
  }

  it('starts on a beat, counts in, records and puts the take in the song', async () => {
    const engine = createFakeAudioEngine();
    const text = editable(SONG);
    render(frame(engine, text));
    // Start the engine, then stand between beats 3 and 4 of bar 1.
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await screen.findByRole('button', { name: '再生' });
    engine.set({
      meters: { ...(await engine.status()).meters!, seconds: 1.3 },
    });
    engine.calls.length = 0;
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await waitFor(() => expect(engine.records).toEqual(['start']));
    // 120 bpm: beat 3 starts at 1 s.
    expect(engine.calls).toContainEqual({
      method: 'transport.seek',
      params: { seconds: 1 },
    });
    const stop = await screen.findByRole('button', { name: '録音を止める' });
    expect(stop).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('録音：カウントイン')).toBeInTheDocument();
    // The engine refuses the transport while recording; ■ ends the take.
    for (const name of ['ループ', '先頭へ', 'クリック']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();

    engine.countInDone();
    await screen.findByText(/録音中 0:00/, {}, { timeout: 2000 });
    engine.advance(2);
    fireEvent.click(stop);
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']));
    await waitFor(() =>
      expect(text.get()).toContain('{x_track: rec | 録音 | audio}'),
    );
    expect(text.get()).toContain(
      `{x_clip: take-1 | rec | ${'ef'.repeat(32)}.wav | at: A#1 1.3 | bar: 1.3 | in: 96000 | len: 96000 | rate: 48000}`,
    );
    // No loopback measured for this setup: said once the take is in.
    expect(
      await screen.findByText(/この組み合わせの遅れはまだ測っていない/),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '録音' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('keeps nothing when stopped during the count-in', async () => {
    const engine = createFakeAudioEngine();
    const text = editable(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    fireEvent.click(
      await screen.findByRole('button', { name: '録音を止める' }),
    );
    expect(
      await screen.findByText(
        'カウントインのうちに止めたので、録音しませんでした',
      ),
    ).toBeInTheDocument();
    expect(text.get()).toBe(SONG);
  });

  it('ends a take with ■ too', async () => {
    const engine = createFakeAudioEngine();
    // Measured: nothing more to say.
    await engine.start();
    await engine.measureLatency();
    const text = editable(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await screen.findByRole('button', { name: '録音を止める' });
    engine.countInDone();
    await screen.findByText(/録音中/, {}, { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']));
    await waitFor(() => expect(text.get()).toContain('take-1'));
    expect(screen.queryByText(/遅れはまだ測っていない/)).toBeNull();
  });

  it('stores a take that reached its limit', async () => {
    const engine = createFakeAudioEngine();
    const text = editable(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await screen.findByRole('button', { name: '録音を止める' });
    engine.countInDone();
    await screen.findByText(/録音中/, {}, { timeout: 2000 });
    // Started but not playing for a moment is no limit.
    expect(engine.records).toEqual(['start']);
    engine.reachLimit();
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']), {
      timeout: 2000,
    });
    await waitFor(() => expect(text.get()).toContain('take-1'));
  });

  it('stores what a full disk left of a take, and says why it stopped', async () => {
    const engine = createFakeAudioEngine();
    const text = editable(SONG);
    render(frame(engine, text));
    const record = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '録音' }));
      await screen.findByRole('button', { name: '録音を止める' });
      engine.countInDone();
      await screen.findByText(/録音中/, {}, { timeout: 2000 });
    };
    const times = { rate: 48000, in: 0, len: 48000, tick: 0 };
    const error = 'take-1.wav: the disk is full';
    await record();
    engine.nextStop({
      ...times,
      dropped: 0,
      limited: false,
      measured: true,
      error,
      takes: [{ blob: `${'ab'.repeat(32)}.wav`, channels: [1] }],
    });
    engine.failWriting();
    expect(
      await screen.findByText(
        /録音を途中で止めました（take-1.wav: the disk is full）/,
      ),
    ).toBeInTheDocument();
    expect(text.get()).toContain('take-1');

    // The blob cannot be written either: where the take is.
    await record();
    engine.nextStop({
      ...times,
      dropped: 0,
      limited: false,
      error,
      takes: [{ error: 'no room', path: 'C:/takes/take-2.wav', channels: [1] }],
    });
    engine.failWriting();
    expect(
      await screen.findByText(
        /録音を途中で止めました.*保存できませんでした（no room）.*C:\/takes\/take-2.wav/,
      ),
    ).toBeInTheDocument();
    expect(text.get()).not.toContain('take-2');
  });

  it('stops a take on a song switch and leaves the other song alone', async () => {
    const engine = createFakeAudioEngine();
    const text = editable(SONG);
    const { rerender } = render(frame(engine, text, 'song-a'));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await screen.findByRole('button', { name: '録音を止める' });
    engine.countInDone();
    await screen.findByText(/録音中/, {}, { timeout: 2000 });
    // The store now edits the other song's text.
    text.set(SONG);
    rerender(frame(engine, text, 'song-b'));
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']));
    expect(
      await screen.findByText(/テイクを曲に書けませんでした/),
    ).toBeInTheDocument();
    expect(text.get()).toBe(SONG);
  });

  it('stops a take whose song was left while it was starting', async () => {
    const engine = createFakeAudioEngine();
    const start = engine.recordStart;
    let open = () => {};
    const opened = new Promise<void>((done) => (open = done));
    const asked = vi.fn();
    engine.recordStart = async (takes) => {
      asked();
      await opened;
      return start(takes);
    };
    const text = editable(SONG);
    const { rerender } = render(frame(engine, text, 'song-a'));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await waitFor(() => expect(asked).toHaveBeenCalled());
    rerender(frame(engine, text, 'song-b'));
    open();
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']));
    expect(text.get()).toBe(SONG);
  });

  it('records though a status from before the engine ran answers late', async () => {
    const engine = createFakeAudioEngine();
    const status = engine.status;
    render(frame(engine, editable(SONG)));
    const late: (() => void)[] = [];
    const start = engine.start;
    engine.start = async () => {
      const old = await status();
      engine.status = () => new Promise((done) => late.push(() => done(old)));
      await waitFor(() => expect(late.length).toBeGreaterThan(0), {
        timeout: 2000,
      });
      engine.status = status;
      const now = await start();
      setTimeout(() => late.forEach((answer) => answer()));
      return now;
    };
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    expect(
      await screen.findByText(/録音：カウントイン/, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(engine.records).toEqual(['start']);
  });

  it('stops a take when an older status answers after it began', async () => {
    const engine = createFakeAudioEngine();
    const status = engine.status;
    const text = editable(SONG);
    const { rerender } = render(frame(engine, text, 'song-a'));
    await engine.start();
    // Reads from before the take that answer late; the later ones never do.
    const late: (() => void)[] = [];
    const start = engine.recordStart;
    engine.recordStart = async (takes) => {
      const old = await status();
      engine.status = () => new Promise((done) => late.push(() => done(old)));
      await waitFor(() => expect(late.length).toBeGreaterThan(0), {
        timeout: 2000,
      });
      engine.status = status;
      return start(takes);
    };
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await screen.findByRole('button', { name: '録音を止める' });
    await screen.findByText(/録音：カウントイン/);
    engine.status = () => new Promise(() => {});
    await act(async () => late.forEach((answer) => answer()));
    expect(screen.getByText(/録音：カウントイン/)).toBeInTheDocument();
    engine.status = status;
    rerender(frame(engine, text, 'song-b'));
    await waitFor(() => expect(engine.records).toEqual(['start', 'stop']));
  });

  it('stops a take once, also when its song is left while it is stored', async () => {
    const engine = createFakeAudioEngine();
    const stop = engine.recordStop;
    let store = () => {};
    const stored = new Promise<void>((done) => (store = done));
    const asked = vi.fn();
    engine.recordStop = async () => {
      asked();
      await stored;
      return stop();
    };
    const text = editable(SONG);
    const { rerender } = render(frame(engine, text, 'song-a'));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    const button = await screen.findByRole('button', { name: '録音を止める' });
    engine.countInDone();
    await screen.findByText(/録音中/, {}, { timeout: 2000 });
    fireEvent.click(button);
    rerender(frame(engine, text, 'song-b'));
    store();
    // What became of it stays said.
    expect(
      await screen.findByText(/テイクを曲に書けませんでした/),
    ).toBeInTheDocument();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('records onto the track R chose, with its channel (D6-3c)', async () => {
    const engine = createFakeAudioEngine();
    await engine.setTrackInput('s1', 'g1', 2);
    const text = editable(
      `${SONG}{x_track: rec | 録音 | audio}\n{x_track: g1 | ギター | audio}\n`,
    );
    const arrange = (songId: string) => (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="arrange"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId={songId}
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const view = render(arrange('s1'));
    const r = screen.getByRole('button', { name: 'ギターに録音する' });
    fireEvent.click(r);
    expect(r).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await waitFor(() => expect(engine.recordChannels).toEqual([[[2]]]));
    await screen.findByRole('button', { name: '録音を止める' });
    // While a take runs, nothing in the arrange view changes.
    expect(r).toBeDisabled();
    expect(screen.getByTestId('arrange-add-track')).toBeDisabled();
    engine.countInDone();
    await screen.findByText(/録音中/, {}, { timeout: 2000 });
    engine.advance(1);
    fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
    await waitFor(() => expect(text.get()).toContain('take-1 | g1 |'));
    expect(text.get()).not.toContain('take-1 | rec |');

    // R is this song's: another song starts without it, on channel 1.
    view.rerender(arrange('s2'));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'ギターに録音する' }),
      ).toHaveAttribute('aria-pressed', 'false'),
    );
    fireEvent.click(await screen.findByRole('button', { name: '録音' }));
    await waitFor(() => expect(engine.recordChannels).toEqual([[[2]], [[1]]]));
  });

  it('takes R off when its track leaves the song away from the arrange view', async () => {
    const engine = createFakeAudioEngine();
    const with2 = `${SONG}{x_track: g1 | ギター | audio}\n`;
    const text = editable(with2);
    const frameOn = (view: 'arrange' | 'score') => (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view={view}
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const view = render(frameOn('arrange'));
    // The song as read once (with its track) before R goes on.
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    fireEvent.click(screen.getByRole('button', { name: 'ギターに録音する' }));
    view.rerender(frameOn('score'));
    act(() => text.set(SONG));
    await new Promise((r) => setTimeout(r, 1300));
    text.set(with2);
    view.rerender(frameOn('arrange'));
    expect(
      screen.getByRole('button', { name: 'ギターに録音する' }),
    ).toHaveAttribute('aria-pressed', 'false');
  });

  it('says when the input lacks the channel chosen for the track', async () => {
    const engine = createFakeAudioEngine();
    await engine.setTrackInput('s1', 'g1', 5);
    const text = editable(`${SONG}{x_track: g1 | ギター | audio}\n`);
    render(
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="arrange"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
      >
        <p>view</p>
      </WorkspaceFrame>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'ギターに録音する' }));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    expect(
      await screen.findByText(
        '録音：カウントイン · マイク配列 (内蔵) には 5 チャンネル目がないので、1 チャンネル目を録っています',
      ),
    ).toBeInTheDocument();
  });

  describe('several tracks at once (#303)', () => {
    const THREE =
      `${SONG}{x_track: g1 | ギター | audio}\n` +
      `{x_track: b1 | ベース | audio}\n{x_track: v1 | 歌 | audio}\n`;
    const arrange = (
      engine: ReturnType<typeof createFakeAudioEngine>,
      text: ReturnType<typeof editable>,
      songId = 's1',
    ) => (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120 }}
        place="同期フォルダに保存"
        view="arrange"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId={songId}
        storage={createMemoryStorage()}
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const arm = (...names: string[]) => {
      for (const name of names)
        fireEvent.click(
          screen.getByRole('button', { name: `${name}に録音する` }),
        );
    };
    const four = () =>
      createFakeAudioEngine({
        devices: {
          ...FAKE_DEVICES,
          inputs: FAKE_DEVICES.inputs.map((d) => ({ ...d, channels: 4 })),
        },
      });
    const record = async (engine: ReturnType<typeof four>) => {
      fireEvent.click(screen.getByRole('button', { name: '録音' }));
      await screen.findByRole('button', { name: '録音を止める' });
      engine.countInDone();
      await screen.findByText(/録音中/, {}, { timeout: 2000 });
      engine.advance(1);
    };

    it('records each armed track’s input, all clips in one edit', async () => {
      const engine = four();
      await engine.setTrackInput('s1', 'g1', 3, true);
      const text = editable(THREE);
      const edit = vi.spyOn(text, 'edit');
      render(arrange(engine, text));
      // Pressed in another order than the song's.
      arm('ベース', 'ギター');
      await record(engine);
      expect(engine.recordChannels).toEqual([[[3, 4], [1]]]);
      // Storing takes a moment: said, and nothing can be started.
      const stop = engine.recordStop;
      let store = () => {};
      const stored = new Promise<void>((done) => (store = done));
      engine.recordStop = async () => {
        await stored;
        return stop();
      };
      fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
      expect(
        await screen.findByText(/テイクを保存しています/),
      ).toBeInTheDocument();
      expect(screen.getByTestId('arrange-add-track')).toBeDisabled();
      edit.mockClear();
      store();
      await waitFor(() => expect(text.get()).toContain('take-1 | g1 |'));
      expect(text.get()).toContain('take-2 | b1 |');
      expect(text.get()).not.toContain('take-3');
      expect(edit).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/テイクを保存しています/)).toBeNull();
    });

    it('says it is storing also when stopped the moment 録音中 shows', async () => {
      const engine = four();
      render(arrange(engine, editable(THREE)));
      arm('ギター');
      fireEvent.click(screen.getByRole('button', { name: '録音' }));
      await screen.findByRole('button', { name: '録音を止める' });
      engine.recordStop = () => new Promise(() => {});
      // Pressed right after the page was drawn, before anything else ran.
      const pressed = new Promise<void>((done) => {
        const seen = new MutationObserver(() => {
          if (!screen.queryByText(/録音中/)) return;
          seen.disconnect();
          screen.getByRole('button', { name: '録音を止める' }).click();
          done();
        });
        seen.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      });
      engine.countInDone();
      await pressed;
      expect(
        await screen.findByText(/テイクを保存しています/),
      ).toBeInTheDocument();
    });

    describe('MIDI tracks (D11)', () => {
      const MIDI =
        `${SONG}{x_track: g1 | ギター | audio}\n` +
        '{x_track: m1 | ドラム | midi | sound: drums}\n' +
        '{x_track: m2 | ピアノ | midi | sound: chords}\n';

      it('records what is played along with audio, in one edit', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm1', 'aD5');
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const text = editable(MIDI);
        render(arrange(engine, text));
        arm('ドラム', 'ギター', 'ピアノ');
        await record(engine);
        expect(engine.recordChannels).toEqual([[[1]]]);
        expect(engine.recordMidi[0]).toEqual([
          expect.objectContaining({ track: 'm1', device: 'aD5' }),
          expect.objectContaining({ track: 'm2', device: 'D1' }),
        ]);
        const edit = vi.spyOn(text, 'edit');
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        await waitFor(() => expect(text.get()).toContain('midi-2 | m2 |'));
        expect(text.get()).toContain('take-1 | g1 |');
        expect(text.get()).toContain('midi-1 | m1 |');
        expect(text.get()).toContain('sound: drums | kit: ad5}');
        expect(edit).toHaveBeenCalledTimes(1);
      });

      it('sounds and draws what is played on armed tracks', async () => {
        const engine = four();
        const midi = createFakeMidi({ inputs: ['aD5', 'D1'] });
        await engine.setTrackMidi('s1', 'm1', 'aD5');
        await engine.setTrackMidi('s1', 'm2', 'D1', true);
        const frame = (songId: string) => (
          <MidiProvider commands={midi}>
            {arrange(engine, editable(MIDI), songId)}
          </MidiProvider>
        );
        const text = editable(MIDI);
        const view = render(
          <MidiProvider commands={midi}>{arrange(engine, text)}</MidiProvider>,
        );
        // The first call takes long; R goes off meanwhile.
        const { monitor } = midi;
        let release: (() => void) | null = null;
        midi.monitor = async (tracks) => {
          midi.monitor = monitor;
          await new Promise<void>((done) => {
            release = done;
          });
          return monitor(tracks);
        };
        arm('ドラム', 'ピアノ');
        await waitFor(() => expect(release).not.toBeNull());
        arm('ピアノ');
        await act(async () => release!());
        // Only the one switched on, and nothing after it.
        await waitFor(() => expect(midi.monitored).toHaveLength(2));
        expect(midi.monitored[1]).toEqual([]);
        arm('ピアノ');
        await waitFor(() => expect(midi.monitored).toHaveLength(3));
        expect(midi.monitored[0]).toEqual([
          expect.objectContaining({ track: 'm2', device: 'D1' }),
        ]);
        await waitFor(async () =>
          expect((await engine.status()).state).toBe('running'),
        );
        await record(engine);
        engine.playNote('D1', 60, 90);
        engine.advance(0.5);
        await waitFor(() =>
          expect(
            screen
              .getByTestId('live-m2-notes')
              .querySelector('path')
              ?.getAttribute('d'),
          ).toMatch(/^M/),
        );
        expect(screen.getByTestId('live-m1')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        await waitFor(() => expect(text.get()).toContain('midi-2 | m2 |'));
        await waitFor(() => expect(screen.queryByTestId('live-m2')).toBeNull());
        // Another song: nothing of this one sounds any more.
        view.rerender(frame('s2'));
        await waitFor(() => expect(midi.monitored.at(-1)).toEqual([]));
      });

      it('plays the clip in the piano roll as it is, and saves it before a take', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const blob = `${'5'.repeat(64)}.mid`;
        const text = editable(
          `${MIDI}{x_clip: k1 | m2 | ${blob} | bar: 1.1 | in: 0 | len: 15360}\n`,
        );
        render(arrange(engine, text));
        fireEvent.click(screen.getByRole('button', { name: '再生' }));
        const sent = () =>
          engine.calls
            .filter((c) => c.method === 'midi.set')
            .map(
              (c) =>
                (c.params as { track: string; clips?: { edit?: number }[] })
                  .clips?.[0],
            )
            .findLast((c) => c !== undefined);
        await waitFor(() => expect(sent()).toMatchObject({ blob }));
        expect(sent()).not.toHaveProperty('edit');
        fireEvent.doubleClick(screen.getByTestId('clip-k1'));
        const roll = await screen.findByTestId('piano-roll-notes');
        await screen.findByTestId('note-0');
        fireEvent.keyDown(roll, { key: 'Tab' });
        fireEvent.keyDown(roll, { key: 'ArrowUp' });
        await waitFor(() => expect(sent()).toMatchObject({ edit: 1, rev: 1 }));
        fireEvent.keyDown(roll, { key: 'ArrowUp' });
        await waitFor(() => expect(sent()).toMatchObject({ edit: 1, rev: 2 }));
        expect(text.get()).toContain(blob);
        fireEvent.click(screen.getByRole('button', { name: '停止' }));
        await waitFor(() =>
          expect(engine.calls.at(-1)?.method).not.toBe('transport.play'),
        );
        arm('ピアノ');
        let atStart = '';
        const { recordStart } = engine;
        engine.recordStart = (...args) => {
          atStart = text.get()!;
          return recordStart(...args);
        };
        engine.midiEdit.failNextSave('no room');
        fireEvent.click(screen.getByRole('button', { name: '録音' }));
        await screen.findByText(/保存できないので、録音を始めませんでした/);
        expect(atStart).toBe('');
        await record(engine);
        expect(atStart).not.toContain(blob);
        // From its file again, and nothing can be changed.
        await waitFor(() => expect(sent()).not.toHaveProperty('edit'));
        const changes = engine.midiEdit.changes.length;
        fireEvent.keyDown(roll, { key: 'ArrowUp' });
        expect(engine.midiEdit.changes).toHaveLength(changes);
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        await screen.findByRole('button', { name: '録音' });
      });

      it('adds what is played to the clip there with 重ね録り, and undoes it', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const text = editable(MIDI);
        render(arrange(engine, text));
        const toggle = () => screen.getByTestId('arrange-overdub');
        const stop = async () => {
          fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
          await screen.findByRole('button', { name: '録音' });
        };
        arm('ピアノ');
        // Nothing there yet: a new clip.
        fireEvent.click(toggle());
        expect(toggle()).toHaveAttribute('aria-pressed', 'true');
        await record(engine);
        expect(toggle()).toBeDisabled();
        expect(toggle()).toHaveAttribute('title', '録音中は直せません');
        await stop();
        expect(await screen.findByTestId('arrange-taken')).toHaveTextContent(
          'ピアノ に録りました',
        );
        const first = text.get()!;
        expect(first).toContain('midi-1 | m2 |');

        const merge = vi.spyOn(engine, 'mergeMidi');
        await engine.call('transport.seek', { seconds: 0 });
        await record(engine);
        await stop();
        await waitFor(() =>
          expect(screen.getByTestId('arrange-taken')).toHaveTextContent(
            'midi-1 に 38 個の音符を足しました',
          ),
        );
        expect(merge.mock.calls[0][2]).toBe(0);
        expect(text.get()).toContain(`midi-1 | m2 | ${'e'.repeat(64)}.mid`);
        expect(text.get()).not.toMatch(/midi-2|mute/);
        fireEvent.click(
          within(screen.getByTestId('arrange-taken')).getByRole('button', {
            name: '元に戻す',
          }),
        );
        expect(text.get()).toBe(first);
        expect(screen.queryByTestId('arrange-taken')).toBeNull();

        // A clip whose file is not here: what was played stands beside it.
        merge.mockResolvedValueOnce({ waiting: true });
        await engine.call('transport.seek', { seconds: 0 });
        await record(engine);
        await stop();
        expect(
          await screen.findByText(
            /「ピアノ」に弾いたものは新しいクリップにしました（前のクリップのファイルがまだ届いていません）/,
          ),
        ).toBeInTheDocument();
        expect(text.get()).toContain('midi-2 | m2 |');
        expect(text.get()).not.toContain('mute');

        // Changed by someone while it ran: not into what they made of it.
        const merges = merge.mock.calls.length;
        await engine.call('transport.seek', { seconds: 0 });
        await record(engine);
        act(() => {
          text.edit((s) => s.replace(/(midi-2 \|.*)\}/, '$1 | gain: -3}'));
        });
        await stop();
        await waitFor(() => expect(text.get()).toContain('midi-3 | m2 |'));
        expect(merge).toHaveBeenCalledTimes(merges);
        expect(text.get()).not.toContain('mute');

        // Off: the new clip mutes the ones under it.
        fireEvent.click(toggle());
        await engine.call('transport.seek', { seconds: 0 });
        await record(engine);
        await stop();
        await waitFor(() =>
          expect(screen.getByTestId('arrange-taken')).toHaveTextContent(
            'ピアノ に録りました · 前の midi-1 ほか 2 件 は消音にしました',
          ),
        );
      });

      it('records over the loop, and changes which pass is heard', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const text = editable(MIDI);
        render(arrange(engine, text));
        arm('ピアノ');
        fireEvent.click(screen.getByTestId('transport-loop'));
        await screen.findByTestId('arrange-loop');
        // The playhead is elsewhere: it begins with the loop.
        await engine.call('transport.seek', { seconds: 3 });
        await record(engine);
        expect(engine.recordLoops).toEqual([{ overdub: false }]);
        const { startBar, endBar } = (await engine.status()).meters!.loop!;
        const lap = ((endBar - startBar) * 4 * 60) / 120;
        const pass = async (n: number) => {
          await waitFor(() =>
            expect(screen.getByTestId('arrange-loop-take')).toHaveTextContent(
              `ループ録音 · ${n} 周目`,
            ),
          );
        };
        await pass(1);
        for (let i = 0; i < 40; i++) {
          const m = (await engine.status()).meters!;
          if (m.recording!.pass === 3) break;
          engine.advance(lap / 4);
        }
        await pass(3);
        expect(screen.getByTestId('live-m2')).toHaveTextContent(
          '● 録音中 · ループ 3 周目',
        );
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        expect(await screen.findByTestId('arrange-taken')).toHaveTextContent(
          'ループ録音：3 周を録りました · 最後の周が鳴っています',
        );
        const muted = () =>
          parseSong(text.get()!).timeline!.clips.map((c) => c.mute);
        expect(muted()).toEqual([true, true, false]);

        const recorded = text.get();
        fireEvent.click(screen.getByTestId('takes-midi-3'));
        fireEvent.click(screen.getByRole('button', { name: /^2 周目/ }));
        expect(muted()).toEqual([true, false, true]);
        expect(screen.getByTestId('arrange-live')).toHaveTextContent(
          '2 周目 を鳴らします',
        );
        await waitFor(() =>
          expect(screen.getByTestId('clip-midi-2')).toHaveFocus(),
        );
        // Back to the last: the text is the recorded one again.
        fireEvent.click(screen.getByTestId('takes-midi-2'));
        fireEvent.click(screen.getByRole('button', { name: /^3 周目/ }));
        expect(text.get()).toBe(recorded);

        // Laid over each other: one new clip where none sounds.
        act(() => {
          text.edit(() => MIDI);
        });
        fireEvent.click(screen.getByTestId('arrange-overdub'));
        await record(engine);
        engine.advance(lap * 1.5);
        await pass(2);
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        await waitFor(() =>
          expect(screen.getByTestId('arrange-taken')).toHaveTextContent(
            'ループ録音：2 周を 1 つのクリップに重ねました',
          ),
        );
        expect(engine.recordLoops.at(-1)).toEqual({ overdub: true });
        expect(muted()).toEqual([false]);

        // With an audio track the loop is not used.
        arm('ギター');
        await record(engine);
        expect(engine.recordLoops.at(-1)).toBeNull();
      });

      it('records MIDI alone, and says which track heard nothing', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm1', 'aD5');
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const text = editable(MIDI);
        render(arrange(engine, text));
        arm('ドラム', 'ピアノ');
        await record(engine);
        expect(engine.recordChannels).toEqual([[]]);
        engine.nextStop({
          rate: 0,
          in: 0,
          len: 0,
          tick: 0,
          dropped: 0,
          limited: false,
          takes: [],
          midi: {
            len: 1920,
            measured: false,
            tracks: [
              { track: 'm1', error: 'no room' },
              { track: 'm2', empty: true },
            ],
            path: 'C:/takes/midi-1.jsonl',
          },
        });
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        expect(
          await screen.findByText(
            '「ドラム」に弾いたものを同期フォルダに保存できませんでした（no room）。弾いたものは C:/takes/midi-1.jsonl に残っています。 「ピアノ」では何も弾かれなかったので、クリップを作りませんでした。',
          ),
        ).toBeInTheDocument();
        expect(text.get()).toBe(MIDI);
      });

      it('says which instrument is not chosen or not there', async () => {
        const engine = four();
        render(arrange(engine, editable(MIDI)));
        arm('ピアノ');
        fireEvent.click(screen.getByRole('button', { name: '録音' }));
        expect(
          await screen.findByText(/「ピアノ」の入力の機器が選ばれていません/),
        ).toBeInTheDocument();
        expect(engine.records).toEqual([]);
        await engine.setTrackMidi('s1', 'm2', 'D1');
        engine.awayPorts.add('D1');
        fireEvent.click(screen.getByRole('button', { name: '録音' }));
        expect(
          await screen.findByText(
            '「ピアノ」の入力の機器（D1）がつながっていません',
          ),
        ).toBeInTheDocument();
      });

      it('says where it is when the engine died while recording', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm2', 'D1');
        render(arrange(engine, editable(MIDI)));
        arm('ピアノ');
        await record(engine);
        const stop = vi.fn(async () => {
          throw new Error('gone (MIDI: C:/takes/midi-1.jsonl)');
        });
        engine.recordStop = stop;
        act(() => engine.set({ state: 'restarting', meters: null }));
        expect(
          await screen.findByText(
            /録音を止めるときに失敗しました.*midi-1\.jsonl/,
            {},
            { timeout: 2000 },
          ),
        ).toBeInTheDocument();
        expect(stop).toHaveBeenCalledTimes(1);

        // The next recording goes on.
        act(() => engine.set({ state: 'running' }));
        const button = screen.getByRole('button', { name: '録音' });
        await waitFor(() => expect(button).toBeEnabled());
        await record(engine);
        expect(stop).toHaveBeenCalledTimes(1);

        // Also one that dies before the meters showed it.
        fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
        await waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
        act(() => engine.set({ meters: null }));
        await screen.findByRole('button', { name: '録音' });
        const start = engine.recordStart;
        engine.recordStart = async (...takes) => {
          const answer = await start(...takes);
          engine.set({ state: 'restarting', meters: null });
          return answer;
        };
        fireEvent.click(screen.getByRole('button', { name: '録音' }));
        await waitFor(() => expect(stop).toHaveBeenCalledTimes(3));
      });

      it('records MIDI alone at a practice speed', async () => {
        const engine = four();
        await engine.setTrackMidi('s1', 'm2', 'D1');
        const text = editable(MIDI);
        const production = arrange(engine, text);
        const view = render(cloneElement(production, { mode: 'session' }));
        fireEvent.change(screen.getByLabelText('練習の速さ'), {
          target: { value: '90' },
        });
        view.rerender(production);
        const button = () => screen.getByRole('button', { name: '録音' });
        arm('ギター', 'ピアノ');
        expect(button()).toBeDisabled();
        expect(button()).toHaveAttribute(
          'title',
          '練習の速さが 100 % でないときは、MIDI のトラックだけに録れます',
        );
        arm('ギター');
        await waitFor(() => expect(button()).toBeEnabled());
        fireEvent.click(button());
        await screen.findByRole('button', { name: '録音を止める' });
        expect(engine.recordMidi[0]).toHaveLength(1);
      });
    });

    it('does not start when two armed tracks have the same input', async () => {
      const engine = four();
      await engine.setTrackInput('s1', 'g1', 3, true);
      await engine.setTrackInput('s1', 'b1', 4);
      render(arrange(engine, editable(THREE)));
      arm('ギター', 'ベース', '歌');
      fireEvent.click(screen.getByRole('button', { name: '録音' }));
      expect(
        await screen.findByText(/「ギター」と「ベース」の入力が同じです/),
      ).toBeInTheDocument();
      expect(engine.records).toEqual([]);
      expect(screen.getByRole('button', { name: '録音' })).toBeEnabled();
    });

    it('names the tracks whose channels the input lacks', async () => {
      const engine = createFakeAudioEngine();
      await engine.setTrackInput('s1', 'b1', 5, true);
      render(arrange(engine, editable(THREE)));
      arm('ギター', 'ベース');
      fireEvent.click(screen.getByRole('button', { name: '録音' }));
      expect(
        await screen.findByText(
          '「ベース」に選んだチャンネル（5, 6）が、今の入力の機器にありません',
        ),
      ).toBeInTheDocument();
    });

    it('writes the takes that were stored and says where the others are', async () => {
      const engine = four();
      await engine.setTrackInput('s1', 'b1', 2);
      const text = editable(THREE);
      render(arrange(engine, text));
      arm('ギター', 'ベース');
      await record(engine);
      engine.nextStop({
        rate: 48000,
        in: 0,
        len: 48000,
        tick: 0,
        dropped: 0,
        limited: false,
        measured: true,
        takes: [
          { error: 'no room', path: 'C:/takes/take-1.wav', channels: [1] },
          { blob: `${'ab'.repeat(32)}.wav`, channels: [2] },
        ],
      });
      fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
      expect(
        await screen.findByText(
          '「ギター」のテイクを同期フォルダに保存できませんでした（no room）。録った音は C:/takes/take-1.wav に残っています。',
        ),
      ).toBeInTheDocument();
      expect(text.get()).toContain('take-1 | b1 |');
      expect(text.get()).not.toContain('take-2');
    });

    it('writes the takes also when the status cannot be read', async () => {
      const engine = four();
      const text = editable(THREE);
      render(arrange(engine, text));
      arm('ギター');
      await record(engine);
      const stop = engine.recordStop;
      const status = engine.status;
      engine.recordStop = async () => {
        const done = await stop();
        engine.status = async () => {
          engine.status = status;
          throw new Error('busy');
        };
        return done;
      };
      fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
      await waitFor(() => expect(text.get()).toContain('take-1 | g1 |'));
    });

    it('knows the tracks after a stop that failed', async () => {
      const engine = four();
      const text = editable(THREE);
      render(arrange(engine, text));
      arm('ギター');
      await record(engine);
      const stop = engine.recordStop;
      engine.recordStop = async () => {
        engine.recordStop = stop;
        throw new Error('no answer');
      };
      fireEvent.click(screen.getByRole('button', { name: '録音を止める' }));
      await screen.findByText(/止めるときに失敗しました（Error: no answer）/);
      fireEvent.click(
        await screen.findByRole('button', { name: '録音を止める' }),
      );
      await waitFor(() => expect(text.get()).toContain('take-1 | g1 |'));
    });

    it('says the first stored file and how many more when the song was left', async () => {
      const engine = four();
      await engine.setTrackInput('s1', 'b1', 2);
      const text = editable(THREE);
      const { rerender } = render(arrange(engine, text));
      arm('ギター', 'ベース');
      await record(engine);
      text.set(SONG);
      rerender(arrange(engine, text, 's2'));
      const notice = await screen.findByText(
        /曲に書けませんでした（[0-9a-f]{64}\.wav ほか 1 件 は/,
      );
      // Every name is needed to find them.
      expect(notice.title).toMatch(/（[0-9a-f]{64}\.wav, [0-9a-f]{64}\.wav は/);
      expect(text.get()).toBe(SONG);
    });
  });

  it('says why a take could not start', async () => {
    const engine = createFakeAudioEngine();
    engine.recordStart = async () => {
      throw new Error('no sync folder: a take needs one');
    };
    render(frame(engine, editable(SONG)));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    expect(
      await screen.findByText(/録音できませんでした.*no sync folder/),
    ).toBeInTheDocument();
  });

  it('says in words that another app has the input (#257)', async () => {
    const engine = createFakeAudioEngine();
    engine.recordStart = async () => {
      throw 'input inUse: another app is using the input';
    };
    render(frame(engine, editable(SONG)));
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    expect(
      await screen.findByText(
        /録音できませんでした（ほかのアプリが入力の機器を使っています）/,
      ),
    ).toBeInTheDocument();
  });
});

describe('WorkspaceFrame and the open song (#231 D5-2)', () => {
  it('sends the song before the first ▶, and again after a change', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const before = engine.calls.map((c) => c.method);
    expect(before.slice(0, before.indexOf('transport.play'))).toEqual([
      'transport.tempo',
      'project.remove',
      'project.set',
      'transport.tempo',
      'part.set',
      'part.set',
      'part.set',
      'part.mix',
    ]);
    expect(engine.calls[2].params).toEqual({
      id: SONG_PROJECT,
      gain: 1,
      mute: false,
    });
    expect(
      engine.calls
        .filter((c) => c.method === 'part.set')
        .map((c) => (c.params as { id: string }).id),
    ).toEqual(['Lead', 'chart:chords', 'chart:bass']);

    // The Lead part goes; it is removed once the typing pauses.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      engine.calls.length = 0;
      act(() => text.set(SONG.replace(/\{start_of_part[^]*$/, '')));
      await act(async () => {
        vi.advanceTimersByTime(LOAD_AFTER_MS - 100);
      });
      expect(engine.calls.map((c) => c.method)).not.toContain('part.remove');
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      await waitFor(() =>
        expect(engine.calls).toContainEqual({
          method: 'part.remove',
          params: { project: SONG_PROJECT, id: 'Lead' },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays the song just changed, without waiting for the pause', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    const stop = await screen.findByRole('button', { name: '停止' });
    fireEvent.click(stop);
    await screen.findByRole('button', { name: '再生' });
    engine.calls.length = 0;
    act(() => text.set(SONG.replace(/\{start_of_part[^]*$/, '')));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('transport.play'),
    );
    const methods = engine.calls.map((c) => c.method);
    expect(methods.indexOf('part.remove')).toBeGreaterThan(-1);
    expect(methods.indexOf('part.remove')).toBeLessThan(
      methods.indexOf('transport.play'),
    );
  });

  it('takes the song out when the frame goes, and clears it on the next', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    const { unmount } = render(frame(engine, text));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    engine.calls.length = 0;
    unmount();
    // (The tempo the running engine got may land in between.)
    await waitFor(() =>
      expect(
        engine.calls
          .map((c) => c.method)
          .filter((m) => m !== 'transport.tempo'),
      ).toEqual(['transport.stop', 'project.remove']),
    );
    // Another song in a new frame: whatever was left is cleared first.
    engine.calls.length = 0;
    const next = createSongTextStore();
    next.set(SONG.replace('Lead', 'Bass'));
    render(frame(engine, next));
    await waitFor(() =>
      expect(engine.calls.map((c) => c.method)).toContain('part.set'),
    );
    expect(
      engine.calls
        .map((c) => c.method)
        .filter((m) => m !== 'transport.tempo')
        .slice(0, 2),
    ).toEqual(['project.remove', 'project.set']);
  });
});

describe('WorkspaceFrame session mode (#231 D5-3a)', () => {
  const mixes = (engine: { calls: { method: string; params?: unknown }[] }) =>
    engine.calls
      .filter((c) => c.method === 'part.mix')
      .map((c) => (c.params as { parts: unknown }).parts);

  function session(
    engine: EngineCommands,
    text: SongTextSource,
    onMode: (m: WorkspaceMode) => void = () => {},
    storage = createMemoryStorage(),
  ) {
    return (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
        place="同期フォルダに保存"
        view="score"
        onView={() => {}}
        inboxCount={0}
        side={<p>songs</p>}
        engine={engine}
        songText={text}
        songId="s1"
        storage={storage}
        mode="session"
        onMode={onMode}
      >
        <p>view</p>
      </WorkspaceFrame>
    );
  }

  it('switches modes from the band', async () => {
    const onMode = vi.fn();
    const text = createSongTextStore();
    text.set(SONG);
    const { rerender } = render(frame(createFakeAudioEngine(), text));
    expect(screen.queryByRole('region', { name: 'パートとシーン' })).toBeNull();
    rerender(session(createFakeAudioEngine(), text, onMode));
    expect(screen.getByText('songs').closest('aside')).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '制作' }));
    expect(onMode).toHaveBeenCalledWith('production');
  });

  it('sends a mute changed before the page shows the engine running (#318)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(session(engine, text));
    const call = engine.call;
    let pressed = false;
    engine.call = async (method, params) => {
      const answer = await call(method, params);
      // The song's mix has just gone out with the old mutes.
      if (method === 'part.mix' && !pressed) {
        pressed = true;
        document.body.dispatchEvent(
          new KeyboardEvent('keydown', {
            code: 'Digit1',
            key: '1',
            bubbles: true,
          }),
        );
      }
      return answer;
    };
    // Not wrapped in `act`, which would draw the page at once.
    screen.getByRole('button', { name: '再生' }).click();
    await waitFor(() => expect(pressed).toBe(true));
    await waitFor(() =>
      expect(mixes(engine).at(-1)).toMatchObject({ Lead: { mute: true } }),
    );
  });

  it('gives the whole song again when the engine stopped while it loaded', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(session(engine, text));
    const call = engine.call;
    let held = 0;
    let release: (() => void) | undefined;
    engine.call = async (method, params) => {
      const answer = await call(method, params);
      // The last of its three parts: the load itself sees no failure.
      if (method === 'part.set' && ++held === 3)
        await new Promise<void>((done) => (release = done));
      return answer;
    };
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() => expect(release).toBeDefined());
    // The page has seen it run, then stop, before the load goes on.
    await screen.findByText(/動作中/);
    act(() => engine.set({ state: 'restarting' }));
    await screen.findByText(/再起動しています/, {}, { timeout: 3000 });
    await act(async () => release?.());
    const before = mixes(engine).length;
    fireEvent.click(screen.getByTestId('session-part-1'));
    await act(async () => {});
    expect(mixes(engine)).toHaveLength(before);
    const sets = () =>
      engine.calls.filter((c) => c.method === 'part.set').length;
    const given = sets();
    act(() => engine.set({ state: 'running' }));
    await waitFor(
      () => {
        expect(sets()).toBe(given + 3);
        expect(mixes(engine).at(-1)).toMatchObject({ Lead: { mute: true } });
      },
      { timeout: 3000 },
    );
  });

  it('mutes parts by button and number key, and picks scenes', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    render(session(engine, text));
    const panel = screen.getByRole('region', { name: 'パートとシーン' });
    expect(panel).toHaveTextContent('Lead');
    expect(panel).toHaveTextContent('コード（コード譜から）');
    expect(panel).toHaveTextContent('ベース（コードから）');
    // Muted while stopped: sent with the song when the engine runs.
    fireEvent.click(screen.getByTestId('session-part-2'));
    expect(screen.getByTestId('session-part-2')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('session-live')).toHaveTextContent(
      '「コード（コード譜から）」をミュートしました',
    );
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() =>
      expect(mixes(engine).at(-1)).toEqual({
        Lead: { mute: false },
        'chart:chords': { mute: true },
        'chart:bass': { mute: false },
      }),
    );
    // The number keys, while playing.
    fireEvent.keyDown(document.body, { code: 'Digit1', key: '1' });
    await waitFor(() =>
      expect(mixes(engine).at(-1)).toMatchObject({ Lead: { mute: true } }),
    );
    fireEvent.keyDown(document.body, { code: 'Digit4', key: '4' });
    await waitFor(() =>
      expect(engine.calls.at(-1)?.method).not.toBe('part.mix'),
    );
    expect(
      engine.calls.filter((c) => c.method === 'transport.click').at(-1),
    ).toEqual({ method: 'transport.click', params: { on: true } });
    // リズム隊だけ: only the bass from the chords is left.
    fireEvent.click(screen.getByRole('button', { name: 'リズム隊だけ' }));
    await waitFor(() =>
      expect(mixes(engine).at(-1)).toEqual({
        Lead: { mute: true },
        'chart:chords': { mute: true },
        'chart:bass': { mute: false },
      }),
    );
    expect(
      screen.getByRole('button', { name: 'リズム隊だけ' }),
    ).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    await waitFor(() =>
      expect(Object.values(mixes(engine).at(-1) as object)).toEqual([
        { mute: false },
        { mute: false },
        { mute: false },
      ]),
    );
  });

  it('keeps 自分のパート per song and takes it out as a scene', async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const text = createSongTextStore();
    text.set(SONG);
    const { unmount } = render(
      session(createFakeAudioEngine(), text, () => {}, storage),
    );
    const without = screen.getByRole('button', { name: '自分のパートを抜く' });
    expect(without).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('自分のパート'), 'Lead');
    expect(without).toBeEnabled();
    await user.click(without);
    expect(screen.getByTestId('session-part-1')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    unmount();
    render(session(createFakeAudioEngine(), text, () => {}, storage));
    expect(screen.getByLabelText('自分のパート')).toHaveValue('Lead');
  });

  it('moves to a section and plays at the practice speed', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(`{title: 帰り道}
{tempo: 120}
{start_of_verse: A}
[C]--------|[G]--------|
{end_of_verse}
{start_of_chorus: サビ}
[F]--------|
{end_of_chorus}
`);
    render(session(engine, text));
    const chorus = screen.getByRole('button', { name: '「サビ」から' });
    fireEvent.click(chorus);
    // Two bars of 4/4 at 120: 4 s.
    await waitFor(() =>
      expect(
        engine.calls.filter((c) => c.method === 'transport.seek').at(-1),
      ).toEqual({ method: 'transport.seek', params: { seconds: 4 } }),
    );
    await waitFor(() => expect(chorus).toHaveAttribute('aria-current', 'true'));
    fireEvent.change(screen.getByLabelText('練習の速さ'), {
      target: { value: '90' },
    });
    // Audio clips are not stretched: silent at another speed (D6-2).
    act(() =>
      text.set(`${text.get()}{x_track: t1 | 録音 | audio}
{x_clip: c1 | t1 | ${HERE} | bar: 1.1 | in: 0 | len: 10}
`),
    );
    // Played at that speed: the song's load does not put 120 back.
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    await waitFor(() =>
      expect(
        engine.calls.filter((c) => c.method === 'transport.tempo').at(-1),
      ).toEqual({
        method: 'transport.tempo',
        params: { bpm: 108, beatsPerBar: 4 },
      }),
    );
    expect(clipSets(engine).at(-1)).toMatchObject({ id: 'c1', mute: true });
    // No takes at that speed either.
    expect(screen.getByRole('button', { name: '録音' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('練習の速さ'), {
      target: { value: '100' },
    });
    await waitFor(() =>
      expect(clipSets(engine).at(-1)).toMatchObject({ id: 'c1', mute: false }),
    );
  });

  it('runs the session actions of MIDI controls only in the session mode (D5-3b)', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    const lead = { kind: 'cc', number: 48, channel: 1 } as const;
    const next = { kind: 'cc', number: 49, channel: 1 } as const;
    const midi = createFakeMidi({
      mappings: [
        { action: 'session.mute.lead', trigger: lead },
        { action: 'session.nextSection', trigger: next },
      ],
    });
    const production = (
      <WorkspaceFrame
        title="帰り道"
        transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
        place="同期フォルダに保存"
        view="score"
        onView={() => {}}
        inboxCount={0}
        side={null}
        engine={engine}
        songText={text}
        songId="s1"
        mode="production"
      >
        <p>view</p>
      </WorkspaceFrame>
    );
    const { rerender } = render(
      <MidiProvider commands={midi}>{production}</MidiProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() => expect(mixes(engine).length).toBeGreaterThan(0));
    const before = mixes(engine).length;
    // 制作: the press is nobody's.
    midi.press(lead, 'nanoKONTROL2');
    await new Promise((r) => setTimeout(r, 50));
    expect(mixes(engine)).toHaveLength(before);

    rerender(
      <MidiProvider commands={midi}>{session(engine, text)}</MidiProvider>,
    );
    midi.press(lead, 'nanoKONTROL2');
    await waitFor(() =>
      expect(mixes(engine).at(-1)).toMatchObject({ Lead: { mute: true } }),
    );
    expect(screen.getByTestId('session-live')).toHaveTextContent(
      '「メロディ」をミュートしました',
    );
    expect(screen.getByTestId('session-part-1')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    midi.press(next, 'nanoKONTROL2');
    await waitFor(() =>
      expect(screen.getByTestId('session-live')).toHaveTextContent(
        '最後のセクションです',
      ),
    );
  });
});

describe('WorkspaceFrame and a setlist (#240 D8-5)', () => {
  const SONG = `{title: 帰り道}
{key: C}
{start_of_part: Lead}
\\section "A"
:4 C4 D4 E4 F4 |
{end_of_part}
`;
  const NEXT = { kind: 'cc', number: 65, channel: 1 } as const;
  const SET = parseBandset(
    '{title: 冬ライブ}\n{song: s1 | 帰り道 | transpose: 2}\n{song: s2 | 夜明け}\n',
  );
  const CONTEXT = setPlayContext(
    SET,
    [
      { songId: 's1', title: '帰り道', summary: 'C', parts: '' },
      { songId: 's2', title: '夜明け', summary: 'C', parts: '' },
    ],
    1,
  )!;
  function setup(set: SetPlayContext | null, moves = false) {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SONG);
    const midi = createFakeMidi({
      mappings: [{ action: 'session.nextSong', trigger: NEXT }],
    });
    const onGoSong = vi.fn(async () => moves);
    const leave = createRef<() => Promise<boolean>>();
    const popout = createFakePopout();
    const channels = createFakeChannels();
    render(
      <MidiProvider commands={midi}>
        <WorkspaceFrame
          title="帰り道"
          transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
          place=""
          view="score"
          onView={() => {}}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId="s1"
          mode="session"
          set={set}
          onGoSong={onGoSong}
          leaveSongRef={leave}
          popout={popout}
          poppedOut
          onPoppedOut={() => {}}
          popoutChannels={channels}
        >
          <p>view</p>
        </WorkspaceFrame>
      </MidiProvider>,
    );
    return { engine, midi, onGoSong, leave, popout, channels };
  }
  const keysSent = (engine: ReturnType<typeof createFakeAudioEngine>) =>
    engine.calls
      .filter((c) => c.method === 'part.set' && c.params?.id === 'Lead')
      .map((c) => (c.params!.notes as number[][]).map((n) => n[2]));

  it("plays the song in the setlist's key", async () => {
    const { engine } = setup(CONTEXT);
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await waitFor(() => expect(keysSent(engine)).toEqual([[62, 64, 66, 67]]));
    expect(screen.getByRole('button', { name: '録音' })).toBeDisabled();
  });

  it('leaves the song faded out, without a loop, at its start', async () => {
    const { engine, leave } = setup(null);
    // Nothing to stop while the engine does not run.
    await expect(leave.current!()).resolves.toBe(true);
    expect(engine.calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    fireEvent.click(screen.getByRole('button', { name: 'ループ' }));
    await waitFor(() => expect(lastLoop(engine)).toBeDefined());
    await act(async () => {
      await leave.current!();
    });
    expect(
      engine.calls.filter((c) => c.method.startsWith('transport.')).slice(-3),
    ).toEqual([
      { method: 'transport.stop', params: { fadeMs: 300 } },
      { method: 'transport.loop', params: { on: false } },
      { method: 'transport.seek', params: { seconds: 0 } },
    ]);
  });

  it('starts nothing while the song fades out', async () => {
    const { engine, leave } = setup(null);
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    let left: Promise<boolean>;
    act(() => {
      left = leave.current!();
    });
    const play = await screen.findByRole('button', { name: '再生' });
    const plays = () =>
      engine.calls.filter((c) => c.method === 'transport.play').length;
    fireEvent.click(play);
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await expect(leave.current!()).resolves.toBe(false);
    await act(async () => {
      expect(await left).toBe(true);
    });
    expect(plays()).toBe(1);
    expect(engine.records).toEqual([]);
    // Then it plays again.
    fireEvent.click(play);
    await waitFor(() => expect(plays()).toBe(2));
  });

  it('empties the project for a song opened while the last one loads', async () => {
    const engine = createFakeAudioEngine();
    await engine.start();
    let hold: (() => void) | null = null;
    const call = engine.call;
    engine.call = async (method, params) => {
      const answer = await call(method, params);
      if (method === 'part.set' && hold === null)
        await new Promise<void>((r) => (hold = r));
      return answer;
    };
    const text = createSongTextStore();
    text.set(SONG);
    const { rerender } = render(frame(engine, text, 's1'));
    await waitFor(() => expect(hold).not.toBeNull());
    text.set(null);
    rerender(frame(engine, text, 's2'));
    act(() => text.set(SONG.replace('C4 D4', 'G4 A4')));
    await act(async () => hold!());
    const removes = () =>
      engine.calls.filter((c) => c.method === 'project.remove').length;
    await waitFor(() => expect(keysSent(engine)).toHaveLength(2));
    expect(removes()).toBe(2);
    expect(keysSent(engine)[1]).toEqual([67, 69, 64, 65]);
  });

  describe('the chosen scene (#240)', () => {
    const CHORDS = '{title: 夜明け}\n{key: C}\n{sov: A}\n[C]あ\n{eov}\n';
    async function play(set: SetPlayContext | null) {
      const engine = createFakeAudioEngine();
      const text = createSongTextStore();
      const storage = createMemoryStorage();
      const at = (songId: string, now = set) => (
        <WorkspaceFrame
          title=""
          transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
          place=""
          view="score"
          onView={() => {}}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId={songId}
          storage={storage}
          mode="session"
          set={now}
        >
          <p>view</p>
        </WorkspaceFrame>
      );
      text.set(SONG);
      const { rerender } = render(at('s1'));
      fireEvent.click(screen.getByRole('button', { name: '再生' }));
      await screen.findByRole('button', { name: '停止' });
      return {
        storage,
        /** Opens another song; the mix the engine gets with it. */
        async open(songId: string, song: string, now = set, early = false) {
          const before = engine.calls.length;
          text.set(null);
          if (early) text.set(song);
          rerender(at(songId, now));
          act(() => text.set(song));
          const sent = () =>
            engine.calls
              .slice(before)
              .filter((c) => c.method === 'part.mix')
              .map((c) => c.params!.parts as Record<string, { mute: boolean }>);
          await waitFor(() => expect(sent().length).toBeGreaterThan(0));
          return sent();
        },
      };
    }
    const scene = (name: string) =>
      fireEvent.click(screen.getByTestId(`session-scene-${name}`));

    it('goes on to the next songs, through one that cannot have it', async () => {
      const { storage, open } = await play(CONTEXT);
      saveSessionPart(storage, 's3', 'Lead');
      fireEvent.change(screen.getByLabelText('自分のパート'), {
        target: { value: 'Lead' },
      });
      scene('withoutMine');
      // No part of mine in this one: all of it plays.
      expect((await open('s2', SONG))[0]).toEqual({
        Lead: { mute: false },
      });
      // The first mix the engine gets already leaves my part out.
      expect((await open('s3', SONG))[0]).toEqual({
        Lead: { mute: true },
      });
      expect(screen.getByTestId('session-scene-withoutMine')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    it('holds when the text is there as the song changes', async () => {
      const { open } = await play(CONTEXT);
      scene('lead');
      const both = CHORDS + SONG.split('{key: C}\n')[1];
      const [mix] = await open('s2', both, { ...CONTEXT, transpose: -1 }, true);
      expect(mix['chart:chords']).toEqual({ mute: true });
    });

    it('is forgotten once a part is turned on or off by hand', async () => {
      const { open } = await play(CONTEXT);
      scene('lead');
      fireEvent.click(screen.getByTestId('session-part-1'));
      const [mix] = await open('s2', CHORDS + SONG.split('{key: C}\n')[1]);
      expect(Object.values(mix).some((p) => p.mute)).toBe(false);
    });

    it('mutes the parts of the next song, not outside a setlist', async () => {
      const both = CHORDS + SONG.split('{key: C}\n')[1];
      const { open } = await play(CONTEXT);
      scene('lead');
      const [mix] = await open('s2', both);
      expect(mix.Lead).toEqual({ mute: false });
      expect(mix['chart:chords']).toEqual({ mute: true });
      const [other] = await open('s3', both, {
        ...CONTEXT,
        name: '別のライブ',
      });
      expect(Object.values(other).some((p) => p.mute)).toBe(false);
      scene('lead');
      const [alone] = await open('s4', both, null);
      expect(Object.values(alone).some((p) => p.mute)).toBe(false);
    });
  });

  it('does not leave a song that is being recorded', async () => {
    const { leave, midi, onGoSong } = setup({
      ...CONTEXT,
      transpose: undefined,
    });
    fireEvent.click(screen.getByRole('button', { name: '録音' }));
    await screen.findByText('録音：カウントイン');
    expect(screen.getByRole('button', { name: '次の曲' })).toBeDisabled();
    expect(screen.getByTestId('set-song-2')).toBeDisabled();
    midi.press(NEXT, 'FS-6');
    await waitFor(() =>
      expect(screen.getByTestId('session-live')).toHaveTextContent(
        '録音中は曲を移れません',
      ),
    );
    expect(onGoSong).not.toHaveBeenCalled();
    await expect(leave.current!()).resolves.toBe(false);
  });

  it("tells when the next song starts at the song's end, and stops it", async () => {
    const { engine, onGoSong, channels } = setup(
      { ...CONTEXT, after: { kind: 'card', seconds: 8 } },
      true,
    );
    const panel = panelChannel(channels);
    const got: HostMessage[] = [];
    panel.listen((m) => got.push(m));
    fireEvent.click(screen.getByRole('button', { name: '再生' }));
    await screen.findByRole('button', { name: '停止' });
    // One bar of 4/4 at 120: it ends at 2 s.
    await engine.call('transport.seek', { seconds: 1 });
    await screen.findByText('001.3.000');
    await engine.call('transport.seek', { seconds: 2.02 });
    const line = await screen.findByTestId('next-song-waiting');
    expect(line).toHaveTextContent('「夜明け」が 8 秒後に始まります');
    expect(onGoSong).toHaveBeenCalledWith(2, 1000);
    const waiting = () =>
      got.findLast((m) => m.type === 'transport')?.transport.waiting;
    await waitFor(() => expect(waiting()).toContain('「夜明け」'));
    expect(
      screen.getByRole('button', { name: '今すぐ始める' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'ここで止める' }));
    expect(screen.queryByTestId('next-song-waiting')).toBeNull();
    expect(screen.getByTestId('session-live')).toHaveTextContent(
      'ここで止めました',
    );
    panel.close();
  });

  it('says that 次の曲 needs a setlist', async () => {
    const { midi, onGoSong } = setup(null);
    midi.press(NEXT, 'FS-6');
    await waitFor(() =>
      expect(screen.getByTestId('session-live')).toHaveTextContent(
        'セットリストを演奏しているときに使えます',
      ),
    );
    expect(onGoSong).not.toHaveBeenCalled();
  });

  it('gives the pop-out the setlist and takes its move', async () => {
    const { onGoSong, channels } = setup(CONTEXT);
    const panel = panelChannel(channels);
    const got: HostMessage[] = [];
    panel.listen((m) => got.push(m));
    panel.post({ type: 'hello' });
    await waitFor(() =>
      expect(got.findLast((m) => m.type === 'song')).toMatchObject({
        songId: 's1',
        set: {
          context: { at: 1, transpose: 2 },
          next: '次：夜明け（キー C）',
          pedal: 'ペダル・MIDI：CC 65 · ch1＝次の曲',
        },
      }),
    );
    panel.post({ type: 'go', at: 2 });
    await waitFor(() => expect(onGoSong).toHaveBeenCalledWith(2));
    panel.close();
  });
});

describe('WorkspaceFrame pop-out (#231 D5-3c)', () => {
  const SECTIONED = `{title: 帰り道}
{tempo: 120}
{start_of_verse: A}
[C]--------|[G]--------|
{end_of_verse}
{start_of_chorus: サビ}
[F]--------|
{end_of_chorus}
`;

  function Host({
    engine,
    text,
    popout,
    channels,
    midi = null,
    initialMode = 'session',
  }: {
    engine: EngineCommands;
    text: SongTextSource;
    popout: FakePopout;
    channels: ChannelFactory;
    midi?: MidiCommands | null;
    initialMode?: WorkspaceMode;
  }) {
    const [popped, setPopped] = useState(false);
    const [mode, setMode] = useState<WorkspaceMode>(initialMode);
    return (
      <MidiProvider commands={midi}>
        <WorkspaceFrame
          title="帰り道"
          transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
          place="同期フォルダに保存"
          view="score"
          onView={() => {}}
          inboxCount={0}
          side={null}
          engine={engine}
          songText={text}
          songId="s1"
          mode={mode}
          onMode={(m) => {
            if (m !== 'session') setPopped(false);
            setMode(m);
          }}
          popout={popout}
          poppedOut={popped}
          onPoppedOut={setPopped}
          popoutChannels={channels}
        >
          <p>view</p>
        </WorkspaceFrame>
      </MidiProvider>
    );
  }

  it('opens the panel, sends it the song and the transport, and seeks for it', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SECTIONED);
    const popout = createFakePopout();
    const channels = createFakeChannels();
    render(
      <Host engine={engine} text={text} popout={popout} channels={channels} />,
    );
    await user().click(
      screen.getByRole('button', { name: '演奏パネルを別の窓に出す' }),
    );
    expect(popout.opened).toBe(true);
    expect(
      await screen.findByRole('heading', {
        name: '演奏パネルは別の窓に出ています',
      }),
    ).toBeInTheDocument();

    const panel = panelChannel(channels);
    const got: HostMessage[] = [];
    panel.listen((m) => got.push(m));
    panel.post({ type: 'hello' });
    await waitFor(() =>
      expect(got.find((m) => m.type === 'song')).toMatchObject({
        songId: 's1',
        title: '帰り道',
        text: SECTIONED,
      }),
    );
    await waitFor(() =>
      expect(
        got.findLast(
          (m) => m.type === 'transport' && m.transport.sections.length === 2,
        ),
      ).toBeTruthy(),
    );
    // A change of the song reaches the panel.
    act(() => text.set(`${SECTIONED}# memo\n`));
    await waitFor(() =>
      expect(got.findLast((m) => m.type === 'song')).toMatchObject({
        text: `${SECTIONED}# memo\n`,
      }),
    );
    // Its chip: two bars of 4/4 at 120 = 4 s.
    panel.post({ type: 'seek', tick: 2 * 4 * 960 });
    await waitFor(() =>
      expect(
        engine.calls.filter((c) => c.method === 'transport.seek').at(-1),
      ).toEqual({ method: 'transport.seek', params: { seconds: 4 } }),
    );
    panel.close();
  });

  it('shows the viewer again when the window closes, and closes it on leaving the session', async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SECTIONED);
    const popout = createFakePopout();
    const channels = createFakeChannels();
    render(
      <Host engine={engine} text={text} popout={popout} channels={channels} />,
    );
    await user().click(screen.getByTestId('popout-open'));
    await screen.findByTestId('popped-out');
    // Its ×: noticed by the next check.
    popout.closeFromOutside();
    await waitFor(() => expect(screen.queryByTestId('popped-out')).toBeNull(), {
      timeout: POPOUT_CHECK_MS * 3,
    });

    await user().click(screen.getByTestId('popout-open'));
    await screen.findByTestId('popped-out');
    // 「この窓に戻す」 closes the window.
    await user().click(screen.getByRole('button', { name: 'この窓に戻す' }));
    await waitFor(() => expect(popout.opened).toBe(false));

    await user().click(screen.getByTestId('popout-open'));
    await screen.findByTestId('popped-out');
    await user().click(screen.getByTestId('mode-production'));
    await waitFor(() => expect(popout.opened).toBe(false));
    expect(screen.queryByTestId('popped-out')).toBeNull();
    expect(screen.queryByTestId('popout-open')).toBeNull();
  });

  it("forwards the viewer's MIDI actions to the panel", async () => {
    const engine = createFakeAudioEngine();
    const text = createSongTextStore();
    text.set(SECTIONED);
    const popout = createFakePopout();
    const channels = createFakeChannels();
    const pedal = { kind: 'cc', number: 64, channel: 1 } as const;
    const midi = createFakeMidi({
      mappings: [{ action: 'viewer.next', trigger: pedal }],
    });
    render(
      <Host
        engine={engine}
        text={text}
        popout={popout}
        channels={channels}
        midi={midi}
      />,
    );
    const panel = panelChannel(channels);
    const got: HostMessage[] = [];
    panel.listen((m) => got.push(m));
    await user().click(screen.getByTestId('popout-open'));
    await screen.findByTestId('popped-out');
    midi.press(pedal, 'FS-6');
    await waitFor(() =>
      expect(got).toContainEqual({ type: 'viewer', action: 'viewer.next' }),
    );
    panel.close();
  });
});
