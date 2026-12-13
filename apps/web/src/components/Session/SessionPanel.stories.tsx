import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import type { PartMutes } from '../../lib/engine/session';
import type { EnginePart } from '../../lib/engine/songParts';
import { SessionPanel } from './SessionPanel';

const part = (
  id: string,
  instrument: EnginePart['instrument'],
  source: EnginePart['source'] = 'part',
): EnginePart => ({ id, source, name: id, instrument, notes: [] });

const PARTS = [
  part('ドラム', 'drums'),
  part('ベース', 'bass'),
  part('ギター', 'chords'),
  part('キーボード', 'chords'),
  part('ボーカル', 'lead'),
];

function Panel({
  parts = PARTS,
  initial = {},
  skipped = 0,
  disabled = false,
}: {
  parts?: EnginePart[] | null;
  initial?: PartMutes;
  skipped?: number;
  disabled?: boolean;
}) {
  const [mutes, setMutes] = useState<PartMutes>(initial);
  const [click, setClick] = useState(false);
  const [mine, setMine] = useState<string | null>('ギター');
  const [speed, setSpeed] = useState(100);
  const [live, setLive] = useState('');
  return (
    <div style={{ width: 280, height: 640, display: 'flex' }}>
      <SessionPanel
        parts={parts}
        skipped={skipped}
        mutes={mutes}
        onMutes={setMutes}
        click={click}
        onClick={setClick}
        mine={mine}
        onMine={setMine}
        speed={speed}
        onSpeed={setSpeed}
        disabled={disabled}
        live={live}
        onSay={setLive}
      />
    </div>
  );
}

const meta = {
  title: 'Desktop/Session/SessionPanel',
  component: Panel,
} satisfies Meta<typeof Panel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The canvas SessionStudio's panel: ギター muted as 自分のパートを抜く. */
export const Default: Story = {
  args: { initial: { ギター: true } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(
      c.getByRole('button', { name: '自分のパートを抜く' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(c.getByRole('button', { name: 'リズム隊だけ' }));
    await expect(c.getByTestId('session-part-5')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(c.getByTestId('session-live')).toHaveTextContent(
      'シーン「リズム隊だけ」にしました',
    );
  },
};

/** A song with no part the engine can play yet. */
export const NoParts: Story = {
  args: { parts: [] },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByText('鳴らせるパートがまだありません')).toBeVisible();
    await expect(c.getByRole('button', { name: '全部' })).toBeDisabled();
  },
};

/** Parts the engine could not read somewhere. */
export const Skipped: Story = {
  args: { skipped: 2 },
};
