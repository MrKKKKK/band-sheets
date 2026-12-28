import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { MidiProvider } from '../MidiProvider/MidiProvider';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useMemo, useState } from 'react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import type { EngineCommands } from '../../lib/engine/engine';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import {
  DEFAULT_AUDIO_SETTINGS,
  type SendMeters,
} from '../../lib/engine/engine';
import { parseBandset } from '../../lib/bandset';
import { setPlayContext } from '../../lib/setPlay';
import type { SongEntry } from '../../lib/syncTypes';
import type { WorkspaceView } from '../../lib/workspace';
import { ProjectSideView } from './ProjectSideView';
import { WorkspaceFrame, type WorkspaceMode } from './WorkspaceFrame';
import { createSongTextStore } from '../../lib/engine/songText';
import { createMemoryStorage } from '../../lib/storage';
import {
  createFakeChannels,
  createFakePopout,
} from '../../lib/popout/fakePopout';

const at = '2026-12-13T09:00:00.000Z';
const entry = (
  songId: string,
  title: string,
  extra: Partial<SongEntry> = {},
): SongEntry => ({
  songId,
  title,
  summary: '',
  parts: '',
  modifiedTime: at,
  ...extra,
});

const songs: SongEntry[] = [
  entry('set-1', '2026冬ライブ'),
  entry('s1', 'スラーの確認'),
  entry('s2', '帰り道'),
  entry('s3', '週末ブルース', { summary: 'Bb ・ ♩=96' }),
  entry('k1', '無題のスケッチ', { sketch: true }),
];

/** A song with a melody, drums and a chord chart (session mode). */
const SESSION_SONG = `{title: スラーの確認}
{tempo: 120}
{start_of_verse: Intro}
[C]--------|[G]--------|
{end_of_verse}
{start_of_verse: A}
[F]--------|[G]--------|[Em]--------|[Am]--------|
{end_of_verse}
{start_of_chorus: サビ}
[Dm]--------|[G]--------|[C]--------|[C]--------|
{end_of_chorus}
{start_of_part: ドラム}
\\instrument percussion
{end_of_part}
{start_of_part: 歌}
\\section "A"
:2 E4 F4 | G4 A4 | G4 E4 | C4 r |
{end_of_part}
`;

const LIVE_SET = parseBandset(`{title: 2026冬ライブ}
{kind: setlist}
{song: s2 | 帰り道}
{song: s1 | スラーの確認 | transpose: -2 | tempo: 112}
{song: gone | 古い夜明け}
{song: s3 | 週末ブルース | transpose: -2}
`);

function Frame({
  onOpen,
  onOpenSettings,
  onOpenVisualizer,
  engine = null,
  initialMode = 'production',
  withPopout = false,
  setlist = false,
}: {
  onOpen: (id: string) => void;
  onOpenSettings: () => void;
  onOpenVisualizer?: () => void;
  engine?: EngineCommands | null;
  initialMode?: WorkspaceMode;
  /** 「⧉ ポップアウト」 on a window in memory (D5-3c). */
  withPopout?: boolean;
  /** The song plays as the second of a setlist (D8-5). */
  setlist?: boolean;
}) {
  const [songAt, setSongAt] = useState(2);
  const set = useMemo(
    () => (setlist ? setPlayContext(LIVE_SET, songs, songAt) : null),
    [setlist, songAt],
  );
  const [popout] = useState(() => (withPopout ? createFakePopout() : null));
  const [channels] = useState(createFakeChannels);
  const [poppedOut, setPoppedOut] = useState(false);
  const [view, setView] = useState<WorkspaceView>('score');
  const [mode, setMode] = useState<WorkspaceMode>(initialMode);
  const [songText] = useState(() => {
    const store = createSongTextStore();
    store.set(SESSION_SONG);
    return store;
  });
  const [storage] = useState(() => createMemoryStorage());
  return (
    <WorkspaceFrame
      title="スラーの確認"
      transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
      place="同期フォルダに保存"
      view={view}
      onView={setView}
      inboxCount={2}
      onOpenSettings={onOpenSettings}
      onOpenVisualizer={onOpenVisualizer}
      engine={engine}
      songText={songText}
      songId="s1"
      storage={storage}
      mode={mode}
      set={set}
      onGoSong={setSongAt}
      onMode={(m) => {
        if (m !== 'session') setPoppedOut(false);
        setMode(m);
      }}
      popout={popout}
      poppedOut={poppedOut}
      onPoppedOut={setPoppedOut}
      popoutChannels={channels}
      side={
        <ProjectSideView
          songs={songs}
          currentId="s1"
          order="title"
          onOpen={onOpen}
          onExpand={() => undefined}
        />
      }
    >
      <main style={{ padding: 24 }}>
        <h1 style={{ marginTop: 0 }}>
          {view === 'score' ? '譜面のビュー' : '受信箱のビュー'}
        </h1>
        <p>ここに Web 版の部品（ビューアー・エディタ・受信箱）が入ります。</p>
      </main>
    </WorkspaceFrame>
  );
}

