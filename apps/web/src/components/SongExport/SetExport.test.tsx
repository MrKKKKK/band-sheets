import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { describe, expect, it } from 'vitest';
import { createFakeAudioEngine } from '../../lib/engine/fakeAudioEngine';
import { createSongTextStore } from '../../lib/engine/songText';
import {
  BLOB,
  EXPORT_SET,
  exportSetSongOf,
} from '../../lib/songExport/exportFixture';
import {
  createFakeExports,
  type FakeExports,
} from '../../lib/songExport/fakeExports';
import { createMemoryStorage, type KeyValueStorage } from '../../lib/storage';
import { WorkspaceFrame } from '../Workspace/WorkspaceFrame';

function Frame({
  exports,
  storage = null,
  songId = 'set-1',
}: {
  exports: FakeExports;
  storage?: KeyValueStorage | null;
  songId?: string;
}) {
  const [text] = useState(() => {
    const store = createSongTextStore();
    store.set(EXPORT_SET);
    return store;
  });
  const [engine] = useState(createFakeAudioEngine);
  const open = useRef<(() => void) | null>(null);
  return (
    <WorkspaceFrame
      title="2026冬ライブ"
      transport={{ tempo: 120 }}
      place=""
      view="score"
      onView={() => {}}
      inboxCount={0}
      side={null}
      engine={engine}
      songText={text}
      songId={songId}
      exports={exports}
      songOf={exportSetSongOf}
      openExportRef={open}
      storage={storage}
    >
      <button onClick={() => open.current?.()}>音声で書き出す…</button>
    </WorkspaceFrame>
  );
}

const NAME = 'セットリスト・アルバムを書き出す';
const open = async () => {
  await userEvent.click(
    screen.getByRole('button', { name: '音声で書き出す…' }),
  );
  return screen.findByRole('dialog', { name: NAME });
};
const press = async (name: string) =>
  userEvent.click(
    await within(screen.getByRole('dialog')).findByRole('button', { name }),
  );
const begin = async () => {
  await open();
  await press('3 曲を書き出す…');
  await screen.findByTestId('export-progress');
};
const row = (n: number) =>
  within(screen.getByTestId('export-set')).getAllByRole('row')[n];

