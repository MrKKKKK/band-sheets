import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect } from 'react';
import { expect, fireEvent, userEvent, waitFor, within } from 'storybook/test';
import {
  createMemoryStorage,
  loadVisualizerSettings,
  VISUALIZER_KEY,
} from '../lib/storage';
import {
  createFakeVisualizer,
  type FakeVisualizer,
} from '../lib/visualizer/fakeVisualizer';
import { drawKit } from '../lib/visualizer/drawKit';
import { VISUALIZER_CHANNEL } from '../hooks/useSongKey';
import { createFakeChannels } from '../lib/popout/fakePopout';
import { DEFAULT_LAYOUT, PADS } from '../lib/visualizer/kit';
import { drawLanes } from '../lib/visualizer/drawLanes';
import { drawRoll } from '../lib/visualizer/drawRoll';
import { hear, newStage } from '../lib/visualizer/stage';
import { newRoll, press } from '../lib/visualizer/roll';
import { newTrails, trace } from '../lib/visualizer/trails';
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

const on = (key: number, velocity: number): Played => ({
  type: 'noteOn',
  key,
  velocity,
});
const off = (key: number): Played => ({ type: 'noteOff', key });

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
  settings: {
    background?: string;
    drums?: string;
    view?: string;
    speed?: string;
    keys?: string;
    range?: string;
    chords?: boolean;
  } = {},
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
                mirrored: false,
                names: {} as Record<Pad, string>,
                gauge: ['', '', ''],
              });
            const roll = newRoll();
            const events: Played[] = [
              { type: 'sustain', depth: velocity / 127 },
              on(0, velocity),
              on(61, velocity),
              off(61),
              on(127, velocity),
            ];
            for (const event of events)
              press(roll, { ...event, seq: 1, at: 0 }, 0);
            for (let now = 0; now <= 5200; now += 400)
              for (const range of ['all', 'played'] as const)
                drawRoll(ctx, roll, now, {
                  width: 60,
                  height: 40,
                  background,
                  dim: still,
                  range,
                  damper: '',
                  chord: null,
                  flow: 185,
                });
            const trails = newTrails();
            for (const pad of PADS)
              for (const open of [undefined, 0, 0.5, 1])
                trace(
                  trails,
                  { ...hit(pad, zone, velocity, open), seq: 1, at: 0 },
                  0,
                );
            for (let now = 0; now <= 5200; now += 400)
              drawLanes(ctx, stage, trails, now, {
                width: 60,
                height: 40,
                background,
                dim: still,
                lanes: PADS.filter((pad) => pad !== 'kick'),
                names: {} as Record<Pad, string>,
                flow: 185,
              });
          }
  },
};

/** A beat with every shape, to look at (canvas VizLanes). */
const BEAT: Played[][] = [
  [hit('kick', 'head', 110), hit('crash1', 'bow', 120)],
  [hit('hiHat', 'bow', 60, 0), hit('snare', 'sideStick', 60)],
  [hit('snare', 'rim', 110), hit('hiHat', 'edge', 90, 0)],
  [hit('hiHat', 'edge', 100, 1), hit('kick', 'head', 50)],
  [hit('snare', 'head', 100), hit('hiHat', 'foot', 60, 0)],
  [hit('snare', 'head', 12), hit('ride', 'cup', 90)],
  [hit('tom1', 'head', 90), hit('ride', 'bow', 60)],
  [hit('tom2', 'head', 60), hit('splash', 'bow', 80)],
  [hit('tom3', 'head', 120), hit('kick', 'head', 127)],
  [hit('crash2', 'edge', 110), hit('hiHat', 'bow', 80, 0.5)],
  [{ type: 'hit', note: 47, velocity: 88 }],
];
function Beat(args: VisualizerScreenProps) {
  const fake = args.commands as FakeVisualizer;
  useEffect(() => {
    let i = 0;
    const timer = setInterval(() => fake.play(...BEAT[i++ % BEAT.length]), 250);
    return () => clearInterval(timer);
  }, [fake]);
  return <VisualizerScreen {...args} />;
}
export const Lanes: Story = {
  args: setup(['aD5'], { view: 'lanes' }),
  render: (args) => <Beat {...args} />,
};
export const LanesGreen: Story = {
  args: setup(['aD5'], { view: 'lanes', background: 'green', speed: 'fast' }),
  render: (args) => <Beat {...args} />,
};

