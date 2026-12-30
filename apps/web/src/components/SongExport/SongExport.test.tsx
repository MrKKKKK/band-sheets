import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import { createSongTextStore } from '../../lib/engine/songText';
import { EXPORT_SONG } from '../../lib/songExport/exportFixture';
import {
  createFakeExports,
  type FakeExports,
} from '../../lib/songExport/fakeExports';
import type { WorkspaceView } from '../../lib/workspace';
import {
  WorkspaceFrame,
  type WorkspaceMode,
} from '../Workspace/WorkspaceFrame';

const songText = () => {
  const store = createSongTextStore();
  store.set(EXPORT_SONG);
  return store;
};

function Frame({
  exports,
  engine = createFakeAudioEngine(),
  initialView = 'score',
  mode = 'production',
  mine = 3,
}: {
  exports: FakeExports;
  engine?: ReturnType<typeof createFakeAudioEngine>;
  initialView?: WorkspaceView;
  mode?: WorkspaceMode;
  mine?: number | null;
}) {
  const [text] = useState(songText);
  const [on] = useState(engine);
  const [view, setView] = useState(initialView);
  return (
    <WorkspaceFrame
      title="夜の坂道"
      transport={{ tempo: 120 }}
      place=""
      view={view}
      onView={setView}
      inboxCount={0}
      side={null}
      engine={on}
      songText={text}
      songId="s1"
      mode={mode}
      exports={exports}
      mineCount={mine}
    >
      <p>view</p>
    </WorkspaceFrame>
  );
}

const open = async () => {
  await userEvent.keyboard('{Control>}[KeyE]{/Control}');
  return screen.findByRole('dialog', { name: 'ミックス・マスターを書き出す' });
};
/** In the dialog while there is one. */
const button = async (name: string) =>
  within(screen.queryByRole('dialog') ?? document.body).findByRole('button', {
    name,
  });
const press = async (name: string) => userEvent.click(await button(name));