describe('writing a setlist to files (#328)', () => {
  it('says what to know, and writes the songs that are here', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await open();
    await within(screen.getByRole('dialog')).findByRole('button', {
      name: '3 曲を書き出す…',
    });
    expect(row(2)).toHaveTextContent('+2（B♭ → C）');
    expect(row(3)).toHaveTextContent('♩140');
    expect(within(row(4)).getByRole('checkbox')).toBeDisabled();
    const notices = screen.getByTestId('export-notices');
    expect(notices).toHaveTextContent('（3 曲）');
    expect(notices).toHaveTextContent(
      '02 曲A：移調 +2 のため、録音が鳴りません',
    );
    expect(notices).toHaveTextContent('テンポ ♩140（元は ♩120）');
    expect(notices).toHaveTextContent('04 新曲（仮）：この PC にありません');
    // The table's notice goes to the whole one.
    await press('× この PC にありません');
    expect(document.activeElement).toHaveTextContent('外しました');
    await userEvent.click(within(row(1)).getByRole('checkbox'));
    await press('2 曲を書き出す…');
    await screen.findByTestId('export-progress');
    expect(exports.setRequests[0]).toMatchObject({
      song: 'set-1',
      folder: '2026冬ライブ',
      again: false,
      songs: [
        { number: 2, played: 'silent' },
        { number: 3, played: 'silent' },
      ],
    });
  });

  it('remembers on this device the songs that keep their key', async () => {
    const storage = createMemoryStorage();
    const exports = createFakeExports();
    const { unmount } = render(<Frame exports={exports} storage={storage} />);
    await open();
    const own = async () =>
      (await screen.findAllByRole('radio', { name: /^元のキー/ }))[0];
    await userEvent.click(await own());
    expect(row(2)).toHaveTextContent('♪ 元のキーとテンポ');
    unmount();
    render(<Frame exports={exports} storage={storage} />);
    await open();
    expect(await own()).toBeChecked();
    await press('3 曲を書き出す…');
    await screen.findByTestId('export-progress');
    expect(exports.setRequests[0].songs.map((s) => s.played)).toEqual([
      'same',
      'original',
      'silent',
    ]);
  });

  it('names the plugins and files that are not here', async () => {
    const exports = createFakeExports();
    exports.lacking = {
      plugins: ['vst3:0123456789ABCDEF0123456789ABCDEF'],
      blobs: [BLOB],
    };
    render(<Frame exports={exports} />);
    await open();
    const notices = await screen.findByTestId('export-notices');
    await waitFor(() => expect(notices).toHaveTextContent('OldComp'));
    expect(notices).toHaveTextContent('01 夜の坂道：録音が届いていません');
  });

  it('goes on closed, and says at the end what failed', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await begin();
    act(() => exports.endSong());
    expect(await screen.findByText(/2 曲目 \/ 3 曲/)).toBeVisible();
    await press('閉じる');
    const chip = screen.getByTestId('export-chip');
    await waitFor(() => expect(chip).toHaveTextContent('書き出し中 2 / 3 曲'));
    act(() => {
      exports.endSong({ failure: { reason: 'engine' }, at: 3 });
      exports.endSong();
    });
    await waitFor(() =>
      expect(screen.getByTestId('export-chip')).toHaveTextContent(
        '1 曲は書き出せませんでした',
      ),
    );
    await userEvent.click(
      within(screen.getByTestId('export-chip')).getAllByRole('button')[0],
    );
    const dialog = await screen.findByRole('dialog', { name: NAME });
    expect(dialog).toHaveTextContent('2 曲を書き出しました');
    expect(dialog).toHaveTextContent('1 曲は失敗');
    // The same settings, the same folder, only that song.
    await press('失敗した曲だけもう一度');
    await screen.findByTestId('export-progress');
    expect(exports.setRequests[1]).toMatchObject({
      again: true,
      songs: [{ number: 2, played: 'silent' }],
    });
    act(() => exports.endSong());
    const files = await screen.findByTestId('export-set-files');
    expect(within(files).getAllByRole('row')).toHaveLength(4);
    expect(
      screen.queryByRole('button', { name: '失敗した曲だけもう一度' }),
    ).toBeNull();
    await press('フォルダーを開く');
    expect(exports.revealed).toBe(1);
  });

  it('asks before giving up, and what to do with the songs written', async () => {
    const exports = createFakeExports();
    render(<Frame exports={exports} />);
    await begin();
    act(() => exports.endSong());
    await screen.findByText(/2 曲目/);
    await press('やめる');
    const ask = screen.getByRole('alertdialog');
    expect(ask).toHaveTextContent('書き終えた 1 曲（01）のファイルは残します');
    expect(ask).toHaveTextContent('02 は消します');
    expect(within(ask).getByRole('button', { name: '続ける' })).toHaveFocus();
    // Esc = 「続ける」, the dialog stays.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('export-progress')).toBeVisible();
    expect(screen.getByRole('heading', { name: NAME })).toHaveFocus();
    await press('やめる');
    await userEvent.click(
      screen.getByRole('checkbox', { name: '書き終えた 1 曲も消す' }),
    );
    await press('書き出しをやめる');
    await press('3 曲を書き出す…');
    expect(exports.removed).toBe(true);
  });

  it('shows the setlist being written from a song too, but starts none', async () => {
    const exports = createFakeExports();
    const { unmount } = render(<Frame exports={exports} />);
    await begin();
    unmount();
    render(<Frame exports={exports} songId="s1" />);
    await userEvent.click(
      within(await screen.findByTestId('export-chip')).getAllByRole(
        'button',
      )[0],
    );
    expect(await screen.findByRole('dialog', { name: NAME })).toBeVisible();
    act(() => {
      exports.endSong({ failure: {} });
      exports.endSong({ failure: {} });
      exports.endSong({ failure: {} });
    });
    await waitFor(() =>
      expect(screen.getByRole('dialog')).toHaveTextContent(
        '1 曲も書き出せませんでした',
      ),
    );
    expect(
      screen.queryByRole('button', { name: '失敗した曲だけもう一度' }),
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'フォルダーを開く' }),
    ).toBeNull();
  });
});
