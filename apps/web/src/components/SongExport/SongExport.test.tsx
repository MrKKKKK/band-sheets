import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import { createSongTextStore } from '../../lib/engine/songText';
import { EXPORT_SONG, MIDI_SONG } from '../../lib/songExport/exportFixture';
import {
  createFakeExports,
  type FakeExports,
} from '../../lib/songExport/fakeExports';
import type { WorkspaceView } from '../../lib/workspace';
import {
  WorkspaceFrame,
  type WorkspaceMode,
} from '../Workspace/WorkspaceFrame';

const songText = (text: string) => {
  const store = createSongTextStore();
  store.set(text);
  return store;
};

function Frame({
  exports,
  engine = createFakeAudioEngine(),
  initialView = 'score',
  mode = 'production',
  mine = 3,
  song = EXPORT_SONG,
}: {
  exports: FakeExports;
  engine?: ReturnType<typeof createFakeAudioEngine>;
  initialView?: WorkspaceView;
  mode?: WorkspaceMode;
  mine?: number | null;
  song?: string;
}) {
  const [text] = useState(() => songText(song));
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
/** Shown, not the live region's copy. */
const seen = (text: string | RegExp) =>
  screen.findByText(text, { selector: 'strong, span' });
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
    expect(await seen('準備しています…')).toBeVisible();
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
    expect(await seen('準備しています…')).toBeVisible();
    expect(exports.picked).toBe(3);
  });

  it('offers what each format has, and asks for its own place', async () => {
    const exports = createFakeExports();
    exports.kept = { ...exports.kept, bits: 32, rate: 96000 };
    render(<Frame exports={exports} />);
    await open();
    await press('場所を選ぶ…');
    await button('書き出す');
    const radio = (name: string) => screen.findByRole('radio', { name });
    await userEvent.click(await radio('MP3'));
    expect(screen.getByTestId('export-path')).toHaveTextContent('夜の坂道.mp3');
    expect(screen.queryByRole('radio', { name: '24 bit' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '96 kHz' })).toBeNull();
    expect(await radio('320 kbps')).toBeChecked();
    expect(await radio('48 kHz')).toBeChecked();
    await userEvent.click(await radio('192 kbps'));
    // The place was for a WAV.
    await press('書き出す…');
    await seen('準備しています…');
    expect(exports.picked).toBe(2);
    expect(exports.requests[0]).toMatchObject({
      format: 'mp3',
      kbps: 192,
      rate: 48000,
    });
    act(() => exports.finish());
    expect(await screen.findByText(/MP3 · 192 kbps · 48 kHz/)).toBeVisible();
    await press('設定を変えてもう一度');
    await userEvent.click(await radio('FLAC'));
    expect(await radio('24 bit')).toBeChecked();
    expect(screen.queryByRole('radio', { name: '32 bit float' })).toBeNull();
    await press('書き出す…');
    await seen('準備しています…');
    act(() => exports.fail({ reason: 'noEncoder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Windows');
  });

  it('takes the song to a target loudness, or says how far it came', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    expect(screen.queryByLabelText('目標')).toBeNull();
    await userEvent.click(
      await screen.findByRole('radio', { name: '目標のラウドネスにそろえる' }),
    );
    const target = screen.getByLabelText('目標');
    expect(target).toHaveValue('-14');
    await userEvent.selectOptions(target, '数値を入れる');
    const number = screen.getByLabelText('目標のラウドネス（LUFS）');
    await userEvent.clear(number);
    expect(await button('書き出す…')).toBeDisabled();
    await userEvent.type(number, '-3');
    expect(number).toHaveAccessibleDescription(/−40〜−5/);
    await userEvent.clear(number);
    await userEvent.type(number, '-12.5');
    await press('書き出す…');
    await seen('準備しています…');
    expect(exports.requests[0]).toMatchObject({ align: true, lufs: -12.5 });
    act(() => exports.finish({ loudness: -14.8, capped: true, gain: 1.2 }));
    expect(await seen(/−12.5 LUFS より 2.3 LU/)).toBeVisible();
    expect(await button('MIX のマスターを開く')).toBeVisible();
    await press('設定を変えてもう一度');
    await press('書き出す…');
    await seen('準備しています…');
    act(() => exports.finish());
    expect(
      await screen.findByText(/目標の −12.5 LUFS にそろえました/),
    ).toBeVisible();
  });

  it('goes on when closed, and says the end in the top band', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await seen('準備しています…');
    expect(screen.getByTestId('export-live')).toHaveTextContent('準備');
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

  it('gives the focus back to the top band while it goes on', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await seen('準備しています…');
    await press('閉じる');
    await press('書き出しの準備中');
    await press('閉じる');
    expect(await button('書き出しの準備中')).toHaveFocus();
  });

  it('begins nothing once it was closed while asking for the place', async () => {
    const exports = createFakeExports();
    let answer: (picked: { path: string }) => void = () => {};
    exports.pick = () => new Promise((resolve) => (answer = resolve));
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await press('閉じる');
    await act(async () => answer({ path: 'D:\\a.wav' }));
    expect(exports.requests).toHaveLength(0);
  });

  it('gives a file up', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await press('書き出す…');
    await press('やめる');
    expect(await seen(/書き出しをやめました/)).toBeVisible();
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
    await seen('準備しています…');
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
    await seen('準備しています…');
    const insert = {
      project: exports.requests[0].calls[0].params.id as string,
      kind: 'track' as const,
      id: 'vo',
      insert: 'fx1',
    };
    act(() => exports.fail({ reason: 'plugin', insert }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OldComp');
    await press('「OldComp」を止めてやり直す');
    await seen('準備しています…');
    expect(exports.picked).toBe(1);
    expect(exports.requests[1].skip).toEqual([insert]);
    // Another try keeps it out, also after the dialog was closed meanwhile;
    // going back to the choices does not.
    await press('閉じる');
    act(() => exports.fail({ reason: 'engine' }));
    await press('結果を見る');
    await press('やり直す');
    await seen('準備しています…');
    expect(exports.requests[2].skip).toEqual([insert]);
    act(() => exports.fail({ reason: 'engine' }));
    await press('設定を変えてもう一度');
    await press('書き出す…');
    await seen('準備しています…');
    expect(exports.requests[3].skip).toEqual([]);
  });

  it('shows a file begun before the frame came, and begins none in a session', async () => {
    const exports = createFakeExports();
    exports.kept = { ...exports.kept, path: 'C:\\x\\別の曲.wav' };
    await exports.start({
      song: 'other',
      format: 'wav',
      bits: 24,
      kbps: 320,
      rate: 48000,
      align: false,
      lufs: -14,
      endTick: 0,
      seconds: 1,
      calls: [],
      skip: [],
    });
    render(<Frame exports={exports} mode="session" />);
    await press('書き出しの準備中');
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

describe('writing its stems (#328)', () => {
  const openStems = async () => {
    await open();
    await press('ステム');
    return screen.findByRole('dialog', { name: 'ステムを書き出す' });
  };
  const box = (name: string) => screen.findByRole('checkbox', { name });

  it('writes the ticked channels into a new folder', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} initialView="arrange" />);
    await userEvent.click(
      screen.getByRole('button', { name: /ギター.*ミュート/ }),
    );
    const dialog = await openStems();
    expect(await box('ギター')).toBeDisabled();
    expect(await box('ギター')).toHaveAccessibleDescription(/ミュート中/);
    expect(dialog).toHaveTextContent('鳴らない 1 本は選べません');
    expect(screen.queryByRole('radio', { name: 'MP3' })).toBeNull();
    await press('全部外す');
    expect(await button('0 本を書き出す…')).toBeDisabled();
    await userEvent.click(await box('ボーカル'));
    await userEvent.click(await box('リバーブ'));
    await userEvent.click(await screen.findByRole('radio', { name: 'FLAC' }));
    await press('2 本を書き出す…');
    await seen('準備しています…');
    expect(exports.picked).toBe(1);
    const { stems, format } = exports.requests[0];
    expect(format).toBe('flac');
    expect(stems).toMatchObject({
      folder: '夜の坂道 ステム',
      overwrite: null,
    });
    expect(stems!.channels.map((c) => c.name)).toEqual([
      '01 ボーカル',
      expect.stringMatching(/^\d\d リバーブ$/),
    ]);
    expect(
      await screen.findByText(/2 本をいっしょに書いています/),
    ).toBeVisible();
    expect(await button('ミックス・マスター')).toBeDisabled();
    act(() => exports.finishStems());
    expect(
      await screen.findByText('✓ 2 本を書き出しました（14 秒）'),
    ).toBeVisible();
    expect(screen.getByTestId('export-stem-files')).toHaveTextContent(
      '01 ボーカル.flac−6.0',
    );
    await press('ミックス・マスター');
    expect(
      await screen.findByRole('radio', { name: 'MP3' }),
    ).toBeInTheDocument();
    expect(exports.view).toBeNull();
  });

  it('overwrites only when told to', async () => {
    const exports = createFakeExports();
    exports.keptStems = {
      ...exports.keptStems,
      path: 'C:\\x\\夜の坂道 ステム (2)',
      last: 'C:\\x\\夜の坂道 ステム',
    };
    render(<Frame exports={exports} />);
    await openStems();
    const path = () => screen.getByTestId('export-path');
    await waitFor(() => expect(path()).toHaveTextContent('ステム (2)\\'));
    await press('前のフォルダーに上書きする');
    expect(path()).toHaveTextContent('夜の坂道 ステム\\');
    // Another place: a new folder again.
    await press('場所を選ぶ…');
    await waitFor(() => expect(path()).toHaveTextContent('ステム (2)\\'));
    await press('前のフォルダーに上書きする');
    await userEvent.click(
      await screen.findByRole('button', { name: /本を書き出す$/ }),
    );
    await seen('準備しています…');
    expect(exports.picked).toBe(1);
    expect(exports.requests[0].stems!.overwrite).toBe('C:\\x\\夜の坂道 ステム');
    act(() => exports.finishStems({ vo: 2 }));
    // In 32 bits it never goes over them.
    await press('32 bit float で書き出し直す');
    await seen('準備しています…');
    expect(exports.requests[1].stems!.overwrite).toBeNull();
    act(() => exports.fail({ reason: 'engine' }));
    await press('設定を変えてもう一度');
    await waitFor(() => expect(path()).toHaveTextContent('ステム (2)\\'));
    expect(
      await screen.findByRole('button', { name: /本を書き出す…$/ }),
    ).toBeEnabled();
  });

  it('names the clipped stems and writes them again in 32 bits', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await openStems();
    await userEvent.click(await box('ギター'));
    await userEvent.click(
      await screen.findByRole('button', { name: /本を書き出す…$/ }),
    );
    await seen('準備しています…');
    // Seen in the top band while the dialog is closed.
    await press('閉じる');
    act(() => exports.finishStems({ vo: 1.58 }));
    await waitFor(() =>
      expect(screen.getByTestId('export-chip')).toHaveTextContent(
        '夜の坂道 ステム を書き出しました（音が割れています）',
      ),
    );
    await press('結果を見る');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      '1 本のステムの音が割れています（ボーカル）',
    );
    expect(alert).toHaveTextContent('ボーカルが +1.6 dB');
    expect(alert).toHaveTextContent('ボーカルはあと 1.6 dB');
    await press('32 bit float で書き出し直す');
    await seen('準備しています…');
    const [first, again] = exports.requests;
    expect(again).toMatchObject({ format: 'wav', bits: 32 });
    // The same channels, in a folder of their own.
    expect(again.stems).toEqual(first.stems);
    expect(exports.view!.path).toContain('(2)');
    act(() => exports.finishStems({ vo: 1.58 }));
    expect(await screen.findByText(/^✓/)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    // The ticks were gone with the first dialog.
    await press('設定を変えてもう一度');
    expect(await box('ギター')).not.toBeChecked();
    expect(await box('ボーカル')).toBeChecked();
  });

  it("leaves the ticks alone after another song's stems", async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await openStems();
    await userEvent.click(await box('ギター'));
    await userEvent.click(
      await screen.findByRole('button', { name: /本を書き出す…$/ }),
    );
    await seen('準備しています…');
    await press('閉じる');
    exports.view = { ...exports.view!, song: 'another' };
    act(() => exports.finishStems());
    await press('結果を見る');
    await press('ミックス・マスター');
    await press('ステム');
    expect(await box('ギター')).toBeChecked();
    expect(await box('ボーカル')).toBeChecked();
  });

  it('shares the place with the mix', async () => {
    const exports = createFakeExports();
    const stems = { ...exports.keptStems };
    exports.pickStems = async () => {
      exports.kept = { ...exports.kept, path: 'D:\\new\\夜の坂道.wav' };
      return { path: stems.path, last: null };
    };
    render(<Frame exports={exports} />);
    await open();
    await press('場所を選ぶ…');
    await button('書き出す');
    await press('ステム');
    await press('場所を選ぶ…');
    await screen.findByRole('button', { name: /本を書き出す$/ });
    await press('ミックス・マスター');
    expect(screen.getByTestId('export-path')).toHaveTextContent('D:\\new\\');
    expect(await button('書き出す…')).toBeEnabled();
  });

  it('stays with the choices when the place is refused', async () => {
    const exports = createFakeExports();
    exports.stemPicks = [null, { refused: 'syncFolder' }];
    render(<Frame exports={exports} />);
    await openStems();
    const go = async () =>
      userEvent.click(
        await screen.findByRole('button', { name: /本を書き出す…$/ }),
      );
    await go();
    await go();
    expect(await screen.findByRole('alert')).toHaveTextContent('同期フォルダ');
    expect(exports.requests).toHaveLength(0);
  });
});

