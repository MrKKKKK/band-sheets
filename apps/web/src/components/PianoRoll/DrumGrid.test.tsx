import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useMidiEditor } from '../../hooks/useMidiEditor';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import { createFakeMidiEdit } from '../../lib/engine/fakeMidiEdit';
import {
  createSongTextStore,
  type SongTextStore,
} from '../../lib/engine/songText';
import { ArrangeView } from '../Arrange/ArrangeView';

const FILE = `${'ab'.repeat(32)}.mid`;
const TEXT = `{title: x}
{tempo: 120}
{start_of_verse: A}
[C]a [G]b
{end_of_verse}
{x_track: m1 | aD5 | midi | sound: drums | kit: ad5}
{x_clip: k1 | m1 | ${FILE} | at: A#1 1.1 | bar: 1.1 | in: 0 | len: 3840}
`;
const noop = () => {};
const engine = createFakeEngine({ state: 'running' });

function View({
  commands,
  store,
}: {
  commands: ReturnType<typeof createFakeMidiEdit>;
  store: SongTextStore;
}) {
  const { midiEditor } = useMidiEditor(commands, store, 's1');
  return (
    <ArrangeView
      songText={store}
      engine={engine}
      running
      tick={0}
      playing={false}
      locked={false}
      recording={false}
      armed={[]}
      onArm={noop}
      onSeek={noop}
      mutes={{}}
      onMutes={noop}
      trackMutes={{}}
      onTrackMutes={noop}
      solo={[]}
      onSolo={noop}
      midiEditor={midiEditor}
    />
  );
}

/** A kick, a snare on the second beat, a hi-hat with the kick, a note 47. */
async function setup() {
  const store = createSongTextStore();
  store.set(TEXT);
  store.setEditor((change) => {
    store.set(change(store.get()!));
    return true;
  });
  const commands = createFakeMidiEdit(async () => ({
    notes: [
      [0, 100, 36, 100],
      [0, 100, 46, 90],
      [960, 100, 38, 80],
      [1920, 100, 47, 90],
    ],
  }));
  render(<View commands={commands} store={store} />);
  fireEvent.doubleClick(screen.getByTestId('clip-k1'));
  await screen.findByTestId('hit-0');
  const grid = screen.getByTestId('piano-roll-notes');
  return { store, commands, grid };
}
const live = () => screen.getByTestId('arrange-live').textContent?.trim();
const press = async (el: HTMLElement, key: string, more: object = {}) => {
  await act(async () => {
    fireEvent.keyDown(el, { key, ...more });
  });
};

