import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fireEvent, userEvent, waitFor, within } from 'storybook/test';
import { ArrangeView, type ArrangeViewProps } from './ArrangeView';
import { createSongTextStore } from '../../lib/engine/songText';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import { createFakeMidiEdit } from '../../lib/engine/fakeMidiEdit';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { useMidiEditor } from '../../hooks/useMidiEditor';
import { useAudioImport } from '../../hooks/useAudioImport';
import {
  createFakeImports,
  FAKE_MIDI,
  type FakeImports,
} from '../../lib/audioImport/fakeImports';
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

const NOTES = `${'12'.repeat(32)}.mid`;
const LATE_MIDI = `${'34'.repeat(32)}.mid`;
const DRUMS = `${'78'.repeat(32)}.mid`;
/** Four bars of the aD5: [16ths from the start, note, strength]. */
const HITS = (
  [
    ...Array.from({ length: 32 }, (_, i): [number, number, number] => [
      i * 2,
      i === 11 ? 26 : 46,
      i % 2 === 0 ? 100 : 60,
    ]),
    ...[0, 6, 10, 16, 26, 32, 42, 48, 58].map(
      (at): [number, number, number] => [at, 36, 110],
    ),
    ...[4, 12, 20, 36, 44, 52].map((at): [number, number, number] => [
      at,
      38,
      at === 20 ? 40 : 115,
    ]),
    [28, 40, 100],
    [60, 48, 90],
    [61, 45, 100],
    [62, 43, 120],
    [0, 49, 120],
    [14, 53, 80],
    [30, 51, 100],
    [38, 47, 90],
  ] as [number, number, number][]
).sort(([a, x], [b, y]) => a - b || x - y);
const BAD_MIDI = `${'56'.repeat(32)}.mid`;
const MIDI = createFakeMidi({
  inputs: ['aD5', 'nanoKONTROL2'],
  mappings: [
    {
      action: 'viewer.next',
      trigger: { kind: 'cc', number: 64, channel: 1 },
      device: 'nanoKONTROL2',
    },
  ],
});

/** Three MIDI tracks (D11), a clip in each state. */
const MIDI_SONG = `${SONG}{x_track: dr | aD5 | midi | sound: drums | kit: ad5}
{x_track: pf | ピアノ | midi}
{x_track: ld | リード | midi | sound: lead}
{x_clip: midi-1 | dr | ${NOTES} | at: Intro#1 1.1 | bar: 1.1 | in: 0 | len: 15360}
{x_clip: midi-2 | dr | ${NOTES} | at: A#1 3.1 | bar: 5.1 | in: 0 | len: 15360 | mute: 1}
{x_clip: midi-3 | pf | ${NOTES} | at: A#1 1.1 | bar: 3.1 | in: 0 | len: 15360}
{x_clip: midi-6 | pf | ${LATE_MIDI} | at: サビ#1 1.1 | bar: 7.1 | in: 0 | len: 15360}
{x_clip: midi-4 | ld | ${NOTES} | at: Intro#1 1.1 | bar: 1.1 | in: 0 | len: 11520}
{x_clip: midi-7 | ld | ${BAD_MIDI} | at: A#1 3.1 | bar: 5.1 | in: 0 | len: 15360}
`;

const nothing = async () => {};

