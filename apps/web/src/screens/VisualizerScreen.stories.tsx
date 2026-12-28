import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { createMemoryStorage, VISUALIZER_KEY } from '../lib/storage';
import {
  createFakeVisualizer,
  type FakeVisualizer,
} from '../lib/visualizer/fakeVisualizer';
import { drawKit } from '../lib/visualizer/drawKit';
import { DEFAULT_LAYOUT, PADS } from '../lib/visualizer/kit';
import { hear, newStage } from '../lib/visualizer/stage';
import type { Pad, Played, Zone } from '../lib/visualizer/visualizer';
import {
  VisualizerScreen,
  type VisualizerScreenProps,
} from './VisualizerScreen';

const hit = (
  pad: Pad,
  zone: Zone,
  velocity: number,
  open?: number,
): Played => ({
  type: 'hit',
  pad,
  zone,
  velocity,
  note: 0,
  ...(open === undefined ? {} : { open }),
});

/** Every shape at once (canvas VizBusy). */
const BUSY: Played[] = [
  hit('kick', 'head', 120),
  hit('snare', 'rim', 104),
  hit('tom1', 'head', 70),
  hit('tom2', 'head', 88),
  hit('tom3', 'head', 12),
  hit('hiHat', 'bow', 90, 0.5),
  hit('crash1', 'bow', 122),
  hit('ride', 'cup', 80),
  hit('splash', 'edge', 90),
  { type: 'hit', note: 47, velocity: 88 },
];

const setup = (
  ports: string[],
  settings: { background?: string; drums?: string } = {},
) => ({
  commands: createFakeVisualizer(ports),
  storage: createMemoryStorage({ [VISUALIZER_KEY]: JSON.stringify(settings) }),
});

const meta = {
  title: 'Screens/VisualizerScreen',
  component: VisualizerScreen,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof VisualizerScreen>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The colour of the picture at a place of the 900 × 640 kit. */
function colorAt(root: HTMLElement, x: number, y: number): number[] {
  const c = root.querySelector('canvas')!;
  const scale = Math.min(c.width / 900, c.height / 640);
  const px = (c.width - 900 * scale) / 2 + x * scale;
  const py = (c.height - 640 * scale) / 2 + y * scale;
  return [
    ...c.getContext('2d')!.getImageData(Math.round(px), Math.round(py), 1, 1)
      .data,
  ].slice(0, 3);
}

/** Plays again and again, to look at. */
function Looping({
  played,
  ...args
}: VisualizerScreenProps & { played: Played[] }) {
  const fake = args.commands as FakeVisualizer;
  useEffect(() => {
    const timer = setInterval(() => fake.play(...played), 700);
    return () => clearInterval(timer);
  }, [fake, played]);
  return <VisualizerScreen {...args} />;
}
const looping =
  (played: Played[]): Story['render'] =>
  (args) => <Looping {...args} played={played} />;

export const Busy: Story = {
  args: setup(['aD5']),
  render: looping(BUSY),
};
export const Green: Story = {
  args: setup(['aD5'], { background: 'green' }),
  render: looping(BUSY),
};
export const Blue: Story = {
  args: setup(['aD5'], { background: 'blue' }),
  render: looping(BUSY),
};
export const Zones: Story = {
  args: setup(['aD5']),
  render: looping([
    hit('kick', 'head', 40),
    hit('snare', 'sideStick', 80),
    hit('hiHat', 'foot', 70, 0),
    hit('ride', 'edge', 100),
    hit('crash1', 'edge', 40),
    hit('crash2', 'bow', 12),
    hit('china', 'bow', 90),
  ]),
};

/** Each hit of every pad, drawn from its first moment to its last. */
export const EveryFrame: Story = {
  args: setup([]),
  play: ({ canvasElement }) => {
    const ctx = canvasElement.querySelector('canvas')!.getContext('2d')!;
    const zones: Zone[] = [
      'head',
      'rim',
      'sideStick',
      'bow',
      'edge',
      'cup',
      'foot',
    ];
    for (const background of ['dark', 'green', 'blue'] as const)
      for (const still of [false, true])
        for (const velocity of [1, 35, 80, 127])
          for (const zone of zones) {
            const stage = newStage();
            for (const pad of PADS) hear(stage, hit(pad, zone, velocity), 0);
            hear(stage, { type: 'pedal', open: 1 }, 0);
            for (let now = 0; now <= 520; now += 13)
              drawKit(ctx, stage, now, {
                width: 60,
                height: 40,
                background,
                still,
                dim: false,
                layout: DEFAULT_LAYOUT,
                names: {} as Record<Pad, string>,
                gauge: ['', '', ''],
              });
          }
  },
};

export const HitLightsItsPad: Story = {
  args: setup(['aD5']),
  play: async ({ args, canvasElement }) => {
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    const dark = [14, 16, 20];
    await waitFor(() => expect(colorAt(canvasElement, 300, 440)).toEqual(dark));
    fake.play(hit('snare', 'head', 120));
    await waitFor(() =>
      expect(colorAt(canvasElement, 300, 440)[0]).toBeGreaterThan(100),
    );
    // No other pad, and it goes out.
    expect(colorAt(canvasElement, 620, 450)).toEqual(dark);
    await waitFor(() => expect(colorAt(canvasElement, 300, 440)).toEqual(dark));
  },
};

export const BarAndChoices: Story = {
  args: { ...setup(['aD5', 'TD-17']), barMs: 300 },
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    const bar = c.getByTestId('visualizer-bar');
    const opacity = () => getComputedStyle(bar).opacity;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    expect(opacity()).toBe('0');
    await userEvent.pointer({
      target: c.getByTestId('visualizer-screen'),
      coords: { x: 50, y: 50 },
    });
    await waitFor(() => expect(opacity()).toBe('1'));
    await userEvent.click(c.getByRole('button', { name: '緑' }));
    await waitFor(() =>
      expect(colorAt(canvasElement, 5, 5)).toEqual([0, 177, 64]),
    );
    await userEvent.selectOptions(c.getByLabelText('楽器'), 'TD-17');
    await waitFor(() => expect(fake.listening).toBe('TD-17'));
    expect(JSON.parse(args.storage!.getItem(VISUALIZER_KEY)!)).toEqual({
      background: 'green',
      drums: 'TD-17',
    });
    await userEvent.click(c.getByLabelText('常に手前'));
    await waitFor(() => expect(fake.onTop).toBe(true));
    fake.play({ type: 'hit', note: 47, velocity: 88 });
    await c.findByText(/ノート 47（強さ 88・1 回）/, {}, { timeout: 2000 });
  },
};

export const NotConnected: Story = {
  args: setup(['nanoKONTROL2']),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByRole('heading', { name: 'MIDI の楽器がつながっていません' });
    await c.findByText('見つかった機器：nanoKONTROL2');
    await userEvent.click(c.getByRole('button', { name: '楽器を選ぶ' }));
    await expect(c.getByLabelText('楽器')).toHaveFocus();
  },
};
