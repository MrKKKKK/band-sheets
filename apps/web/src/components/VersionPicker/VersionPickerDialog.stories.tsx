import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import type { SyncConflict } from '../../lib/sync/syncTypes';
import type { VersionPlayer } from '../../lib/engine/audition';
import type { BlobNote } from '../../lib/engine/engine';
import { VersionPickerDialog } from './VersionPickerDialog';

const CHART: SyncConflict = {
  id: 'chorus',
  place: 'chart',
  label: 'サビ',
  candidates: [
    '{start_of_chorus: サビ}\n[F]いつまでも [G]歌って [C]いよう\n[Am]この [Dm]道の [G]先で\n{end_of_chorus}\n',
    '{start_of_chorus: サビ}\n[F]いつまでも [G7]歌って [C]いよう\n[Am]この [Dm]道の [G]先へ\n{end_of_chorus}\n',
  ],
};

const META: SyncConflict = {
  id: 'tempo',
  place: 'meta',
  candidates: ['{tempo: 120}\n', '{tempo: 126}\n'],
};

const PART: SyncConflict = {
  id: 'melody-a',
  place: 'section',
  part: 'メロディ',
  label: 'Aメロ',
  candidates: [
    '\\section "Aメロ"\n:4 C4 D4 E4 F4 |\nG4 A4 G4 r |\n',
    '\\section "Aメロ"\n:4 C4 D4 E4 F4 |\nG4 A4 B4 r |\n',
  ],
};

const MINE = `${'a'.repeat(64)}.mid`;
const THEIRS = `${'b'.repeat(64)}.mid`;
const MIDI: SyncConflict = {
  id: 'clip "midi-3"#1',
  place: 'clip',
  label: 'midi-3',
  candidates: [MINE, THEIRS].map(
    (blob) =>
      `{x_clip: midi-3 | m1 | ${blob} | at: A#1 1.1 | bar: 33.1 | in: 0 | len: 30720}\n`,
  ),
};
const MIDI_SONG = `{title: 曲}\n{time: 4/4}\n{x_track: m1 | ピアノ | midi | sound: chords}\n${MIDI.candidates[0]}`;
const KEYS = [72, 48, 76, 48, 67, 50, 74, 52];
const MINE_NOTES = Array.from({ length: 48 }, (_, i): BlobNote => [
  i * 640,
  520,
  KEYS[(i * 5) % 8] + (i % 3),
  90,
]);
const THEIR_NOTES = [
  ...MINE_NOTES.map((n, i): BlobNote =>
    i % 9 === 4 ? [n[0], n[1], n[2] + 2, n[3]] : n,
  ),
  [30000, 480, 79, 90] as const,
];

const meta = {
  title: 'Dialog/VersionPickerDialog',
  component: VersionPickerDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    conflicts: [CHART, META],
    onChoose: fn(() => Promise.resolve('chosen' as const)),
    onClose: fn(),
  },
} satisfies Meta<typeof VersionPickerDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const open = async (el: HTMLElement) =>
  within(await within(el.ownerDocument.body).findByRole('dialog'));

export const Chart: Story = {
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    expect(d.getByRole('heading', { level: 3, name: 'サビ' })).toBeVisible();
    const other = within(
      d.getByRole('region', { name: 'もう一方のバージョン' }),
    );
    expect(other.getByText('G7')).toBeVisible();
    expect(other.getByText('先へ')).toBeVisible();
  },
};

export const SongInfo: Story = {
  args: { conflicts: [META] },
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    expect(
      d.getByRole('heading', { level: 3, name: '曲の情報' }),
    ).toBeVisible();
    expect(d.getByText('126')).toBeVisible();
  },
};

export const PartText: Story = {
  args: { conflicts: [PART] },
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    expect(
      d.getByRole('heading', { level: 3, name: 'Aメロ（メロディ）' }),
    ).toBeVisible();
    expect(d.getByText('G4 A4 B4 r |')).toBeVisible();
  },
};

/** The last place chosen: everything is settled, 「閉じる」. */
export const LastPlace: Story = {
  play: async ({ canvasElement, args }) => {
    const d = await open(canvasElement);
    await userEvent.click(
      d.getByRole('button', { name: 'もう一方のバージョンにする' }),
    );
    await userEvent.click(
      d.getByRole('button', { name: 'もう一方のバージョンにする' }),
    );
    expect(args.onChoose).toHaveBeenCalledTimes(2);
    expect(d.getByText('すべて選びました')).toBeVisible();
    await userEvent.click(d.getByRole('button', { name: '閉じる' }));
    expect(args.onClose).toHaveBeenCalled();
  },
};

