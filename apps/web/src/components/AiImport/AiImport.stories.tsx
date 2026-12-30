import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { useAiImport } from '../../hooks/useAiImport';
import type { FakeFiles } from '../../lib/audioImport/fakeImports';
import type { AiImportAsk } from '../../lib/mcp/aiImport';
import { createFakeAiImport } from '../../lib/mcp/fakeAiImport';
import { AiImportCard, AiImportChip } from './AiImportCard';

const SONG = [
  '{title: 夜の坂道}',
  '{start_of_verse: A}',
  '[C]a [G]b [C]c [G]d',
  '{end_of_verse}',
  '{start_of_chorus: サビ}',
  '[F]a [G]b',
  '{end_of_chorus}',
  '',
].join('\n');

const STEMS = 'D:\\受け取り\\2026-12-30_ステム\\夜の坂道_stems_v2';
const at = (folder: string, ...names: string[]) =>
  names.map((name) => ({ folder, name }));

type Props = {
  ask: Partial<AiImportAsk>;
  files?: FakeFiles;
  auto?: boolean;
  leftMs?: number;
  quiet?: 'recording' | 'session' | null;
  openSong?: string | null;
  onOpenInbox: (song: string) => void;
};

function Screen({
  ask,
  files,
  auto = true,
  leftMs = 581_000,
  quiet = null,
  openSong = null,
  onOpenInbox,
}: Props) {
  const [fake] = useState(() =>
    createFakeAiImport(SONG, files, { auto, leftMs }),
  );
  const ai = useAiImport(fake);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    fake.ask({ songTitle: '夜の坂道', title: '歌を差し替え', ...ask });
  }, [fake, ask]);
  return (
    <div style={{ height: 720, background: 'var(--frame-bg)' }}>
      <button type="button">ほかのボタン</button>
      {ai ? (
        <AiImportChip
          ai={ai}
          quiet={quiet}
          open={open}
          onToggle={() => setOpen(!open)}
        />
      ) : null}
      <AiImportCard
        ai={ai}
        shown={quiet === null || open}
        focus={open}
        openSong={openSong}
        locked={quiet === 'recording'}
        onOpenInbox={onOpenInbox}
      />
    </div>
  );
}

const meta = {
  title: 'Desktop/AiImport',
  component: Screen,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    ask: {
      files: at('C:\\Users\\mrk\\Music\\録音\\2026-12-30', 'vocal_take3.wav'),
      section: 'サビ',
    },
    onOpenInbox: fn(),
  },
} satisfies Meta<typeof Screen>;

export default meta;
type Story = StoryObj<typeof meta>;

const allow = async (canvas: ReturnType<typeof within>, name: string) => {
  const button = await canvas.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 3000 });
  await userEvent.click(button);
};

/** One file: it comes without taking the focus; 断る is first by Tab. */
export const One: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const other = canvas.getByRole('button', { name: 'ほかのボタン' });
    other.focus();
    const card = await canvas.findByRole('alertdialog');
    expect(other).toHaveFocus();
    const yes = within(card).getByRole('button', {
      name: '1 つを読み込んで下書きにする',
    });
    expect(yes).toBeDisabled();
    expect(card).toHaveTextContent('「サビ」の 1 小節目（曲の 5 小節目）');
    expect(card).toHaveTextContent('夜の坂道（今は開いていません）');
    await userEvent.tab();
    expect(within(card).getByRole('button', { name: '断る' })).toHaveFocus();
    await waitFor(() => expect(yes).toBeEnabled(), { timeout: 3000 });
  },
};

/** Four stems of the open song. */
export const Four: Story = {
  args: {
    openSong: 's1',
    ask: { files: at(STEMS, 'drums.wav', 'bass.wav', 'gt.wav', 'vocal.wav') },
  },
  play: async ({ canvasElement }) => {
    const card = await within(canvasElement).findByRole('alertdialog');
    expect(card).toHaveTextContent('新しいトラック 4 本（頭をそろえる）');
    expect(card).not.toHaveTextContent('今は開いていません');
  },
};

