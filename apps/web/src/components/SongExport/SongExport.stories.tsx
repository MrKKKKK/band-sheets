import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, screen, userEvent, waitFor, within } from 'storybook/test';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import { createSongTextStore } from '../../lib/engine/songText';
import {
  BLOB,
  EXPORT_SET,
  EXPORT_SONG,
  MIDI_SONG,
  exportSetSongOf,
} from '../../lib/songExport/exportFixture';
import {
  createFakeExports,
  type FakeExports,
} from '../../lib/songExport/fakeExports';
import type { WorkspaceView } from '../../lib/workspace';
import { WorkspaceFrame } from '../Workspace/WorkspaceFrame';

let exports: FakeExports;

function Frame({
  set = false,
  song = EXPORT_SONG,
}: {
  set?: boolean;
  song?: string;
}) {
  const [commands] = useState(() => (exports = createFakeExports()));
  const [engine] = useState(createFakeAudioEngine);
  const [view, setView] = useState<WorkspaceView>('mix');
  const [text] = useState(() => {
    const store = createSongTextStore();
    store.set(set ? EXPORT_SET : song);
    return store;
  });
  return (
    <WorkspaceFrame
      title={set ? '2026冬ライブ' : '夜の坂道'}
      transport={{ tempo: 120, timeSig: '4/4', key: 'C' }}
      place="同期フォルダに保存"
      view={set ? 'score' : view}
      onView={setView}
      inboxCount={0}
      side={null}
      engine={engine}
      songText={text}
      songId={set ? 'set-1' : 's1'}
      songOf={exportSetSongOf}
      exports={commands}
      mineCount={3}
    >
      <p>view</p>
    </WorkspaceFrame>
  );
}

const meta = {
  title: 'Desktop/SongExport',
  component: Frame,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Frame>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = async (canvasElement: HTMLElement) => {
  const c = within(canvasElement);
  await userEvent.click(await c.findByTestId('mix-export'));
  return within(await screen.findByRole('dialog'));
};
const begin = async (canvasElement: HTMLElement) => {
  const d = await open(canvasElement);
  await userEvent.click(await d.findByRole('button', { name: '書き出す…' }));
  await d.findByText('準備しています…', { selector: 'strong' });
  return d;
};

export const Choices: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      await c.findByRole('button', { name: /ギター.*ミュート/ }),
    );
    const d = await open(canvasElement);
    await expect(await d.findByTestId('export-notices')).toHaveTextContent(
      'ギター（ミュート）',
    );
    await expect(await d.findByTestId('export-path')).toBeVisible();
  },
};

export const Mp3Choices: Story = {
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    await userEvent.click(await d.findByRole('radio', { name: 'MP3' }));
    await expect(await d.findByTestId('export-path')).toHaveTextContent('.mp3');
    await expect(d.getByRole('radio', { name: '320 kbps' })).toBeVisible();
    await userEvent.click(
      d.getByRole('radio', { name: '目標のラウドネスにそろえる' }),
    );
    await userEvent.selectOptions(d.getByLabelText('目標'), '数値を入れる');
    await userEvent.clear(d.getByLabelText('目標のラウドネス（LUFS）'));
  },
};

/** The save dialog takes a while: its button has the focus again after it. */
export const FocusStaysAfterPicking: Story = {
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    const pick = exports.pick;
    exports.pick = async (...of) => {
      await new Promise((r) => setTimeout(r, 200));
      return pick(...of);
    };
    const place = await d.findByRole('button', { name: '場所を選ぶ…' });
    await userEvent.click(place);
    await waitFor(() => expect(place).toBeDisabled());
    await d.findByText('この場所に書き出します。');
    await waitFor(() => expect(place).toHaveFocus());
  },
};

export const Preparing: Story = {
  play: async ({ canvasElement }) => {
    await begin(canvasElement);
  },
};