export const LanesFlow: Story = {
  args: { ...setup(['aD5']), barMs: 60_000 },
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    await userEvent.pointer({
      target: c.getByTestId('visualizer-screen'),
      coords: { x: 50, y: 50 },
    });
    await waitFor(() =>
      expect(getComputedStyle(c.getByTestId('visualizer-bar')).opacity).toBe(
        '1',
      ),
    );
    await userEvent.click(c.getByRole('button', { name: 'レーン' }));
    await expect(c.getByRole('img', { name: 'ドラムのレーン' })).toBeVisible();
    await userEvent.selectOptions(c.getByLabelText('流れる速さ'), '速い');
    await expect(loadVisualizerSettings(args.storage)).toMatchObject({
      view: 'lanes',
      speed: 'fast',
    });
    /** The highest lit pixel over the line in the snare's lane (the third). */
    const top = () => {
      const canvas = canvasElement.querySelector('canvas')!;
      const x = Math.round((canvas.width * 2.5) / 9);
      const { data } = canvas
        .getContext('2d')!
        .getImageData(x, 0, 1, canvas.height);
      for (let y = 0; y < canvas.height * 0.8; y++)
        if (data[y * 4] > 150 && data[y * 4 + 2] < 150)
          return y / canvas.height;
      return 1;
    };
    await waitFor(() => expect(top()).toBe(1));
    fake.play(hit('snare', 'head', 120));
    // It flows up from the line, and is gone at the top.
    await waitFor(() => expect(top()).toBeLessThan(0.7));
    await waitFor(() => expect(top()).toBeLessThan(0.3), { timeout: 3000 });
    await waitFor(() => expect(top()).toBe(1), { timeout: 3000 });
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
      view: 'kit',
      speed: 'normal',
      background: 'green',
      drums: 'TD-17',
      keys: null,
      range: 'all',
      chords: true,
      degrees: true,
      layouts: {},
    });
    await userEvent.click(c.getByLabelText('常に手前'));
    await waitFor(() => expect(fake.onTop).toBe(true));
    fake.play({ type: 'hit', note: 47, velocity: 88 });
    await c.findByText(/ノート 47（強さ 88・1 回）/, {}, { timeout: 2000 });
  },
};