function Arrange({
  files = null,
  ...props
}: Partial<ArrangeViewProps> & {
  text?: string;
  files?: FakeImports | null;
  height?: number;
}) {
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
    e.missingBlobs.add(LATE_MIDI);
    void e.setTrackMidi('song-1', 'dr', 'aD5');
    void e.setTrackMidi('song-1', 'ld', '電子ピアノ（USB MIDI）');
    const notes = e.midiNotes;
    e.midiEdit = createFakeMidiEdit((blob) => e.midiNotes(blob));
    e.midiNotes = async (blob) => {
      if (blob === BAD_MIDI) throw new Error('not MIDI');
      if (blob === DRUMS)
        return {
          notes: HITS.map(([at, key, v]) => [at * 240, 100, key, v] as const),
        };
      return notes(blob);
    };
    return e;
  });
  const imports = useAudioImport({
    commands: files,
    songText: store,
    songId: 'song-1',
    title: 'スラーの確認',
    recording: props.recording ?? false,
    prepare: nothing,
    unnamed: '音声',
  });
  const { midiEditor } = useMidiEditor(engine.midiEdit, store, 'song-1');
  const [mutes, setMutes] = useState<PartMutes>({});
  const [trackMutes, setTrackMutes] = useState<PartMutes>({});
  const [solo, setSolo] = useState<readonly RowKey[]>([]);
  const [armed, setArmed] = useState<readonly string[]>([]);
  return (
    <div
      style={{
        height: props.height ?? 560,
        width: props.isSet ? 600 : undefined,
      }}
    >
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
        imports={imports}
        midi={MIDI}
        midiEditor={midiEditor}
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

/** D11: MIDI tracks with their clips' notes, and the add-track menu. */
export const MidiTracks: Story = {
  args: { text: MIDI_SONG },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('notes-midi-1');
    await expect(
      await c.findByText('入力：つながっていません'),
    ).toBeInTheDocument();
    await userEvent.click(c.getByRole('button', { name: /^aD5\s*MIDI/ }));
    await expect(c.getByLabelText('入力の機器')).toHaveValue('aD5');
    await userEvent.click(c.getByTestId('arrange-add-track'));
    // Over the timeline, not under it.
    const add = c.getByRole('button', { name: /^MIDI のトラック/ });
    const r = add.getBoundingClientRect();
    await expect(
      add.contains(
        document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
      ),
    ).toBe(true);
  },
};

/** D11: recording on the drums, whose playing sounds in ICE too. */
export const MidiRecording: Story = {
  args: {
    text: MIDI_SONG,
    recording: true,
    locked: true,
    armed: ['dr'],
    tick: 24 * 960,
    liveMidi: {
      start: 16 * 960,
      notes: new Map([
        [
          'dr',
          Array.from(
            { length: 24 },
            (_, i) => [i * 320, 60, [36, 42, 38, 42][i % 4], 90] as const,
          ),
        ],
      ]),
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('live-dr')).toHaveTextContent('● 録音中');
    await userEvent.click(c.getByRole('button', { name: /^aD5\s*MIDI/ }));
    await expect(
      c.getByRole('switch', { name: '弾いた音を ICE で鳴らす' }),
    ).toBeDisabled();
  },
};