export const Writing: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.set({ phase: 'writing', progress: 0.1, elapsedMs: 1000 });
    await d.findByText('書き出しています', { selector: 'strong' });
    exports.set({ progress: 0.46, elapsedMs: 6000 });
    await d.findByText(/残り/);
  },
};

export const Closed: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.set({ phase: 'writing', progress: 0.8 });
    await userEvent.click(d.getByRole('button', { name: '閉じる' }));
    await waitFor(() =>
      expect(screen.getByTestId('export-chip')).toHaveTextContent('72%'),
    );
  },
};

/** Opened from the top band and closed again: the focus is back there. */
export const FocusComesBack: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    await userEvent.click(d.getByRole('button', { name: '閉じる' }));
    const chip = () =>
      within(canvasElement).getByRole('button', { name: '書き出しの準備中' });
    await userEvent.click(chip());
    const again = within(await screen.findByRole('dialog'));
    // Let the browser draw: what is not drawn loses the focus then.
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50)));
    await userEvent.click(again.getByRole('button', { name: '閉じる' }));
    await waitFor(() => expect(chip()).toHaveFocus());
  },
};

export const ClosedAndDone: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    await userEvent.click(d.getByRole('button', { name: '閉じる' }));
    exports.finish();
    await waitFor(() =>
      expect(screen.getByTestId('export-chip')).toHaveTextContent(
        '夜の坂道.wav を書き出しました',
      ),
    );
  },
};

export const Done: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.finish();
    await expect(await d.findByTestId('export-levels')).toHaveTextContent(
      '−13.8',
    );
  },
};

export const Short: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.finish({ lufs: -14, gain: 1.2, loudness: -16.3, capped: true });
    await d.findByText(/2.3 LU/);
  },
};

export const Clipped: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.set({
      notes: { inserts: [], clips: [{ id: 'take-3', state: 'waiting' }] },
    });
    exports.finish({
      loudness: -9.4,
      samplePeak: 2.4,
      truePeak: 2.6,
      overs: 14,
      firstOver: 48000 * 74,
    });
    await expect(await d.findByRole('alert')).toHaveTextContent('1:14');
  },
};

export const Risky: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.finish({ samplePeak: -0.2, truePeak: 0.4 });
    await expect(await d.findByText(/−1 dBTP/)).toBeVisible();
  },
};

export const PluginStopped: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.fail({
      reason: 'plugin',
      insert: {
        project: 'song',
        kind: 'track',
        id: 'vo',
        insert: 'fx1',
      },
    });
    await expect(await d.findByRole('alert')).toHaveTextContent('OldComp');
  },
};

export const DiskFull: Story = {
  play: async ({ canvasElement }) => {
    const d = await begin(canvasElement);
    exports.fail({ reason: 'full', short: 42_000_000 });
    await expect(await d.findByRole('alert')).toHaveTextContent('42 MB');
  },
};

const openStems = async (canvasElement: HTMLElement) => {
  const d = await open(canvasElement);
  await userEvent.click(await d.findByRole('button', { name: 'ステム' }));
  await d.findByTestId('export-stems');
  return d;
};
const beginStems = async (canvasElement: HTMLElement) => {
  const d = await openStems(canvasElement);
  await userEvent.click(
    await d.findByRole('button', { name: /本を書き出す…$/ }),
  );
  await d.findByText('準備しています…', { selector: 'strong' });
  return d;
};

export const Stems: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      await c.findByRole('button', { name: /ギター.*ミュート/ }),
    );
    const { path } = exports.keptStems;
    exports.keptStems = {
      ...exports.keptStems,
      path: `${path} (2)`,
      last: path,
    };
    const d = await openStems(canvasElement);
    await expect(d.getByRole('checkbox', { name: 'ギター' })).toBeDisabled();
    await expect(await d.findByText(/もうあるので/)).toBeInTheDocument();
  },
};

export const StemsWriting: Story = {
  play: async ({ canvasElement }) => {
    const d = await beginStems(canvasElement);
    exports.set({ phase: 'writing', progress: 0.58, elapsedMs: 9000 });
    await d.findByText('書き出しています', { selector: 'strong' });
    await expect(d.getByText(/いっしょに書いています/)).toBeVisible();
  },
};