/** 「パッドを割り当てる」: an unknown note, where on the pad, ignored, undone. */
export const AssignPads: Story = {
  args: setup(['TD-17'], { drums: 'TD-17' }),
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('TD-17'));
    const strange: Played = { type: 'hit', note: 58, velocity: 88 };
    fake.play(strange);
    const open = c.getByRole('button', { name: 'パッドを割り当てる' });
    await waitFor(() => expect(open).toBeEnabled());
    await fireEvent.click(open);
    // The one that came before is shown at once.
    await c.findByText('ノート 58');
    const pad = (name: string) => c.getByRole('button', { name });
    await userEvent.click(pad('タム 3'));
    await userEvent.click(
      await c.findByRole('button', { name: 'リムショット' }),
    );
    await waitFor(() =>
      expect(fake.changes['TD-17']).toEqual([
        { note: 58, pad: 'tom3', zone: 'rim' },
      ]),
    );
    // The panel covers none of the picture.
    const picture = canvasElement.querySelector('canvas')!;
    await expect(picture.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      c.getByTestId('kit-panel').getBoundingClientRect().top + 1,
    );
    // Hit again, it lights its pad.
    const dark = [14, 16, 20];
    await waitFor(() => expect(colorAt(canvasElement, 640, 392)).toEqual(dark));
    fake.play({ ...strange, velocity: 127 });
    await waitFor(() =>
      expect(colorAt(canvasElement, 640, 392)).not.toEqual(dark),
    );

    // A note the kit knows is changed the same way.
    fake.play({
      type: 'hit',
      pad: 'snare',
      zone: 'head',
      note: 38,
      velocity: 9,
    });
    await c.findByText('ノート 38');
    await expect(pad('スネア')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(pad('無視する'));
    await waitFor(() => expect(fake.changes['TD-17']).toHaveLength(2));
    // Nothing comes from it any more; its number brings it back.
    fake.play(strange);
    await c.findByText('ノート 58', { selector: 'strong' });
    await userEvent.click(pad('ノート 38'));
    await expect(pad('無視する')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(pad('スネア'));
    await waitFor(() =>
      expect(fake.changes['TD-17']).toContainEqual({
        note: 38,
        pad: 'snare',
        zone: 'head',
      }),
    );
    await userEvent.click(pad('初めの割り当てに戻す'));
    await waitFor(() => expect(fake.changes['TD-17']).toEqual([]));

    // A neighbour that only shook, and a hit while a button is pressed down,
    // change nothing.
    await new Promise((r) => setTimeout(r, 80));
    fake.play(strange, { type: 'hit', note: 60, velocity: 5 });
    await c.findByText('ノート 58');
    await fireEvent.pointerDown(pad('ライド'));
    fake.play({ type: 'hit', note: 61, velocity: 127 });
    await new Promise((r) => setTimeout(r, 80));
    await fireEvent.pointerUp(pad('ライド'));
    await fireEvent.click(pad('ライド'));
    await waitFor(() =>
      expect(fake.changes['TD-17']).toEqual([
        { note: 58, pad: 'ride', zone: 'bow' },
      ]),
    );

    // The pedal's own note counts, though weaker than the shock before it;
    // a right click holds nothing.
    await fireEvent.pointerDown(pad('ライド'), { button: 2 });
    fake.play(
      { type: 'hit', note: 46, velocity: 90 },
      { type: 'hit', note: 44, velocity: 20, replaces: true },
    );
    await c.findByText('ノート 44');
    await new Promise((r) => setTimeout(r, 80));

    // Not saved: said, and the same note stays.
    fake.play(strange);
    await c.findByText('強さ 88');
    const { setKit } = fake;
    fake.setKit = async () => {
      throw new Error('disk full');
    };
    await userEvent.click(pad('タム 1'));
    await expect(await c.findByRole('alert')).toHaveTextContent('disk full');
    await expect(pad('ライド')).toHaveAttribute('aria-pressed', 'true');
    await expect(c.getByText('強さ 88')).toBeVisible();
    fake.setKit = setKit;

    await userEvent.keyboard('{Escape}');
    await expect(c.queryByTestId('kit-panel')).toBeNull();
    // Unplugged: the panel gives way to the notice.
    await fireEvent.click(open);
    await c.findByTestId('kit-panel');
    fake.ports.length = 0;
    fake.end();
    // The ports are looked at every 2 s.
    await c.findByRole(
      'heading',
      { name: 'MIDI の楽器がつながっていません' },
      { timeout: 5000 },
    );
    await expect(c.queryByTestId('kit-panel')).toBeNull();
  },
};

/** The panel, to look at. */
export const AssignPanel: Story = {
  args: setup(['TD-17'], { drums: 'TD-17' }),
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await fake.setKit('TD-17', [{ note: 22 }, { note: 58, pad: 'snare' }]);
    const open = c.getByRole('button', { name: 'パッドを割り当てる' });
    await waitFor(() => expect(open).toBeEnabled());
    await fireEvent.click(open);
    await waitFor(() => expect(fake.listening).toBe('TD-17'));
    fake.play({ type: 'hit', note: 58, velocity: 88 });
    await c.findByRole('button', { name: 'サイドスティック' });
  },
};