describe('the drum grid', () => {
  it('goes from place to place, puts a hit in and takes it out', async () => {
    const { grid, commands } = await setup();
    expect(grid).toHaveFocus();
    await press(grid, 'ArrowRight');
    expect(live()).toBe('キック、1 小節 1.25 拍目、なし');
    await press(grid, '2');
    expect(live()).toBe('次に置く叩きの強さ 64');
    await press(grid, 'Enter');
    expect(commands.changes).toEqual([
      {
        op: 'add',
        notes: [{ at: 240, len: 120, key: 36, velocity: 64 }],
      },
    ]);
    expect(live()).toBe('キック、1 小節 1.25 拍目、強さ 64');
    await press(grid, '4');
    expect(commands.changes[1]).toEqual({ op: 'velocity', values: [[4, 127]] });
    await press(grid, 'Enter');
    expect(commands.changes[2]).toEqual({ op: 'remove', ids: [4] });
    // Never out of the clip.
    await press(grid, 'ArrowLeft');
    await press(grid, 'ArrowLeft');
    expect(live()).toBe('キック、1 小節 1 拍目、強さ 100');
  });

  it('opens the hi-hat at a hit', async () => {
    const { grid, commands } = await setup();
    await press(grid, 'ArrowUp', { altKey: true });
    expect(live()).toBe('ここにハイハットの叩きはありません');
    for (let i = 0; i < 6; i++) await press(grid, 'ArrowUp');
    expect(live()).toBe('ハイハット、1 小節 1 拍目、強さ 90、閉');
    await press(grid, 'ArrowUp', { altKey: true });
    expect(commands.changes).toEqual([{ op: 'opening', values: [[1, 0.5]] }]);
    expect(live()).toBe('ハイハット、1 小節 1 拍目、強さ 90、半開き');
    expect(screen.getByTestId('opening-1')).toHaveAttribute('width', '5');
  });

  it('moves the chosen hits by the arrows, onto other pads', async () => {
    const { grid, commands } = await setup();
    // By place: the kick, the hi-hat, the snare.
    for (let i = 0; i < 3; i++) await press(grid, 'Tab');
    expect(live()).toBe('スネア、1 小節 2 拍目、強さ 80');
    await press(grid, 'ArrowDown');
    expect(commands.changes).toEqual([
      { op: 'keys', values: [[2, 36]], ticks: 0 },
    ]);
    expect(live()).toBe('キック、1 小節 2 拍目、強さ 80');
    await press(grid, 'ArrowRight');
    expect(commands.changes[1]).toEqual({
      op: 'move',
      ids: [2],
      ticks: 240,
      keys: 0,
    });
    // Esc lets go of it; the grid stays open, at that place.
    await press(grid, 'Escape');
    expect(live()).toBe('キック、1 小節 2.25 拍目、強さ 80');
    await press(grid, 'ArrowLeft');
    expect(live()).toBe('キック、1 小節 2 拍目、なし');
  });

  it('shows the strengths of the row the keys are in', async () => {
    const { grid } = await setup();
    expect(screen.getByText('強さ（キック）')).toBeInTheDocument();
    expect(screen.getByTestId('strength-0')).toBeInTheDocument();
    expect(screen.queryByTestId('strength-2')).toBeNull();
    await press(grid, 'ArrowUp');
    expect(screen.getByText('強さ（スネア）')).toBeInTheDocument();
    expect(screen.queryByTestId('strength-0')).toBeNull();
  });

  it('puts a hit in with the pointer, along its rows', async () => {
    const { grid, commands } = await setup();
    fireEvent.click(screen.getByRole('button', { name: '描く' }));
    const scale = (800 + 56 - 166) / 3840;
    const s = parseFloat(grid.style.width) / 3840 || scale;
    const rows = screen
      .getAllByTestId(/^drum-row-/)
      .map((r) => r.dataset.testid);
    const y = (id: string) => rows.indexOf(`drum-row-${id}`) * 24 + 12;
    const to = { clientX: 2880 * s + 2, clientY: y('tom1.head') };
    await act(async () => {
      fireEvent.pointerDown(grid, {
        button: 0,
        clientX: 1200 * s + 2,
        clientY: y('snare.head'),
      });
      fireEvent.pointerMove(grid, to);
      fireEvent.pointerUp(grid, to);
    });
    expect(commands.changes).toEqual([
      { op: 'add', notes: [{ at: 2880, len: 120, key: 48, velocity: 100 }] },
    ]);
  });

  it('writes what a note is into the track’s line', async () => {
    const { store } = await setup();
    fireEvent.click(
      screen.getByRole('button', { name: 'ノート 47 を割り当てる…' }),
    );
    const panel = await screen.findByTestId('kit-panel');
    const china = within(panel).getByRole('button', { name: 'チャイナ' });
    await waitFor(() => expect(china).toBeEnabled());
    await act(async () => {
      fireEvent.click(china);
    });
    expect(store.get()).toContain(
      '{x_track: m1 | aD5 | midi | sound: drums | kit: ad5, 47=china.bow}',
    );
    await waitFor(() =>
      expect(screen.queryByTestId('drum-row-note47')).toBeNull(),
    );
    expect(screen.getByTestId('drum-row-china.bow')).toBeInTheDocument();
    // Esc closes the window only.
    await press(panel, 'Escape');
    expect(screen.queryByTestId('kit-panel')).toBeNull();
    expect(screen.getByTestId('piano-roll-notes')).toHaveFocus();
  });

  it('closes the window of another row first, however it was opened', async () => {
    const { grid } = await setup();
    const assign = screen.getByRole('button', {
      name: 'ノート 47 を割り当てる…',
    });
    fireEvent.click(assign);
    expect(await screen.findByTestId('kit-panel')).toHaveFocus();
    await press(grid, 'Tab');
    await press(grid, 'Escape');
    expect(screen.queryByTestId('kit-panel')).toBeNull();
    // The hit is still chosen: let go of next.
    expect(screen.getByTestId('hit-0')).toHaveAttribute('data-chosen');
    await press(grid, 'Escape');
    expect(screen.getByTestId('hit-0')).not.toHaveAttribute('data-chosen');
    fireEvent.click(assign);
    await press(assign, 'Escape');
    expect(screen.queryByTestId('kit-panel')).toBeNull();
    expect(screen.getByTestId('piano-roll')).toBeInTheDocument();
  });

  it('takes a hit between two lines as the nearer one’s', async () => {
    const { grid, commands } = await setup();
    // The snare on the second beat, an 8th's grid later moved by a 16th.
    for (let i = 0; i < 3; i++) await press(grid, 'Tab');
    await press(grid, 'ArrowRight');
    fireEvent.change(screen.getByTestId('piano-roll-grid'), {
      target: { value: '480' },
    });
    await press(grid, 'Escape');
    expect(live()).toBe('スネア、1 小節 2.25 拍目、強さ 80');
    await press(grid, 'Enter');
    expect(commands.changes.at(-1)).toEqual({ op: 'remove', ids: [2] });
  });

  it('puts one hit in for two quick Enters', async () => {
    const { grid, commands } = await setup();
    await press(grid, 'ArrowRight');
    await act(async () => {
      fireEvent.keyDown(grid, { key: 'Enter' });
      fireEvent.keyDown(grid, { key: 'Enter' });
    });
    expect(commands.changes).toHaveLength(1);
  });

  it('shows the clip as a piano roll too', async () => {
    await setup();
    fireEvent.click(screen.getByRole('button', { name: 'ピアノロール' }));
    expect(screen.getByTestId('note-0')).toBeInTheDocument();
    expect(screen.queryByTestId('hit-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ドラムの格子' }));
    expect(screen.getByTestId('hit-0')).toBeInTheDocument();
  });
});
