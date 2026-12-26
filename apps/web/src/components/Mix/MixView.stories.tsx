import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fireEvent, userEvent, within } from 'storybook/test';
import { MixView, type MixViewProps } from './MixView';
import { createSongTextStore } from '../../lib/engine/songText';
import type { RowKey } from '../../lib/arrange';
import type { EngineMeters } from '../../lib/engine/engine';
import type { PartMutes } from '../../lib/engine/session';

/** Two audio tracks, a bass and drums from the score, two returns. */
const SONG = `{title: スラーの確認}
{tempo: 120}
{start_of_verse: A}
[F]--------|[G]--------|
{end_of_verse}
{start_of_part: Bass}
\\section "A"
:1 F2 | G2 |
{end_of_part}
{start_of_part: Drums}
\\instrument percussion
\\section "A"
:4 BD SD BD SD | BD SD BD SD |
{end_of_part}
{x_track: vo | Vo | audio}
{x_track: gt | Gt L | audio}
{x_track: rv | Reverb | return}
{x_track: dl | Delay | return}
{x_mix: track:vo | gain: -3.5 | send: rv -12, dl -18}
{x_mix: track:gt | gain: -6 | pan: L70 | send: rv -20}
{x_mix: part:Bass | gain: -2.5}
{x_mix: track:rv | gain: -12}
{x_mix: master | gain: 0}
`;

const METERS = {
  projects: { workspace: [0.8, 0.75] },
  channels: {
    workspace: {
      track: { vo: [0.6, 0.6], gt: [0.4, 0.2] },
      part: { Bass: [0.7, 0.7], Drums: [0.95, 0.9] },
      return: { rv: [0.1, 0.12], dl: [0.05, 0.04] },
    },
  },
} as unknown as EngineMeters;

function Mix(props: Partial<MixViewProps> & { text?: string; width?: number }) {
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
  const [mutes, setMutes] = useState<PartMutes>({});
  const [trackMutes, setTrackMutes] = useState<PartMutes>({});
  const [returnMutes, setReturnMutes] = useState<PartMutes>({});
  const [masterMute, setMasterMute] = useState(false);
  const [solo, setSolo] = useState<readonly RowKey[]>([]);
  const [selected, setSelected] = useState<string | null>('track:vo');
  return (
    <div style={{ height: 520, width: props.width }}>
      <MixView
        songText={store}
        meters={METERS}
        project="workspace"
        recording={false}
        onPreview={() => {}}
        mutes={mutes}
        onMutes={setMutes}
        trackMutes={trackMutes}
        onTrackMutes={setTrackMutes}
        solo={solo}
        onSolo={setSolo}
        returnMutes={returnMutes}
        onReturnMutes={setReturnMutes}
        masterMute={masterMute}
        onMasterMute={setMasterMute}
        selected={selected}
        onSelect={setSelected}
        {...props}
      />
    </div>
  );
}

const meta = {
  title: 'Workspace/MixView',
  component: Mix,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Mix>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Strips: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const fader = c.getByRole('slider', { name: 'Voのフェーダー' });
    await expect(fader).toHaveAttribute('aria-valuetext', '−3.5 dB');
    fireEvent.keyDown(fader, { key: 'PageUp' });
    fireEvent.keyUp(fader, { key: 'PageUp' });
    await expect(fader).toHaveAttribute('aria-valuetext', '−0.5 dB');
    await expect(c.getByTestId('mix-detail')).toHaveTextContent(
      'フェーダー−0.5 dB',
    );
    await userEvent.click(c.getByRole('button', { name: 'Bassをソロ' }));
    await expect(c.getByRole('button', { name: 'Bassをソロ' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  },
};

/** Below 800 px the channel's details go under the strips. */
export const Narrow: Story = {
  args: { width: 640 },
};

export const NoReturns: Story = {
  args: {
    text: `{title: 空}
{x_track: vo | Vo | audio}
`,
    selected: null,
  },
};

export const Empty: Story = {
  args: { text: '{title: 空}\n' },
};

export const Recording: Story = {
  args: { recording: true },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const fader = c.getByRole('slider', { name: 'Voのフェーダー' });
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    fireEvent.keyUp(fader, { key: 'ArrowUp' });
    await expect(fader).toHaveAttribute('aria-valuetext', '−3.5 dB');
  },
};