/** D11: 重ね録り on, and what the last recording did. */
export const Overdub: Story = {
  args: {
    text: MIDI_SONG,
    overdub: true,
    onOverdub: () => {},
    taken: {
      before: '',
      after: MIDI_SONG,
      tracks: [],
      muted: [],
      added: [{ clip: 'midi-3', notes: 38 }],
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('arrange-taken')).toHaveTextContent(
      'midi-3 に 38 個の音符を足しました',
    );
    await expect(c.getByRole('button', { name: '重ね録り' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  },
};

const LAP = '| at: A#1 1.1 | bar: 3.1 | in: 0 | len: 15360 | pass:';
const LOOP_SONG = MIDI_SONG.replace(
  /\{x_clip: midi-3 .*\n/,
  `{x_clip: midi-8 | pf | ${NOTES} ${LAP} 1 | mute: 1}
{x_clip: midi-9 | pf | ${NOTES} ${LAP} 2 | mute: 1}
{x_clip: midi-10 | pf | ${NOTES} ${LAP} 3}
`,
);
const LOOP = { start: 2 * 3840, end: 6 * 3840 };

/** D11: recording over the loop, in its third pass. */
export const LoopRecording: Story = {
  args: {
    text: MIDI_SONG,
    recording: true,
    armed: ['dr'],
    loop: LOOP,
    loopPass: 3,
    onOverdub: () => {},
    tick: LOOP.start + 9600,
    liveMidi: {
      start: LOOP.start,
      loop: { lap: 15360, overdub: false },
      notes: new Map([
        [
          'dr',
          Array.from(
            { length: 20 },
            (_, i): [number, number, number, number] => [
              i * 480,
              60,
              [36, 46, 38, 46][i % 4],
              90,
            ],
          ),
        ],
      ]),
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByTestId('live-dr')).toHaveTextContent('ループ 3 周目');
  },
};

/** D11: … and stopped: its passes, one of them heard. */
export const LoopTakes: Story = {
  args: {
    text: LOOP_SONG,
    loop: LOOP,
    onOverdub: () => {},
    taken: {
      before: '',
      after: LOOP_SONG,
      tracks: ['ピアノ'],
      muted: [],
      added: [],
      loop: { passes: 3, overdub: false },
    },
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId('takes-midi-10'));
    await expect(c.getByRole('dialog')).toHaveTextContent(
      '1 周目消音2 周目消音3 周目鳴っている',
    );
  },
};

/** D11: a MIDI clip in the inspector. */
export const MidiClip: Story = {
  args: { text: MIDI_SONG },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('notes-midi-3');
    await userEvent.click(c.getByTestId('clip-midi-3'));
    await expect(c.getByText('4 小節')).toBeInTheDocument();
  },
};

/** D11: the clip in the piano roll, a chord of it chosen. */
export const PianoRoll: Story = {
  args: { text: MIDI_SONG, height: 760 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('notes-midi-3');
    await userEvent.dblClick(c.getByTestId('clip-midi-3'));
    await c.findByTestId('note-4');
    await expect(c.getByTestId('piano-roll-notes')).toHaveFocus();
    await userEvent.keyboard('{Tab}{Tab}{ArrowUp}{Shift>}{ArrowRight}{/Shift}');
    await expect(c.getByTestId('arrange-live')).toHaveTextContent(
      '音符 1 個の長さを変えました',
    );
    // Drawn by hand: a note on the grid, and the strengths under it.
    await userEvent.click(c.getByRole('button', { name: '描く' }));
    const put = (el: HTMLElement, ...at: [number, number][]) => {
      const box = el.getBoundingClientRect();
      // Only a real pointer can be captured.
      el.setPointerCapture = () => {};
      const fire = (type: string, [x, y]: [number, number]) =>
        el.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            button: 0,
            clientX: box.left + x,
            clientY: box.top + y,
          }),
        );
      fire('pointerdown', at[0]);
      for (const p of at) fire('pointermove', p);
      fire('pointerup', at.at(-1)!);
    };
    const roll = c.getByTestId('piano-roll-notes');
    // C5, a quarter of the way into the clip.
    const w = roll.clientWidth;
    put(roll, [w / 4 + 1, 55 * 13 + 4], [w / 4 + 60, 55 * 13 + 4]);
    await c.findByTestId('note-64');
    put(
      c.getByTestId('piano-roll-strengths'),
      [w / 4 + 2, 10],
      [w / 4 + 2, 60],
    );
  },
};

/** D11: 「クオンタイズ」, for the notes that are chosen. */
export const PianoRollQuantize: Story = {
  args: { text: MIDI_SONG, height: 760 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.dblClick(await c.findByTestId('clip-midi-3'));
    await c.findByTestId('note-0');
    await userEvent.keyboard('{Tab}');
    await userEvent.click(c.getByRole('button', { name: 'クオンタイズ ▾' }));
    await expect(
      c.getByRole('dialog', { name: 'クオンタイズ（選んだ 1 個）' }),
    ).toBeVisible();
  },
};

/** The piano roll over the whole view. */
export const PianoRollExpanded: Story = {
  args: { text: MIDI_SONG, height: 760 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(await c.findByTestId('clip-midi-4'));
    await userEvent.click(c.getByTestId('arrange-open-roll'));
    await c.findByTestId('note-0');
    await userEvent.click(c.getByRole('button', { name: '⤢ 広げる' }));
    await expect(c.queryByTestId('arrange-ruler')).not.toBeVisible();
  },
};

const DRUM_SONG = MIDI_SONG.replace(
  `midi-1 | dr | ${NOTES}`,
  `midi-1 | dr | ${DRUMS}`,
);