export const StemsDone: Story = {
  play: async ({ canvasElement }) => {
    const d = await beginStems(canvasElement);
    exports.finishStems();
    await d.findByText(/^✓/);
  },
};

export const StemsClipped: Story = {
  play: async ({ canvasElement }) => {
    const d = await beginStems(canvasElement);
    exports.finishStems({ vo: 1.58, gt: 0.8 });
    await expect(await d.findByRole('alert')).toHaveTextContent('2 本');
  },
};

const openMidi = async (canvasElement: HTMLElement) => {
  const c = within(canvasElement);
  await userEvent.click(await c.findByRole('button', { name: 'aD5' }));
  const d = await open(canvasElement);
  await userEvent.click(await d.findByRole('button', { name: 'MIDI' }));
  return d;
};

export const Midi: Story = {
  args: { song: MIDI_SONG },
  play: async ({ canvasElement }) => {
    const d = await openMidi(canvasElement);
    await expect(
      await d.findByRole('radio', { name: '選んだトラック（aD5）' }),
    ).toBeVisible();
  },
};

export const MidiDone: Story = {
  args: { song: MIDI_SONG },
  play: async ({ canvasElement }) => {
    const d = await openMidi(canvasElement);
    exports.midiAnswers = [
      {
        path: 'C:\\Users\\me\\Music\\夜の坂道.mid',
        tracks: 2,
        notes: 1204,
        waiting: ['midi-3'],
        failed: [],
      },
    ];
    await userEvent.click(await d.findByRole('button', { name: '書き出す…' }));
    await expect(await d.findByTestId('export-left')).toHaveTextContent('aD5');
  },
};

const openSet = async () => {
  await screen.findByTestId('workspace-status').catch(() => null);
  await userEvent.keyboard('{Control>}[KeyE]{/Control}');
  return within(await screen.findByRole('dialog'));
};
const beginSet = async () => {
  const d = await openSet();
  await userEvent.click(
    await d.findByRole('button', { name: '3 曲を書き出す…' }),
  );
  await d.findByTestId('export-progress');
  return d;
};

export const SetChoices: Story = {
  args: { set: true },
  play: async () => {
    exports.lacking = {
      plugins: ['vst3:0123456789ABCDEF0123456789ABCDEF'],
      blobs: [BLOB],
    };
    const d = await openSet();
    await d.findByText('01 夜の坂道：録音が届いていません');
    await expect(
      await d.findByRole('button', { name: '3 曲を書き出す…' }),
    ).toBeEnabled();
  },
};

export const SetWriting: Story = {
  args: { set: true },
  play: async () => {
    const d = await beginSet();
    exports.endSong();
    exports.set({ phase: 'writing', progress: 0.5 });
    await d.findByText(/書き出し中 \d+%/);
  },
};

export const SetGivingUp: Story = {
  args: { set: true },
  play: async () => {
    const d = await beginSet();
    exports.endSong();
    await d.findByText(/2 曲目/);
    await userEvent.click(d.getByRole('button', { name: 'やめる' }));
    await expect(await d.findByRole('alertdialog')).toBeVisible();
    await expect(d.getByRole('button', { name: '続ける' })).toHaveFocus();
  },
};

export const SetDone: Story = {
  args: { set: true },
  play: async () => {
    const d = await beginSet();
    exports.endSong({
      result: { lufs: -14, gain: 1.2, loudness: -15.3, capped: true },
      notes: { inserts: [], clips: [{ id: 'take-1', state: 'waiting' }] },
    });
    exports.endSong({ result: { samplePeak: 1.2, truePeak: 1.4, overs: 3 } });
    exports.endSong({ failure: { reason: 'engine' }, at: 3 });
    await expect(await d.findByTestId('export-set-files')).toHaveTextContent(
      '音が割れています',
    );
  },
};