/** 「配置を直す」: a drag, a corner, the keyboard, a hit; kept per instrument. */
export const ChangeLayout: Story = {
  args: setup(['aD5']),
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    const saved = () =>
      loadVisualizerSettings(args.storage).layouts.aD5?.places;
    const open = async () => {
      const edit = c.getByRole('button', { name: '配置を直す' });
      await waitFor(() => expect(edit).toBeEnabled());
      await fireEvent.click(edit);
    };
    /** Drags by that much, in the picture's units. */
    const drag = async (target: Element, dx: number, dy: number) => {
      const box = target.getBoundingClientRect();
      const svg = target.closest('svg')!;
      const scale = svg.getScreenCTM()!.a;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const init = { pointerId: 1, button: 0, bubbles: true };
      // A made-up pointer cannot be captured.
      Element.prototype.setPointerCapture = () => {};
      await fireEvent.pointerDown(target, { ...init, clientX: x, clientY: y });
      await fireEvent.pointerMove(target, {
        ...init,
        clientX: x + dx * scale,
        clientY: y + dy * scale,
      });
      await fireEvent.pointerUp(target, init);
    };

    await open();
    await drag(c.getByRole('button', { name: 'スネア' }), -40, 20);
    await drag(c.getByTestId('layout-corner'), 12, 12);
    await expect(c.getByTestId('layout-size')).toHaveTextContent('120%');
    // Given up: nothing is kept.
    await userEvent.keyboard('{Escape}');
    await expect(c.queryByTestId('layout-editor')).toBeNull();
    await expect(saved()).toBeUndefined();

    await open();
    await drag(c.getByRole('button', { name: 'スネア' }), -40, 20);
    const ride = c.getByRole('button', { name: 'ライド' });
    ride.focus();
    await userEvent.keyboard('{ArrowUp}');
    fake.play(hit('tom3', 'head', 100));
    await waitFor(() =>
      expect(c.getByRole('button', { name: 'タム 3' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    // Chosen by hitting it, it takes the keys, however big it gets.
    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}');
    for (let i = 0; i < 8; i++) await userEvent.keyboard('+');
    await expect(c.getByTestId('layout-size')).toHaveTextContent('148%');
    await expect(c.getByText('ノート 43')).toBeVisible();
    fake.play(hit('china', 'bow', 90));
    await c.findByRole('button', { name: 'チャイナ' });
    await userEvent.click(c.getByRole('button', { name: '完了' }));
    const places = saved()!;
    await expect(places.snare.x).toBeCloseTo(278, 0);
    await expect(places.snare.y).toBeCloseTo(475, 0);
    await expect(places.ride).toEqual({ x: 792, y: 387, r: 86 });
    await expect(places.tom3.x).toBe(630);

    await open();
    await userEvent.click(c.getByRole('button', { name: '⇆ 左右を反転' }));
    await userEvent.click(c.getByRole('button', { name: '完了' }));
    await expect(saved()!.hiHat.x).toBe(720);
  },
};

/** Chords and a melody, with the damper (canvas VizPiano). */
const TUNE: Played[][] = [
  [{ type: 'sustain', depth: 0 }, on(48, 70), on(52, 60), on(55, 60)],
  [on(72, 110)],
  [off(72), on(71, 40)],
  [off(71), off(48), off(52), off(55), { type: 'sustain', depth: 0.6 }],
  [on(60, 100)],
  [off(60), on(64, 80)],
  [off(64), on(66, 80)],
  [off(66), on(67, 120)],
  [on(36, 127), on(43, 90)],
  [off(67), off(36), off(43)],
];
function Tune(args: VisualizerScreenProps) {
  const fake = args.commands as FakeVisualizer;
  useEffect(() => {
    let i = 0;
    const timer = setInterval(() => fake.play(...TUNE[i++ % TUNE.length]), 300);
    return () => clearInterval(timer);
  }, [fake]);
  return <VisualizerScreen {...args} />;
}
export const PianoRoll: Story = {
  args: setup(['UM-ONE'], { view: 'roll', keys: 'UM-ONE' }),
  render: (args) => <Tune {...args} />,
};
export const PianoRollPlayedGreen: Story = {
  args: setup(['UM-ONE'], {
    view: 'roll',
    keys: 'UM-ONE',
    range: 'played',
    background: 'green',
  }),
  render: (args) => <Tune {...args} />,
};

/** The song's key, as the main window sends it. */
function withKey(key: string) {
  const channels = createFakeChannels();
  const main = channels(VISUALIZER_CHANNEL);
  const send = () => main.postMessage({ type: 'key', key });
  main.addEventListener('message', send);
  return channels;
}
/** Holds `keys`, as soon as the keyboard is listened to. */
const chord =
  (...keys: number[]): NonNullable<Story['play']> =>
  async ({ args }) => {
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('UM-ONE'));
    fake.play({ type: 'sustain', depth: 0.6 }, ...keys.map((k) => on(k, 90)));
    // Named, and grown a little.
    await new Promise((done) => setTimeout(done, 1200));
  };
const KEYBOARD = { view: 'roll', keys: 'UM-ONE' };

/** The chord's name, its degree and its bass (canvas VizChord). */
export const ChordName: Story = {
  args: { ...setup(['UM-ONE'], KEYBOARD), channels: withKey('C') },
  play: chord(52, 60, 67, 72),
};
export const ChordNameLong: Story = {
  args: {
    ...setup(['UM-ONE'], { ...KEYBOARD, background: 'green' }),
    channels: withKey('C#m'),
  },
  play: chord(56, 59, 64, 73, 78, 83),
};
export const ChordNameBlackBass: Story = {
  args: setup(['UM-ONE'], { ...KEYBOARD, range: 'played' }),
  play: chord(54, 58, 61, 64),
};
export const ChordNameUnreadable: Story = {
  args: setup(['UM-ONE'], KEYBOARD),
  play: chord(60, 61, 62),
};
export const ChordNameSmall: Story = {
  args: { ...setup(['UM-ONE'], KEYBOARD), channels: withKey('C') },
  render: (args) => (
    <div style={{ width: 480, height: 340, transform: 'scale(1)' }}>
      <VisualizerScreen {...args} />
    </div>
  ),
  play: chord(52, 60, 67),
};

/** 「コード名を出す」 and 「度数を出す」, kept on this PC. */
export const ChordNameChoices: Story = {
  args: {
    ...setup(['UM-ONE'], KEYBOARD),
    channels: withKey('C'),
    barMs: 60_000,
  },
  play: async (context) => {
    const { args, canvasElement } = context;
    const c = within(canvasElement);
    await chord(52, 60, 67)(context);
    /** How many pixels of the degree's place are lit. */
    const lit = (x: number, y: number, w: number, h: number) => {
      const canvas = canvasElement.querySelector('canvas')!;
      const scale = Math.min(canvas.width / 900, canvas.height / 640);
      const [a, b, wide, high] = [x, y, w, h].map((v) => Math.round(v * scale));
      const { data } = canvas.getContext('2d')!.getImageData(a, b, wide, high);
      let n = 0;
      for (let i = 2; i < data.length; i += 4) if (data[i] > 150) n++;
      return n;
    };
    const name = () => lit(34, 40, 90, 40);
    const degree = () => lit(200, 32, 100, 18);
    await waitFor(() => expect(name()).toBeGreaterThan(20));
    await expect(degree()).toBeGreaterThan(10);

    await userEvent.pointer({
      target: c.getByTestId('visualizer-screen'),
      coords: { x: 50, y: 50 },
    });
    await userEvent.click(c.getByLabelText('度数を出す'));
    await waitFor(() => expect(degree()).toBe(0));
    await expect(name()).toBeGreaterThan(20);
    await userEvent.click(c.getByLabelText('コード名を出す'));
    await expect(c.getByLabelText('度数を出す')).toBeDisabled();
    await expect(loadVisualizerSettings(args.storage)).toMatchObject({
      chords: false,
      degrees: false,
    });
    // Only the piano roll has them.
    await userEvent.click(c.getByRole('button', { name: 'レーン' }));
    await expect(c.queryByLabelText('コード名を出す')).toBeNull();
  },
};

export const PianoRollFlows: Story = {
  args: { ...setup(['aD5', 'UM-ONE']), barMs: 60_000 },
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    await userEvent.pointer({
      target: c.getByTestId('visualizer-screen'),
      coords: { x: 50, y: 50 },
    });
    await waitFor(() =>
      expect(getComputedStyle(c.getByTestId('visualizer-bar')).opacity).toBe(
        '1',
      ),
    );
    await userEvent.click(c.getByRole('button', { name: 'ピアノロール' }));
    // No keyboard is chosen for the user; the drums' choice stays.
    await c.findByRole('heading', { name: '鍵盤を選んでください' });
    await waitFor(() => expect(fake.listening).toBeNull());
    await userEvent.selectOptions(c.getByLabelText('楽器'), 'UM-ONE');
    await waitFor(() => expect(fake.listening).toBe('UM-ONE'));
    await waitFor(() => expect(c.queryByRole('heading')).toBeNull());
    await expect(loadVisualizerSettings(args.storage)).toMatchObject({
      view: 'roll',
      keys: 'UM-ONE',
      drums: null,
    });
    await expect(c.queryByRole('button', { name: '配置を直す' })).toBeNull();

    /** From where to where (0 – 1 of the height) middle C's band is. */
    const band = (): [number, number] | null => {
      const canvas = canvasElement.querySelector('canvas')!;
      const x = Math.round((canvas.width * 23.5) / 52);
      const scale = Math.min(canvas.width / 900, canvas.height / 640);
      const line = Math.floor(canvas.height - 108 * scale);
      const { data } = canvas.getContext('2d')!.getImageData(x, 0, 1, line);
      const lit = [];
      for (let y = 0; y < line; y++) if (data[y * 4 + 2] > 150) lit.push(y);
      return lit.length > 0 ? [lit[0] / line, lit.at(-1)! / line] : null;
    };
    await expect(band()).toBeNull();
    fake.play(on(60, 120));
    // It grows from its key while the key is down, then leaves it.
    await waitFor(() => expect(band()?.[0]).toBeLessThan(0.7), {
      timeout: 3000,
    });
    await expect(band()![1]).toBeGreaterThan(0.97);
    fake.play(off(60));
    await waitFor(() => expect(band()![1]).toBeLessThan(0.7), {
      timeout: 3000,
    });

    // Another instrument: a key still down does not stay.
    fake.play(on(60, 120));
    await waitFor(() => expect(band()).not.toBeNull());
    await userEvent.selectOptions(c.getByLabelText('楽器'), 'aD5');
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    await userEvent.selectOptions(c.getByLabelText('楽器'), 'UM-ONE');
    await waitFor(() => expect(fake.listening).toBe('UM-ONE'));
    fake.play(on(60, 120));
    await waitFor(() => expect(band()).not.toBeNull());
    await userEvent.selectOptions(c.getByLabelText('楽器'), '');
    await c.findByRole('heading', { name: '鍵盤を選んでください' });
    await waitFor(() => expect(band()).toBeNull());

    // Back to the drums: their instrument again.
    await userEvent.click(c.getByRole('button', { name: '俯瞰図' }));
    await waitFor(() => expect(fake.listening).toBe('aD5'));
  },
};