const meta = {
  title: 'Desktop/WorkspaceFrame',
  component: Frame,
  parameters: { layout: 'fullscreen' },
  args: { onOpen: fn(), onOpenSettings: fn(), onOpenVisualizer: fn() },
} satisfies Meta<typeof Frame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('activity-score')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(c.getByTestId('activity-browser')).toBeDisabled();
    await expect(c.getByTestId('activity-inbox')).toHaveTextContent('2');
    await userEvent.click(c.getByTestId('activity-inbox'));
    await expect(
      c.getByRole('heading', { name: '受信箱のビュー' }),
    ).toBeVisible();
    const side = c.getByRole('complementary', { name: '曲一覧' });
    await userEvent.click(within(side).getByRole('button', { name: '帰り道' }));
    await expect(args.onOpen).toHaveBeenCalledWith('s2');
    await userEvent.type(within(side).getByRole('searchbox'), 'ブルース');
    await expect(
      within(side).queryByRole('button', { name: '帰り道' }),
    ).toBeNull();
    // アプリの設定 sits apart from the views.
    const views = c.getByRole('navigation', { name: 'ビュー' });
    await expect(
      within(views).queryByRole('button', { name: 'アプリの設定' }),
    ).toBeNull();
    await userEvent.click(c.getByRole('button', { name: 'アプリの設定' }));
    await expect(args.onOpenSettings).toHaveBeenCalled();
    await userEvent.click(c.getByRole('button', { name: 'ビジュアライザー' }));
    await expect(args.onOpenVisualizer).toHaveBeenCalledOnce();
  },
};

export const NothingSet: Story = {
  render: (args) => (
    <WorkspaceFrame
      title="無題の曲"
      transport={{}}
      place="このパソコンだけに保存"
      view="score"
      onView={() => undefined}
      inboxCount={0}
      side={
        <ProjectSideView
          songs={[entry('s1', '無題の曲')]}
          currentId="s1"
          order="modified"
          onOpen={args.onOpen}
          onExpand={() => undefined}
        />
      }
    >
      <main style={{ padding: 24 }}>
        <h1 style={{ marginTop: 0 }}>譜面のビュー</h1>
      </main>
    </WorkspaceFrame>
  ),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('transport-tempo')).toHaveTextContent('♩—');
    await expect(c.getByTestId('transport-key')).toHaveTextContent('Key —');
  },
};

/** The transport on the engine (D5-1b): play, a loop of bars, the click. */
export const Transport: Story = {
  args: { engine: createFakeAudioEngine() },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：停止中（譜面のみ）',
    );
    await userEvent.click(c.getByRole('button', { name: '再生' }));
    await expect(await c.findByRole('button', { name: '停止' })).toBeVisible();
    await userEvent.click(c.getByRole('button', { name: 'ループ' }));
    await expect(await c.findByLabelText('ループの最後の小節')).toHaveValue(4);
    await userEvent.click(c.getByRole('button', { name: 'クリック' }));
    await expect(
      await c.findByRole('button', { name: 'クリック', pressed: true }),
    ).toBeVisible();
    await expect(c.getByTestId('workspace-status')).toHaveTextContent(
      'エンジン：動作中（別プロセス） · 48 kHz · WASAPI 共有',
    );
  },
};