/** D11: a drum track's clip in the drum grid, one hi-hat half open. */
export const DrumGrid: Story = {
  args: { text: DRUM_SONG, height: 960 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.dblClick(await c.findByTestId('clip-midi-1'));
    await c.findByTestId('hit-0');
    const grid = c.getByTestId('piano-roll-notes');
    await expect(grid).toHaveFocus();
    const live = c.getByTestId('arrange-live');
    // A new kick on the second 16th, soft.
    await userEvent.keyboard('{ArrowRight}2{Enter}');
    await waitFor(() =>
      expect(live).toHaveTextContent('キック、1 小節 1.25 拍目、強さ 64'),
    );
    // Up to the hi-hat's row: past the snare's and the toms'.
    await userEvent.keyboard('{ArrowUp>6/}{ArrowRight}');
    await expect(live).toHaveTextContent(
      'ハイハット、1 小節 1.5 拍目、強さ 60、閉',
    );
    await userEvent.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() => expect(live).toHaveTextContent('、半開き'));
  },
};

/** D11: … and the window that says which pad a note is. */
export const DrumGridAssign: Story = {
  args: { text: DRUM_SONG, height: 960 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.dblClick(await c.findByTestId('clip-midi-1'));
    await userEvent.click(
      await c.findByRole('button', { name: 'ノート 47 を割り当てる…' }),
    );
    const panel = within(await c.findByTestId('kit-panel'));
    await userEvent.click(panel.getByRole('button', { name: 'チャイナ' }));
    await waitFor(() =>
      expect(c.queryByTestId('drum-row-note47')).not.toBeInTheDocument(),
    );
    await expect(c.getByTestId('drum-row-china.bow')).toBeVisible();
    await expect(
      panel.getByRole('button', { name: 'チャイナ' }),
    ).toHaveAttribute('aria-pressed', 'true');
  },
};

/** D14: split at the playhead; the right side is chosen. */
export const ClipSplit: Story = {
  args: { tick: 4 * 3840 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId('clip-take-3'));
    await userEvent.keyboard('s');
    await expect(await c.findByTestId('clip-take-3-s2')).toHaveFocus();
    await expect(c.getByTestId('arrange-undo')).toHaveTextContent(
      'take-3 を 5 小節目で 2 つに分けました',
    );
    await expect(c.getByTestId('seam-take-3-s2')).toBeVisible();
  },
};

/** D14: Ctrl held over a clip, with Alt between the beats. */
export const ClipCutMark: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const clip = c.getByTestId('clip-stem');
    const r = clip.getBoundingClientRect();
    fireEvent.pointerMove(clip, {
      clientX: r.left + 127,
      clientY: r.top + 10,
      ctrlKey: true,
      altKey: true,
    });
    await expect(await c.findByTestId('clip-cut')).toHaveTextContent('拍後ろ');
  },
};

/** D14: a clip off the beat, and another dragged with Alt held. */
export const ClipOffBeat: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const clip = c.getByTestId('clip-take-3');
    await userEvent.click(clip);
    for (let i = 0; i < 10; i++)
      await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}');
    await expect(c.getByRole('complementary')).toHaveTextContent('＋ 0.5 拍');
    const other = c.getByTestId('clip-stem');
    const r = other.getBoundingClientRect();
    const at = { clientX: r.left + 30, clientY: r.top + 20 };
    const user = userEvent.setup();
    await user.keyboard('{Alt>}');
    await user.pointer([
      { keys: '[MouseLeft>]', target: other, coords: at },
      { target: other, coords: { ...at, clientX: at.clientX + 100 } },
    ]);
    await expect(await c.findByTestId('clip-place')).toBeVisible();
  },
};

/** D14: the clip's own menu. */
export const ClipContextMenu: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const clip = c.getByTestId('clip-take-3');
    const r = clip.getBoundingClientRect();
    fireEvent.contextMenu(clip, {
      button: 2,
      clientX: r.left + 100,
      clientY: r.top + 20,
    });
    await expect(
      await c.findByRole('menu', { name: 'take-3 のメニュー' }),
    ).toBeVisible();
  },
};

const audio = (
  id: string,
  track: string,
  bar: number,
  bars: number,
  more = '',
) =>
  `{x_clip: ${id} | ${track} | ${VOCAL} | bar: ${bar}.1 | in: 0 | len: ${bars * 96000} | rate: 48000${more}}`;