/** 「レーンを並べ替える」: a drag, the keyboard, a hit; kept per instrument. */
export const LaneOrder: Story = {
  args: setup(['aD5'], { view: 'lanes' }),
  play: async ({ args, canvasElement }) => {
    const c = within(canvasElement);
    const fake = args.commands as FakeVisualizer;
    await waitFor(() => expect(fake.listening).toBe('aD5'));
    const saved = () => loadVisualizerSettings(args.storage).layouts.aD5?.lanes;
    const lane = (name: string) =>
      c.getByRole('button', { name: new RegExp(`^${name}（`) });
    const open = async () => {
      const edit = c.getByRole('button', { name: 'レーンを並べ替える' });
      await waitFor(() => expect(edit).toBeEnabled());
      await fireEvent.click(edit);
    };
    // A made-up pointer cannot be captured.
    Element.prototype.setPointerCapture = () => {};
    const drag = async (name: string, lanes: number) => {
      const target = lane(name);
      const box = target.getBoundingClientRect();
      const x = box.x + box.width / 2;
      const init = { pointerId: 1, button: 0, bubbles: true };
      await fireEvent.pointerDown(target, { ...init, clientX: x });
      const step = Math.sign(lanes);
      for (let i = step; i !== lanes + step; i += step)
        await fireEvent.pointerMove(target, {
          ...init,
          clientX: x + i * box.width,
        });
      await fireEvent.pointerUp(target, init);
    };

    await open();
    await drag('スプラッシュ', -2);
    await expect(lane('スプラッシュ')).toHaveAccessibleName(
      'スプラッシュ（左から 3 番目）',
    );
    // Given up: nothing is kept.
    await userEvent.keyboard('{Escape}');
    await expect(c.queryByTestId('lane-order-editor')).toBeNull();
    await expect(saved()).toBeUndefined();

    await open();
    await drag('スプラッシュ', -2);
    // The kick has no lane to choose.
    fake.play(hit('ride', 'bow', 90), hit('kick', 'head', 90));
    await waitFor(() =>
      expect(lane('ライド')).toHaveAttribute('aria-pressed', 'true'),
    );
    await userEvent.keyboard('{ArrowLeft}');
    await userEvent.click(c.getByRole('button', { name: '完了' }));
    await expect(saved()).toEqual([
      'hiHat',
      'crash1',
      'splash',
      'snare',
      'tom1',
      'tom2',
      'tom3',
      'ride',
      'crash2',
    ]);

    await open();
    await userEvent.click(c.getByRole('button', { name: '俯瞰図の順に戻す' }));
    await userEvent.click(c.getByRole('button', { name: '完了' }));
    await expect(saved()).toBeUndefined();
  },
};