const fullDisk = createFakeAudioEngine();

/** A long message (takes that could not be stored) stays on its one line. */
export const LongMessage: Story = {
  args: { engine: fullDisk },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: '録音' }));
    const stop = await c.findByRole('button', { name: '録音を止める' });
    fullDisk.countInDone();
    fullDisk.nextStop({
      rate: 48000,
      in: 0,
      len: 48000,
      tick: 0,
      dropped: 0,
      limited: false,
      measured: true,
      takes: Array.from({ length: 14 }, (_, i) => ({
        error: 'no room on the disk',
        path: `C:/Users/someone/AppData/Local/io.github.mrkkkkk.band-sheets/takes/take-1798466894123456789-13812-${i}.wav`,
        channels: [i + 1],
      })),
    });
    await userEvent.click(stop);
    const status = c.getByTestId('workspace-status');
    await waitFor(() => expect(status).toHaveTextContent('ほか 13 件'));
    const text = status.firstElementChild as HTMLElement;
    await expect(text.title.match(/\.wav/g)).toHaveLength(14);
    const [band, line] = [status, text].map((e) => e.getBoundingClientRect());
    await expect(line!.top).toBeGreaterThanOrEqual(band!.top);
    await expect(line!.bottom).toBeLessThanOrEqual(band!.bottom);
    await expect(line!.right).toBeLessThanOrEqual(band!.right);
  },
};

const setMidi = createFakeMidi({
  mappings: [
    {
      action: 'session.nextSection',
      trigger: { kind: 'cc', number: 64, channel: 1 },
      device: 'FS-6',
    },
    {
      action: 'session.nextSong',
      trigger: { kind: 'cc', number: 65, channel: 1 },
      device: 'FS-6',
    },
  ],
});

/**
 * Session mode (D5-3a; canvas SessionStudio): the section strip, the parts
 * and scenes on the right, the number keys.
 */
export const Session: Story = {
  args: { engine: createFakeAudioEngine(), initialMode: 'session' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const panel = c.getByRole('region', { name: 'パートとシーン' });
    await expect(panel).toHaveTextContent('歌');
    await expect(panel).toHaveTextContent('コード（コード譜から）');
    await expect(c.getByRole('button', { name: '「サビ」から' })).toBeVisible();
    await userEvent.click(c.getByTestId('session-part-1'));
    await expect(c.getByTestId('session-part-1')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(c.getByRole('button', { name: '全部' }));
    await expect(c.getByTestId('session-part-1')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await userEvent.click(c.getByRole('button', { name: '制作' }));
    await expect(
      c.queryByRole('region', { name: 'パートとシーン' }),
    ).toBeNull();
  },
};

/**
 * A setlist plays (D8-5; canvas SessionMode): its songs on the left, ⏮ / ⏭
 * go from song to song, the next one and the pedal under the chart.
 */
export const Setlist: Story = {
  args: {
    engine: createFakeAudioEngine(),
    initialMode: 'session',
    setlist: true,
  },
  decorators: [
    (Story) => (
      <MidiProvider commands={setMidi}>
        <Story />
      </MidiProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const line = c.getByTestId('next-song-line');
    await expect(line).toHaveTextContent('次：週末ブルース（キー B♭ → A♭）');
    await waitFor(() =>
      expect(line).toHaveTextContent('CC 64 · ch1＝次のセクション'),
    );
    await expect(c.getByTestId('transport-key')).toHaveTextContent('Key B♭');
    await expect(c.getByTestId('set-song-3')).toBeDisabled();
    await userEvent.click(c.getByRole('button', { name: '次の曲' }));
    await expect(c.getByTestId('set-song-4')).toHaveAttribute(
      'aria-current',
      'true',
    );
    await expect(line).toHaveTextContent('最後の曲です');
    await expect(c.getByRole('button', { name: '次の曲' })).toBeDisabled();
    await userEvent.click(c.getByTestId('set-song-2'));
    await expect(c.getByTestId('set-song-4')).toHaveTextContent('次');
  },
};

/**
 * The pop-out (D5-3c; canvas Popout): 「⧉ ポップアウト」 puts the performance
 * panel in its own window; this window says so where the viewer was.
 */
export const PoppedOut: Story = {
  args: {
    engine: createFakeAudioEngine(),
    initialMode: 'session',
    withPopout: true,
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: '演奏パネルを別の窓に出す' }),
    );
    await expect(
      await c.findByRole('heading', { name: '演奏パネルは別の窓に出ています' }),
    ).toBeVisible();
    await userEvent.click(c.getByRole('button', { name: 'この窓に戻す' }));
    await expect(c.queryByTestId('popped-out')).toBeNull();
  },
};