/** Fades, the kinds of overlaps, and a clip played backwards, a row each. */
const FADES = `${SONG.slice(0, SONG.indexOf('{x_track'))}${[
  ['line', 'まっすぐ'],
  ['fast', 'すばやく'],
  ['auto', '自動'],
  ['hand', '手で'],
  ['none', '切'],
  ['in', '中に入る'],
  ['many', '3 つ'],
]
  .map(([id, name]) => `{x_track: ${id} | ${name} | audio}`)
  .join('\n')}
${[
  audio('take-1', 'line', 1, 6, ' | fadein: 96000 | fadeout: 120000'),
  audio('take-2', 'line', 8, 1),
  audio('take-3', 'fast', 1, 5, ' | fadein: 96000 fast | fadeout: 96000 slow'),
  audio('turned', 'fast', 7, 4, ' | fadein: 48000 | reverse: 1'),
  audio('a-1', 'auto', 1, 6),
  audio('a-2', 'auto', 4, 7),
  audio('h-1', 'hand', 1, 6),
  audio('h-2', 'hand', 4, 7, ' | fadein: 192000'),
  audio('n-1', 'none', 1, 6, ' | fadeout: 0'),
  audio('n-2', 'none', 4, 7, ' | fadein: 0'),
  audio('i-1', 'in', 1, 9),
  audio('punch', 'in', 4, 3),
  audio('m-1', 'many', 1, 6),
  audio('m-2', 'many', 3, 6),
  audio('m-3', 'many', 5, 6),
].join('\n')}
`;

/** D14: fades and overlaps in each state; the one behind is chosen by its tag. */
export const ClipFades: Story = {
  args: { text: FADES, height: 640 },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId('behind-h-1'));
    await expect(c.getByTestId('clip-h-1')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await userEvent.click(c.getByTestId('behind-h-2'));
    await expect(c.getByTestId('clip-h-2')).toHaveFocus();
    await expect(c.getByTestId('overlap-n-1-n-2')).toHaveTextContent(
      'フェードなし',
    );
    await expect(c.getByTestId('fade-field-out')).toBeVisible();
  },
};

/** D14: a fade set by the keyboard from its ◆. */
export const ClipFadeKeys: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByTestId('clip-take-3'));
    await userEvent.keyboard('f');
    for (let i = 0; i < 12; i++)
      await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    await userEvent.keyboard('c');
    await expect(c.getByTestId('fade-in-take-3')).toHaveFocus();
    await expect(c.getByTestId('fade-in-take-3')).toHaveAttribute(
      'aria-valuetext',
      '1200 ms、すばやく',
    );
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

// --- Audio files (D12, #334) -------------------------------------------------

/** The middle of a row's lane, `bars` from the song's start (12 px a quarter). */
function over(root: HTMLElement, row: string, bars: number) {
  const lane = root.querySelector(`[data-track-id="${row}"]`)!;
  const r = lane.getBoundingClientRect();
  const ratio = window.devicePixelRatio;
  return {
    x: (r.left + bars * 48) * ratio,
    y: (r.top + r.height / 2) * ratio,
  };
}
const STEMS = ['vocal.wav', 'bass.wav', 'drums.mp3', 'guitar.flac'];
const LONG = { frames: 480000 };

const hoverFiles = createFakeImports();
export const ImportOver: Story = {
  args: { files: hoverFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    hoverFiles.drag(['vocal.wav'], over(canvasElement, 'vo', 5.8));
    await expect(await c.findByTestId('import-mark')).toHaveTextContent(
      'vocal.wav · Vo の 7 小節目の頭',
    );
  },
};

const altFiles = createFakeImports();
export const ImportOverAlt: Story = {
  args: { files: altFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    altFiles.drag(['vocal.wav'], {
      ...over(canvasElement, 'vo', 5.5),
      alt: true,
    });
    await expect(await c.findByTestId('import-mark')).toHaveTextContent(
      'Vo の 6 小節 3 拍目（Alt：拍）',
    );
  },
};

const manyFiles = createFakeImports();
export const ImportOverMany: Story = {
  args: { files: manyFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    manyFiles.drag(STEMS, over(canvasElement, 'vo', 5));
    await expect(await c.findAllByTestId('import-new-track')).toHaveLength(4);
  },
};