describe('writing the MIDI tracks to a .mid (#340)', () => {
  it('writes all of them and says what is in the file', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} song={MIDI_SONG} />);
    await open();
    await press('MIDI');
    expect(
      await screen.findByRole('radio', { name: 'MIDI のトラック全部（2 本）' }),
    ).toBeChecked();
    expect(screen.queryByRole('radio', { name: /^選んだ/ })).toBeNull();
    await press('書き出す…');
    await seen('✓ 書き出しました');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      '2 トラック · 音符 200 個',
    );
    expect(screen.getByTestId('export-path')).toHaveTextContent('夜の坂道.mid');
    expect(exports.midiRequests[0].tracks.map((t) => t.id)).toEqual([
      'm1',
      'm2',
    ]);
    await press('フォルダーを開く');
    expect(exports.revealed).toBe(1);
    await press('設定を変えてもう一度');
    expect(await button('書き出す…')).toBeEnabled();
  });

  it('writes only the track chosen in the MIX view', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} song={MIDI_SONG} initialView="mix" />);
    await userEvent.click(await screen.findByRole('button', { name: 'aD5' }));
    await open();
    await press('MIDI');
    await userEvent.click(
      await screen.findByRole('radio', { name: '選んだトラック（aD5）' }),
    );
    await press('書き出す…');
    await seen('✓ 書き出しました');
    expect(exports.midiRequests[0].name).toBe('夜の坂道 - aD5');
  });

  it('stays with the choices when nothing was written', async () => {
    const exports = createFakeExports();
    exports.midiAnswers = [
      null,
      { refused: 'syncFolder' },
      { refused: 'empty', waiting: ['midi-1'], failed: [] },
      { refused: 'empty', waiting: [], failed: [] },
    ];
    render(<Frame exports={exports} song={MIDI_SONG} />);
    await open();
    await press('MIDI');
    await press('書き出す…');
    expect(screen.queryByRole('alert')).toBeNull();
    await press('書き出す…');
    expect(await screen.findByRole('alert')).toHaveTextContent('同期フォルダ');
    await press('書き出す…');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '読めないクリップ：ピアノ の midi-1（1 小節目）',
      ),
    );
    await press('書き出す…');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        '音符がありませんでした。',
      ),
    );
  });

  it('has nothing to write without MIDI tracks', async () => {
    render(<Frame exports={createFakeExports()} />);
    await open();
    await press('MIDI');
    await screen.findByText('この曲には MIDI のトラックがありません。');
    expect(await button('書き出す…')).toBeDisabled();
  });
});