describe('writing the song to a file (#328)', () => {
  it('asks for the place, writes, and shows the result', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    const dialog = await open();
    expect(dialog).toHaveTextContent('長さ 0:09（最後のクリップの終わりまで）');
    expect(dialog).toHaveTextContent('自分の変更 3 か所');
    await userEvent.click(await screen.findByRole('radio', { name: '16 bit' }));
    await press('書き出す…');
    expect(await screen.findByText('準備しています…')).toBeVisible();
    expect(exports.picked).toBe(1);
    expect(exports.requests[0]).toMatchObject({ song: 's1', bits: 16 });
    act(() => exports.set({ phase: 'writing', progress: 0.5, elapsedMs: 900 }));
    expect(await screen.findByText(/0:0[45] \/ 0:09/)).toBeVisible();
    act(() => exports.finish());
    expect(await screen.findByText('✓ 書き出しました（11 秒）')).toBeVisible();
    expect(screen.getByTestId('export-levels')).toHaveTextContent('−13.8LUFS');
    expect(
      screen.getByRole('heading', { name: 'ミックス・マスターを書き出す' }),
    ).toHaveFocus();
    await press('フォルダーを開く');
    expect(exports.revealed).toBe(1);
    await press('閉じる');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(exports.view).toBeNull();
  });

  it('stays with the choices when the place is refused or not given', async () => {
    const exports = createFakeExports();
    exports.picks = [null, { refused: 'syncFolder' }, { path: 'D:\\a.wav' }];
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await press('書き出す…');
    expect(await screen.findByRole('alert')).toHaveTextContent('同期フォルダ');
    await press('場所を選ぶ…');
    expect(await screen.findByText('D:\\a.wav')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(exports.requests).toHaveLength(0);
    // The place is known now: not asked again.
    await press('書き出す');
    expect(await screen.findByText('準備しています…')).toBeVisible();
    expect(exports.picked).toBe(3);
  });

  it('goes on when closed, and says the end in the top band', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await screen.findByText('準備しています…');
    await press('閉じる');
    const chip = () => screen.getByTestId('export-chip');
    expect(chip()).toHaveTextContent('書き出しの準備中');
    act(() => exports.set({ phase: 'writing', progress: 0.8 }));
    await waitFor(() => expect(chip()).toHaveTextContent('書き出し中 72%'));
    act(() => exports.finish());
    await waitFor(() =>
      expect(chip()).toHaveTextContent('夜の坂道.wav を書き出しました'),
    );
    await press('結果を見る');
    expect(await screen.findByRole('dialog')).toHaveTextContent('−13.8');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByTestId('export-chip')).toBeNull();
  });

  it('gives a file up', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await press('やめる');
    expect(await screen.findByText(/書き出しをやめました/)).toBeVisible();
    await waitFor(() => expect(exports.view).toBeNull());
  });

  it('says what will not be heard, and opens the MIX view', async () => {
    const engine = createFakeAudioEngine();
    const { call } = engine;
    engine.call = async (method, params) =>
      method === 'clip.set' && params?.id === 'take-3'
        ? { waiting: true }
        : call(method, params);
    render(
      <Frame
        exports={createFakeExports()}
        engine={engine}
        initialView="arrange"
      />,
    );
    await userEvent.click(
      screen.getByRole('button', { name: /ボーカル.*ミュート/ }),
    );
    await open();
    const box = await screen.findByTestId('export-notices');
    expect(box).toHaveTextContent('ボーカル（ミュート）');
    await waitFor(() =>
      expect(box).toHaveTextContent('ギター の take-3（2 小節目）'),
    );
    expect(await button('書き出す…')).toBeEnabled();
    await press('MIX で見る');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('mix')).toBeVisible();
  });

  it('warns of a cut file and opens the master', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} initialView="mix" />);
    await userEvent.click(screen.getByTestId('mix-export'));
    await press('書き出す…');
    await screen.findByText('準備しています…');
    act(() =>
      exports.finish({
        samplePeak: 2.4,
        truePeak: 2.6,
        overs: 3,
        firstOver: 48000 * 61,
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('最初は 1:01');
    expect(alert).toHaveTextContent('2.4 dB 以上下げて');
    await press('MIX のマスターを開く');
    expect(screen.getByTestId('mix-detail')).toHaveTextContent('マスター');
  });

  it('writes again without the plugin a run stopped in', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await screen.findByText('準備しています…');
    const insert = {
      project: exports.requests[0].calls[0].params.id as string,
      kind: 'track' as const,
      id: 'vo',
      insert: 'fx1',
    };
    act(() => exports.fail({ reason: 'plugin', insert }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OldComp');
    await press('「OldComp」を止めてやり直す');
    await screen.findByText('準備しています…');
    expect(exports.picked).toBe(1);
    expect(exports.requests[1].skip).toEqual([insert]);
  });

  it('shows a file begun before the frame came, and begins none in a session', async () => {
    const exports = createFakeExports();
    exports.kept = { ...exports.kept, path: 'C:\\x\\別の曲.wav' };
    await exports.start({
      song: 'other',
      bits: 24,
      rate: 48000,
      endTick: 0,
      seconds: 1,
      calls: [],
      skip: [],
    });
    render(<Frame exports={exports} mode="session" />);
    await userEvent.click(await screen.findByTestId('export-chip'));
    act(() => exports.finish());
    expect(await screen.findByText('✓ 書き出しました（11 秒）')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: '設定を変えてもう一度' }),
    ).toBeNull();
    await press('閉じる');
    await userEvent.keyboard('{Control>}[KeyE]{/Control}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says a command that failed', async () => {
    const exports = createFakeExports();
    exports.failStart = 'no';
    exports.reveal = vi.fn();
    render(<Frame exports={exports} mine={null} />);
    expect(await open()).toHaveTextContent('今鳴っているもの');
    await press('書き出す…');
    expect(await screen.findByRole('alert')).toHaveTextContent('no');
  });
});
