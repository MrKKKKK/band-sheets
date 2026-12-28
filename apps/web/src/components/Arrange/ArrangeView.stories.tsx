import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import { ArrangeView, type ArrangeViewProps } from './ArrangeView';
import { createSongTextStore } from '../../lib/engine/songText';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import type { RowKey } from '../../lib/arrange';
import type { PartMutes } from '../../lib/engine/session';

const VOCAL = `${'ab'.repeat(32)}.wav`;
const GUITAR = `${'cd'.repeat(32)}.wav`;
const LATE = `${'ef'.repeat(32)}.wav`;

/** Intro, A, サビ (one clip to check), a bass and a melody, two audio tracks. */
const SONG = `{title: スラーの確認}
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
{start_of_part: 歌}
\\section "A"
:2 E4 F4 | G4 A4 | G4 E4 | C4 r |
\\section "サビ"
:4 A4 G4 F4 E4 | D4 E4 F4 G4 | E4 D4 C4 D4 | C4 r r r |
{end_of_part}
{x_track: vo | Vo | audio}
{x_track: gt | Gt | audio}
{x_clip: take-3 | vo | ${VOCAL} | at: A#1 1.1 | bar: 3.1 | in: 0 | len: 384000 | rate: 48000}
{x_clip: take-5 | vo | ${LATE} | at: サビ#1 1.1 | bar: 8.1 | in: 0 | len: 384000 | rate: 48000}
{x_clip: stem | gt | ${GUITAR} | at: Intro#1 1.1 | bar: 1.1 | in: 0 | len: 960000 | rate: 48000 | gain: -6}
{x_clip: lost | zz | ${GUITAR} | bar: 2.1 | in: 0 | len: 100}
`;

function Arrange(props: Partial<ArrangeViewProps> & { text?: string }) {
  const [store] = useState(() => {
    const s = createSongTextStore();
    s.set(props.text ?? SONG);
    // Stands in for the open editor: every edit is taken.
    s.setEditor((change) => {
      s.set(change(s.get()!));
      return true;
    });
    return s;
  });
  const [engine] = useState(() => {
    const e = createFakeEngine({ state: 'running' });
    e.missingBlobs.add(LATE);
    return e;
  });
  const [mutes, setMutes] = useState<PartMutes>({});
  const [trackMutes, setTrackMutes] = useState<PartMutes>({});
  const [solo, setSolo] = useState<readonly RowKey[]>([]);
  const [armed, setArmed] = useState<readonly string[]>([]);
  return (
    <div style={{ height: 560, width: props.isSet ? 600 : undefined }}>
      <ArrangeView
        songText={store}
        engine={engine}
        running
        tick={4 * 4 * 960 + 960}
        playing={false}
        locked={false}
        recording={false}
        armed={armed}
        onArm={setArmed}
        songId="song-1"
        onSeek={() => {}}
        mutes={mutes}
        onMutes={setMutes}
        trackMutes={trackMutes}
        onTrackMutes={setTrackMutes}
        solo={solo}
        onSolo={setSolo}
        {...props}
      />
    </div>
  );
}

const meta = {
  title: 'Workspace/ArrangeView',
  component: Arrange,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Arrange>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Waveforms from the engine, a clip to check (サビ ⚠), 「その他」. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('wave-take-3');
    await expect(c.getByTestId('clip-take-5')).toHaveTextContent(
      '音声ファイルを待っています',
    );
    await userEvent.click(c.getByRole('button', { name: 'Voをソロ' }));
    await expect(c.getByRole('button', { name: 'Voをソロ' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(c.getByTestId('clip-stem'));
    await expect(c.getByLabelText('音量（dB）')).toHaveValue(-6);
  },
};

/** D6-3b: a clip dragged onto the other track's row, a bar later. */
export const DragToAnotherTrack: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const clip = c.getByTestId('clip-take-3');
    const lane = canvasElement.querySelector('[data-track-id="gt"]')!;
    const from = clip.getBoundingClientRect();
    const to = lane.getBoundingClientRect();
    const x = from.left + 30;
    const y = from.top + from.height / 2;
    // 12 px a quarter: 48 px = a bar.
    await userEvent.pointer([
      {
        keys: '[MouseLeft>]',
        target: clip,
        coords: { clientX: x, clientY: y },
      },
      {
        target: clip,
        coords: { clientX: x + 40, clientY: to.top + to.height / 2 },
      },
      // Once more over that row, where the clip itself is now drawn.
      {
        target: clip,
        coords: { clientX: x + 48, clientY: to.top + to.height / 2 },
      },
      {
        keys: '[/MouseLeft]',
        target: clip,
        coords: { clientX: x + 48, clientY: to.top + to.height / 2 },
      },
    ]);
    const moved = await within(
      canvasElement.querySelector<HTMLElement>('[data-track-id="gt"]')!,
    ).findByTestId('clip-take-3');
    await expect(moved).toHaveAccessibleName(/4\.1 から/);
    await expect(c.getByTestId('arrange-live')).toHaveTextContent(
      'take-3 を Gt の 4 小節 1 拍目へ動かしました',
    );
  },
};