/** An engine that sends to SYNCROOM (D8-4), its bridge as given. */
const sendingEngine = (
  bridge: SendMeters['bridge'],
  send: 'off' | 'on' | 'missing' | 'crashed' = 'on',
) => {
  const engine = createFakeAudioEngine({
    status: { state: 'running', send },
    bridge: send === 'missing' ? null : 'C:\\VST3\\syncroom_vst_bridge2.vst3',
    settings: {
      ...DEFAULT_AUDIO_SETTINGS,
      send: {
        gain: 0,
        backing: false,
        inputs: [
          { channel: 1, gain: 0, pan: 0, mute: false },
          { channel: 2, gain: 0, pan: 0, mute: false },
        ],
        talk: { channel: 2, gain: 0 },
      },
    },
  });
  engine.setSending({ bridge, peak: 0.24, reduction: 2.1 });
  void engine.start();
  return engine;
};

const PEDAL = { kind: 'cc', number: 64, channel: 1 } as const;
const pedalMidi = createFakeMidi({
  inputs: ['FS-6'],
  mappings: [{ action: 'session.talk', trigger: PEDAL, device: 'FS-6' }],
});

/** Before it starts (canvas SyncroomStart). */
export const SyncroomStart: Story = {
  args: { engine: sendingEngine('running', 'off'), initialMode: 'session' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('switch', { name: 'SYNCROOM と併用する' }),
    );
    const dialog = within(document.body).getByRole('dialog');
    await expect(
      await within(dialog).findByText(/見つかりました/),
    ).toBeVisible();
    await expect(
      within(dialog).getByRole('button', { name: '併用を始める' }),
    ).toBeEnabled();
  },
};

/** 「自分の送出」 (canvas SessionMode). */
export const Syncroom: Story = {
  args: { engine: sendingEngine('running'), initialMode: 'session' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const panel = await c.findByRole('region', { name: '自分の送出' });
    await expect(panel).toHaveTextContent('つながっています');
    await expect(await c.findByTestId('talk')).toBeEnabled();
  },
};

/** … with a pedal mapped to push to talk. */
export const SyncroomPedal: Story = {
  args: { engine: sendingEngine('running'), initialMode: 'session' },
  decorators: [
    (Story) => (
      <MidiProvider commands={pedalMidi}>
        <Story />
      </MidiProvider>
    ),
  ],
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const talk = await c.findByTestId('talk');
    await waitFor(() => expect(talk).toHaveTextContent('CC 64 · ch1'));
    await waitFor(() => expect(talk).toBeEnabled());
    pedalMidi.press(PEDAL, 'FS-6');
    await waitFor(() => expect(talk).toHaveTextContent('話しています'));
    pedalMidi.release(PEDAL, 'FS-6');
    await waitFor(() => expect(talk).toHaveTextContent('押して話す'));
  },
};

/** The bridge's troubles (canvas SyncroomBridge). */
export const SyncroomThrough: Story = {
  args: { engine: sendingEngine('through'), initialMode: 'session' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(
      await c.findByRole('button', { name: 'もう一度つなぐ' }),
    ).toBeVisible();
  },
};

export const SyncroomMissing: Story = {
  args: {
    engine: sendingEngine('running', 'missing'),
    initialMode: 'session',
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(await c.findByRole('button', { name: '詳しく' }));
    await expect(c.getByTestId('talk')).toBeDisabled();
  },
};