const MANY = [
  ...at(STEMS, '01_kick.wav', '02_snare.wav', '03_hat.wav', '04_tom.wav'),
  ...at(`${STEMS}\\keys`, '11_piano_L.wav', '12_piano_R.wav'),
  ...at(
    'E:\\Projects\\さかみち\\とても長い名前のフォルダーの中\\chorus_takes_final_final',
    ...Array.from({ length: 12 }, (_, i) => `cho_${i + 1}.flac`),
  ),
  ...at(
    'C:\\Users\\mrk\\Downloads',
    ...Array.from({ length: 5 }, (_, i) => `perc_${i + 1}.wav`),
  ),
];

/** Many files: the first seven, the rest inside the card. */
export const Many: Story = {
  args: { ask: { files: MANY } },
  play: async ({ canvasElement }) => {
    const card = await within(canvasElement).findByRole('alertdialog');
    expect(card).toHaveTextContent('フォルダーが 4 つに分かれています');
    expect(within(card).queryByText('perc_5.wav')).toBeNull();
    await userEvent.click(
      within(card).getByRole('button', {
        name: 'ほか 16 個をすべて見る（ほかに 1 つのフォルダー）',
      }),
    );
    expect(within(card).getByText('perc_5.wav')).toBeInTheDocument();
    expect(within(card).getByRole('list')).toHaveFocus();
  },
};

/** As it comes, for a look at it. */
export const ManyClosed: Story = { args: { ask: { files: MANY } } };

/** Allowed: the same card shows how far it is. */
export const Reading: Story = {
  args: {
    auto: false,
    ask: { files: at(STEMS, 'drums.wav', 'bass.wav', 'gt.wav', 'vocal.wav') },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await allow(canvas, '4 つを読み込んで下書きにする');
    const card = await canvas.findByTestId('ai-import-reading');
    await waitFor(() => expect(card).toBeVisible());
    expect(card).toHaveTextContent('drums.wav（1 / 4）');
    expect(card.parentElement).toHaveFocus();
  },
};

export const Done: Story = {
  args: {
    ask: { files: at(STEMS, 'drums.wav', 'bass.wav', 'gt.wav', 'vocal.wav') },
  },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await allow(canvas, '4 つを読み込んで下書きにする');
    const card = await canvas.findByTestId('ai-import-result');
    expect(card).toHaveTextContent('「歌を差し替え」（4 トラック）');
    // The keyboard is still in the card it was in.
    expect(card.parentElement).toHaveFocus();
    expect(canvas.getByTestId('ai-import-live')).toHaveTextContent(
      '受信箱に下書きが届きました',
    );
    expect(args.onOpenInbox).not.toHaveBeenCalled();
  },
};

/** Some were left out: why, a line for each. */
export const Partly: Story = {
  args: {
    ask: {
      files: at(
        STEMS,
        'gt.wav',
        'vocal.m4p',
        'keys.wav',
        'drums.wav',
        'bass.wav',
      ),
    },
    files: {
      'gt.wav': { failed: 'cannotOpen' },
      'vocal.m4p': { failed: 'unsupported' },
      'keys.wav': { damage: { shiftedAt: 133 } },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await allow(canvas, '5 つを読み込んで下書きにする');
    const card = await canvas.findByTestId('ai-import-result');
    expect(card).toHaveTextContent('5 つのうち 2 つで下書き');
    expect(card).toHaveTextContent('2:13 の所が抜けています');
  },
};

/** Nothing went in. */
export const Failed: Story = {
  args: {
    ask: { files: at(STEMS, 'drums.wav', 'bass.wav') },
    files: {
      'drums.wav': { failed: 'damaged' },
      'bass.wav': { failed: 'empty' },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await allow(canvas, '2 つを読み込んで下書きにする');
    const card = await canvas.findByTestId('ai-import-result');
    expect(card).toHaveTextContent('同期フォルダも変わっていません');
    expect(card).toHaveTextContent('壊れていて開けません');
    expect(
      within(card).queryByRole('button', { name: '受信箱を開く' }),
    ).toBeNull();
  },
};

/** While a take goes on: a label, with the time in the last minute. */
export const WhileRecording: Story = {
  args: { quiet: 'recording', leftMs: 42_000 },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const chip = await canvas.findByRole('button', {
      name: /1 件 · 録音のあとで/,
    });
    expect(chip).toHaveTextContent(/あと 0:4\d/);
    expect(canvas.queryByRole('alertdialog')).toBeNull();
    await userEvent.click(chip);
    const card = await canvas.findByRole('alertdialog');
    expect(card.parentElement).toHaveFocus();
  },
};