/** D6-3b: the Gt track's name dragged above Vo reorders the tracks. */
export const ReorderTracks: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const name = c.getByRole('button', { name: /^Gt\s*音声$/ });
    const vo = canvasElement
      .querySelector('[data-track-row="vo"]')!
      .getBoundingClientRect();
    const from = name.getBoundingClientRect();
    const x = from.left + 20;
    await userEvent.pointer([
      {
        keys: '[MouseLeft>]',
        target: name,
        coords: { clientX: x, clientY: from.top + from.height / 2 },
      },
      { target: name, coords: { clientX: x, clientY: vo.top + 12 } },
      { target: name, coords: { clientX: x, clientY: vo.top + 10 } },
      {
        keys: '[/MouseLeft]',
        target: name,
        coords: { clientX: x, clientY: vo.top + 10 },
      },
    ]);
    const rows = canvasElement.querySelectorAll('[data-track-row]');
    await expect(rows[0]).toHaveAttribute('data-track-row', 'gt');
    await expect(c.getByTestId('arrange-live')).toHaveTextContent(
      'Gt を 1 番目にしました',
    );
  },
};

/** The engine is not running: no waveforms yet. */
export const NoEngine: Story = {
  args: { running: false },
};

/** A narrow window: the inspector folds behind its button. */
export const Narrow: Story = {
  decorators: [
    (Story) => (
      <div style={{ width: 700 }}>
        <Story />
      </div>
    ),
  ],
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const panel = canvasElement.querySelector('aside');
    await expect(panel).not.toBeVisible();
    await userEvent.click(c.getByRole('button', { name: 'インスペクター' }));
    await expect(panel).toBeVisible();
  },
};

/** No audio track yet. */
export const NoTracks: Story = {
  args: {
    text: '{title: 空の曲}\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n',
  },
};

/** A setlist is open. */
export const Setlist: Story = {
  args: { isSet: true },
};

/** R on Vo and Gt, then Vo's input: a stereo pair (D6-3c, #303). */
export const ArmAndInput: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    for (const name of ['Voに録音する', 'Gtに録音する']) {
      const r = c.getByRole('button', { name });
      await userEvent.click(r);
      await expect(r).toHaveAttribute('aria-pressed', 'true');
    }
    await userEvent.click(
      await c.findByRole('button', { name: /^Vo\s*入力 1$/ }),
    );
    const select = await c.findByTestId('arrange-track-input');
    await userEvent.selectOptions(select, '1–2');
    await expect(c.getByTestId('arrange-live')).toHaveTextContent(
      'Voは入力の 1–2 チャンネル目をステレオで録ります',
    );
    await expect(
      c.getByRole('button', { name: /^Vo\s*入力 1–2$/ }),
    ).toBeInTheDocument();
  },
};

/** A take is being recorded onto Gt: nothing can be changed. */
export const Recording: Story = {
  args: { recording: true, locked: true, armed: ['gt'] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(
      c.getByRole('button', { name: 'Gtに録音する' }),
    ).toBeDisabled();
    await userEvent.click(
      c.getByRole('button', { name: /^Gt\s*(音声|入力 1)$/ }),
    );
    await expect(c.getByText('録音中は直せません')).toBeInTheDocument();
    await expect(await c.findByTestId('arrange-track-input')).toBeDisabled();
  },
};