/** The first version plays. */
const PLAYING = {
  ready: true,
  playing: MIDI.candidates[0].trim(),
  error: null,
};
const player: VersionPlayer = {
  get: () => PLAYING,
  subscribe: () => () => {},
  play: fn(),
  stop: fn(),
  attach: () => {},
  setReady: () => {},
};

/** D11: a MIDI clip, the notes side by side; both can be kept. */
export const MidiClip: Story = {
  args: {
    conflicts: [MIDI, META],
    songText: MIDI_SONG,
    player,
    engine: {
      midiNotes: async (blob) => ({
        notes: blob === MINE ? MINE_NOTES : THEIR_NOTES,
      }),
    },
  },
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    expect(
      d.getByRole('heading', { level: 3, name: 'MIDI クリップ midi-3' }),
    ).toBeVisible();
    expect(
      await d.findByText('音符 49 個 · 違うところ 6 個（黄色）'),
    ).toBeVisible();
    await userEvent.click(d.getByRole('radio', { name: /案B/ }));
    expect(d.getByRole('button', { name: '案B を残す' })).toBeVisible();
    expect(d.getByRole('button', { name: '両方残す' })).toBeVisible();
  },
};

/** After 「両方残す」. */
export const MidiKept: Story = {
  args: { ...MidiClip.args, conflicts: [MIDI] },
  play: async ({ canvasElement, args }) => {
    const d = await open(canvasElement);
    await userEvent.click(d.getByRole('button', { name: '両方残す' }));
    expect(args.onChoose).toHaveBeenCalledWith(MIDI.id, MIDI.candidates[0], [
      MIDI.candidates[1],
    ]);
    expect(d.getByText('消音のクリップとして残しました')).toBeVisible();
    expect(d.getByText('すべて選びました')).toBeVisible();
  },
};

const TAKE = `${'c'.repeat(64)}.wav`;
const take = (rest: string, id = 'take-3') =>
  `{x_clip: ${id} | v1 | ${TAKE} | rate: 48000 | ${rest}}\n`;
const AUDIO: SyncConflict = {
  id: 'clip "take-3"#1',
  place: 'clip',
  label: 'take-3',
  candidates: [
    take('bar: 17.1 | in: 0 | len: 672000 | fadein: 48000 | gain: 6.3'),
    take(
      'bar: 17.2 | in: 0 | len: 672000 | fadein: 48000 | fadeout: 96000 slow | reverse: 1',
    ),
  ],
};
const AUDIO_SONG = `{title: 曲}
{tempo: 120}
{time: 4/4}

${'[C]あ [G]い [Am]う [F]え\n'.repeat(8)}
{x_track: v1 | ボーカル | audio}
${AUDIO.candidates[0]}${take('bar: 24.1 | in: 672000 | len: 96000', 'take-3-s2')}`;
const WAVE = Array.from({ length: 1600 }, (_, i) =>
  Math.round(
    40 + 180 * Math.abs(Math.sin(i / 47) * Math.sin(i / 9)) * (1 - i / 2000),
  ),
);

/** D14: an audio clip, the settings that differ marked. */
export const AudioClip: Story = {
  args: {
    conflicts: [AUDIO, META],
    songText: AUDIO_SONG,
    player,
    engine: {
      midiNotes: async () => ({ waiting: true }),
      peaks: async () => ({
        rate: 48000,
        frames: 768000,
        every: 480,
        peaks: btoa(String.fromCharCode(...WAVE)),
      }),
    },
  },
  play: async ({ canvasElement }) => {
    const d = await open(canvasElement);
    expect(d.getByText(/17 小節 2 拍目（\+1 拍）/)).toBeVisible();
    expect(
      d.getByText('これを選ぶと、take-3-s2 と 0.5 秒重なります。'),
    ).toBeVisible();
    await userEvent.click(d.getByRole('radio', { name: /案B/ }));
    expect(d.getByRole('button', { name: '案B を残す' })).toBeVisible();
  },
};
