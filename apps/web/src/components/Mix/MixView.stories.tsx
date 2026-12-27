import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fireEvent, userEvent, within } from 'storybook/test';
import { MixView, type MixViewProps } from './MixView';
import { createSongTextStore } from '../../lib/engine/songText';
import { createMemoryStorage } from '../../lib/storage';
import type { RowKey } from '../../lib/arrange';
import type { EngineMeters } from '../../lib/engine/engine';
import type { PartMutes } from '../../lib/engine/session';
import { SAMPLE_FILES, createFakePlugins } from '../../lib/plugins/fakePlugins';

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
  loudness: { shortTerm: -14.2, truePeak: -1.3 },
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

const WITH_INSERTS = `${SONG}{x_insert: fx1 | track:vo | clap:com.example.eq | EQ}
{x_insert: fx2 | track:vo | clap:com.example.comp | Comp | bypass: 1}
{x_insert: fx3 | track:vo | clap:com.example.gone | De-ess}
{x_insert: fx4 | track:rv | clap:com.example.plate | Plate}
{x_insert: fx5 | master | clap:com.example.lim | Limiter}
`;

const INSERT_STATES = {
  'track:vo': [
    { id: 'fx1', state: 'running' as const },
    { id: 'fx2', state: 'bypassed' as const },
    { id: 'fx3', state: 'missing' as const },
  ],
  'return:rv': [{ id: 'fx4', state: 'running' as const }],
  master: [{ id: 'fx5', state: 'running' as const }],
};

/**
 * Inserts (D7-3): chips per strip (bypassed struck through, one this PC
 * lacks flagged), the chosen strip's list on the right, ＋ = the picker.
 */
export const Inserts: Story = {
  args: {
    text: WITH_INSERTS,
    plugins: createFakePlugins({ files: SAMPLE_FILES }),
    insertStates: INSERT_STATES,
    onOpenEditor: async () => {},
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('insert-track:vo-fx3')).toHaveTextContent(
      '⚠ De-ess',
    );
    await expect(c.getByTestId('insert-item-fx3')).toHaveTextContent(
      'この PC にないプラグインです',
    );
    await userEvent.click(
      c.getByRole('button', { name: 'Gt Lにインサートを足す' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    const dialog = await body.findByRole('dialog', {
      name: 'インサートを足す · Gt L',
    });
    await userEvent.click(
      await within(dialog).findByRole('button', { name: /SYNCROOM VST/ }),
    );
    await expect(c.getByTestId('insert-track:gt-fx6')).toHaveTextContent(
      'SYNCROOM VST',
    );
  },
};

/** The picker over the view (the effects found, narrowed by name). */
export const Picker: Story = {
  args: Inserts.args,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(
      c.getByRole('button', { name: 'Voにインサートを足す' }),
    );
    const body = within(canvasElement.ownerDocument.body);
    await expect(
      await body.findByRole('button', { name: /SYNCROOM VST/ }),
    ).toBeVisible();
  },
};

/** A move keeps the insert's line and id: the core takes the new order (#269). */
export const MovingAnInsert: Story = {
  args: Inserts.args,
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const before = c.getAllByTestId(/^insert-item-/);
    await expect(before[0]).toHaveTextContent('EQ');
    await userEvent.click(c.getByRole('button', { name: 'EQを下へ' }));
    const after = c.getAllByTestId(/^insert-item-/);
    await expect(after[1]).toHaveTextContent('EQ');
    await expect(after[1]).toHaveAttribute('data-testid', 'insert-item-fx1');
  },
};

/**
 * 「初期バランスをそろえる」 (D7-4): the engine's measurement (here made
 * up) and the shipped template put the faders as one edit; 元に戻す puts
 * them back.
 */
export const InitialBalance: Story = {
  args: {
    storage: createMemoryStorage(),
    onMeasure: async () => ({
      parts: { Bass: -24, Drums: -16, 'chart:chords': -30 },
      tracks: { vo: -19, gt: -21 },
      errors: [],
    }),
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const band = c.getByRole('region', { name: '初期バランス' });
    await userEvent.click(
      within(band).getByRole('button', { name: '測って適用' }),
    );
    await expect(band).toHaveTextContent(
      '5 個のチャンネルのフェーダーを「バンド標準（4リズム＋歌）」の比率で置きました',
    );
    await expect(
      c.getByRole('slider', { name: 'Voのフェーダー' }),
    ).toHaveAttribute('aria-valuetext', '−1.0 dB');
    await expect(
      within(band).getByRole('button', { name: '元に戻す' }),
    ).toBeVisible();
  },
};