/** The lanes' frames, to look at. */
export const LaneOrderBand: Story = {
  args: setup(['aD5'], { view: 'lanes' }),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const edit = c.getByRole('button', { name: 'レーンを並べ替える' });
    await waitFor(() => expect(edit).toBeEnabled());
    await fireEvent.click(edit);
    c.getByRole('button', { name: /^スネア/ }).focus();
  },
};

/** The band and the frames, to look at. */
export const LayoutBand: Story = {
  args: setup(['aD5']),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const edit = c.getByRole('button', { name: '配置を直す' });
    await waitFor(() => expect(edit).toBeEnabled());
    await fireEvent.click(edit);
    await userEvent.click(c.getByRole('button', { name: '⇆ 左右を反転' }));
    c.getByRole('button', { name: 'タム 3' }).focus();
  },
};

export const NotConnected: Story = {
  args: setup(['nanoKONTROL2']),
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByRole('heading', { name: 'MIDI の楽器がつながっていません' });
    await c.findByText('見つかった機器：nanoKONTROL2');
    // Nothing to keep a layout for yet.
    await expect(c.getByRole('button', { name: '配置を直す' })).toBeDisabled();
    await userEvent.click(c.getByRole('button', { name: '楽器を選ぶ' }));
    await expect(c.getByLabelText('楽器')).toHaveFocus();
  },
};