const refusedFiles = createFakeImports();
export const ImportRefused: Story = {
  args: { files: refusedFiles, recording: true, locked: true },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    refusedFiles.drag(['vocal.wav'], over(canvasElement, 'vo', 5));
    await expect(await c.findByTestId('import-tag')).toHaveTextContent(
      '録音中は読み込めません',
    );
    await expect(c.queryByTestId('import-mark')).toBeNull();
  },
};

const loadingFiles = createFakeImports({ 'bass.wav': LONG }, { auto: false });
export const ImportLoading: Story = {
  args: { files: loadingFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    loadingFiles.drop(STEMS, over(canvasElement, 'vo', 1));
    await c.findByTestId('import-file-bass.wav');
    loadingFiles.finish('bass.wav');
    loadingFiles.progress('drums.mp3', 0.62);
    await expect(
      await c.findByText('読み終わり · ほかを待っています'),
    ).toBeVisible();
    await expect(await c.findByText('読み込み中 62%')).toBeVisible();
  },
};

const partialFiles = createFakeImports({
  'vocal.wav': { ...LONG, sourceChannels: 4 },
  'bass.wav': LONG,
  'drums.mp3': { ...LONG, damage: { shiftedAt: 133.2 } },
  'guitar.flac': { failed: 'unsupported' },
});
export const ImportPartial: Story = {
  args: { files: partialFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    partialFiles.drop(STEMS, over(canvasElement, 'vo', 1));
    await expect(await c.findByTestId('import-results')).toHaveTextContent(
      '2:13 の所が抜けています',
    );
    await expect(c.getByTestId('import-band')).toHaveTextContent(
      '2 つ読み込みました · 知らせが 1 つ · 返事待ち 1 · 置けなかった 1',
    );
  },
};

const midiFiles = createFakeImports({ 'groove.mid': { midi: FAKE_MIDI } });
export const ImportMidi: Story = {
  args: { files: midiFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    // Over an audio track: new ones all the same.
    midiFiles.drag(['groove.mid'], over(canvasElement, 'vo', 1));
    await expect(await c.findByTestId('import-new-track')).toBeVisible();
    midiFiles.drop(['groove.mid'], over(canvasElement, 'vo', 1));
    const results = await c.findByTestId('import-results');
    await expect(results).toHaveTextContent(
      '中の 3 つのトラック（Drums・Bass・groove 3）を、MIDI のトラック 3 本にしました。',
    );
    await expect(c.getByTestId('import-band')).toHaveTextContent(
      '1 つ読み込みました · 知らせが 1 つ',
    );
    const seconds = within(results).getByRole('button', { name: '秒のまま' });
    await userEvent.click(seconds);
    await expect(seconds).toHaveAttribute('aria-pressed', 'true');
    await expect(results).toHaveTextContent('秒のまま置いています');
  },
};

const wideMidi = createFakeImports({
  'full_song.mid': {
    midi: {
      ...FAKE_MIDI,
      tracks: Array.from({ length: 25 }, () => FAKE_MIDI.tracks[1]),
    },
  },
});
export const ImportMidiRefused: Story = {
  args: { files: wideMidi },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    wideMidi.drag(['full_song.mid'], over(canvasElement, 'vo', 5));
    await expect(await c.findByTestId('import-tag')).toHaveTextContent(
      '25 本要ります',
    );
  },
};

const heavyFiles = createFakeImports();
export const ImportMemoryFull: Story = {
  args: { files: heavyFiles },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await c.findByTestId('arrange-import');
    const GB = 2 ** 30;
    heavyFiles.nextOver = { over: 0.7 * GB, needs: 1.6 * GB, limit: 2 * GB };
    heavyFiles.drop(STEMS, over(canvasElement, 'vo', 1));
    await userEvent.click(await c.findByRole('button', { name: '詳しく' }));
    await expect(c.getByTestId('import-memory')).toHaveTextContent(
      '今の曲 1.1 GB ＋ 読み込むもの 1.6 GB ＝ 2.7 GB ／ 上限 2.0 GB',
    );
  },
};

const emptyFiles = createFakeImports();
export const ImportEmpty: Story = {
  args: {
    files: emptyFiles,
    text: SONG.split('\n')
      .filter((l) => !l.startsWith('{x_'))
      .join('\n'),
  },
  play: async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByTestId('import-empty'),
    ).toBeVisible();
  },
};
