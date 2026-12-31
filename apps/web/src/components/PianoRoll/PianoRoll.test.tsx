import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useMidiEditor } from '../../hooks/useMidiEditor';
import { createFakeMidiEdit } from '../../lib/engine/fakeMidiEdit';
import type { MidiEditCommands } from '../../lib/engine/midiEdit';
import {
  createSongTextStore,
  type SongTextStore,
} from '../../lib/engine/songText';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import { yOfKey } from '../../lib/pianoRoll';
import { ArrangeView } from '../Arrange/ArrangeView';

const FILE = `${'ab'.repeat(32)}.mid`;
const TEXT = `{title: x}
{tempo: 120}
{start_of_verse: A}
[C]a [G]b
{end_of_verse}
{x_track: m1 | ピアノ | midi}
{x_clip: k1 | m1 | ${FILE} | at: A#1 1.1 | bar: 1.1 | in: 0 | len: 3840}
`;
const noop = () => {};
const engine = createFakeEngine({ state: 'running' });

function View({
  commands,
  store,
  recording = false,
  onSeek = noop,
}: {
  commands: MidiEditCommands;
  store: SongTextStore;
  recording?: boolean;
  onSeek?: (tick: number) => void;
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
      recording={recording}
      armed={[]}
      onArm={noop}
      onSeek={onSeek}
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

/** Two notes: C4 on the first beat, E4 on the second. 800 px = the clip. */
async function setup(over: { onSeek?: (tick: number) => void } = {}) {
  const store = createSongTextStore();
  store.set(TEXT);
  store.setEditor((change) => {
    store.set(change(store.get()!));
    return true;
  });
  const commands = createFakeMidiEdit(async () => ({
    notes: [
      [0, 480, 60, 100],
      [960, 480, 64, 80],
    ],
  }));
  const view = render(<View commands={commands} store={store} {...over} />);
  const props = { commands, store, ...over };
  fireEvent.doubleClick(screen.getByTestId('clip-k1'));
  await screen.findByTestId('note-0');
  const roll = screen.getByTestId('piano-roll-notes');
  return { ...props, view, roll };
}

const S = 800 / 3840;
const at = (tick: number, key: number) => ({
  clientX: tick * S,
  clientY: yOfKey(key) + 6,
});
const live = () => screen.getByTestId('arrange-live').textContent?.trim();
async function drag(
  el: HTMLElement,
  from: object,
  to: object,
  more: object = {},
) {
  await act(async () => {
    fireEvent.pointerDown(el, { button: 0, ...from, ...more });
    fireEvent.pointerMove(el, { ...to, ...more });
    fireEvent.pointerUp(el, { ...to, ...more });
  });
}

describe('PianoRoll', () => {
  it('goes from note to note and changes the chosen one by the keys', async () => {
    const { roll, commands } = await setup();
    expect(roll).toHaveFocus();
    fireEvent.keyDown(roll, { key: 'Tab' });
    expect(live()).toBe('C4、1 小節 1 拍目、強さ 100');
    fireEvent.keyDown(roll, { key: 'Tab' });
    expect(live()).toBe('E4、1 小節 2 拍目、強さ 80');
    // Past the last note Tab leaves.
    expect(fireEvent.keyDown(roll, { key: 'Tab' })).toBe(true);
    fireEvent.keyDown(roll, { key: 'ArrowRight' });
    await waitFor(() => expect(commands.changes).toHaveLength(1));
    expect(commands.changes[0]).toEqual({
      op: 'move',
      ids: [1],
      ticks: 240,
      keys: 0,
    });
    fireEvent.keyDown(roll, { key: 'd', ctrlKey: true });
    await waitFor(() => expect(live()).toBe('音符を 1 個複製しました'));
    expect(commands.changes[1]).toMatchObject({ op: 'duplicate', ticks: 480 });
    fireEvent.keyDown(roll, { key: 'a', ctrlKey: true });
    expect(live()).toBe('3 個を選択中');
    fireEvent.keyDown(roll, { key: 'Delete' });
    await waitFor(() => expect(live()).toBe('音符を 3 個消しました'));
    fireEvent.click(screen.getByRole('button', { name: '元に戻す' }));
    await waitFor(() => expect(live()).toBe('元に戻しました'));
    expect(screen.getByTestId('note-0')).toBeInTheDocument();
  });

  it('moves, stretches, frames, draws and erases by the mouse, an edit each', async () => {
    const { roll, commands } = await setup();
    const last = () => commands.changes.at(-1);
    await drag(roll, at(240, 60), at(240 + 490, 62));
    expect(last()).toEqual({ op: 'move', ids: [0], ticks: 480, keys: 2 });
    // A click only chooses.
    await drag(roll, at(1200, 64), at(1200, 64));
    expect(commands.changes).toHaveLength(1);
    // By its end; Alt goes off the grid.
    await drag(roll, at(1430, 64), at(1430 + 100, 64), { altKey: true });
    expect(last()).toMatchObject({ op: 'stretch', ids: [1], start: 0 });
    expect((last() as { end: number }).end).toBeGreaterThan(90);
    expect((last() as { end: number }).end).toBeLessThan(110);
    // From an empty place: a frame over both.
    await drag(roll, at(100, 70), at(3000, 55));
    expect(live()).toBe('2 個を選択中');
    expect(commands.changes).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: '描く' }));
    await drag(roll, at(1950, 72), at(2500, 72));
    expect(last()).toEqual({
      op: 'add',
      notes: [{ at: 1920, len: 720, key: 72, velocity: 100 }],
    });
    await screen.findByTestId('note-2');
    // No longer than the clip.
    await drag(roll, at(3800, 72), at(3900, 72));
    expect(last()).toMatchObject({ notes: [{ at: 3600, len: 240 }] });
    fireEvent.click(screen.getByRole('button', { name: '消す' }));
    await drag(roll, at(1800, 72), at(2900, 72));
    expect(last()).toEqual({ op: 'remove', ids: [2] });
  });

  it('quantizes the chosen notes, or all, from its window and by Q', async () => {
    const { roll, commands } = await setup();
    const last = () => commands.changes.at(-1);
    fireEvent.click(screen.getByRole('button', { name: 'クオンタイズ ▾' }));
    const all = screen.getByRole('dialog', {
      name: 'クオンタイズ（クリップ全部）',
    });
    fireEvent.click(within(all).getByRole('button', { name: '8 分' }));
    fireEvent.change(screen.getByTestId('quantize-strength'), {
      target: { value: '80' },
    });
    fireEvent.change(screen.getByTestId('quantize-swing'), {
      target: { value: '54' },
    });
    // Esc closes the window only.
    fireEvent.keyDown(all, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(roll).toHaveFocus();
    expect(commands.changes).toEqual([]);

    // The notes are on their lines already.
    const wanted = { op: 'quantize', grid: 480, strength: 80, swing: 54 };
    fireEvent.keyDown(roll, { key: 'q' });
    await waitFor(() => expect(live()).toBe('何も変わりませんでした'));
    expect(last()).toEqual({ ...wanted, ids: [], bars: [0] });
    // One moved off them, and chosen.
    await drag(roll, at(1200, 64), at(1300, 64), { altKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'クオンタイズ ▾' }));
    screen.getByRole('dialog', { name: 'クオンタイズ（選んだ 1 個）' });
    fireEvent.click(screen.getByRole('button', { name: 'かける（Q）' }));
    await waitFor(() => expect(live()).toBe('音符 1 個をクオンタイズしました'));
    expect(last()).toMatchObject({ ...wanted, ids: [1] });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('draws the strengths', async () => {
    const { commands } = await setup();
    const lane = screen.getByTestId('piano-roll-strengths');
    await drag(
      lane,
      { clientX: 0, clientY: 6 },
      { clientX: 960 * S, clientY: 84 },
    );
    expect(commands.changes).toEqual([
      {
        op: 'velocity',
        values: [
          [0, 127],
          [1, 1],
        ],
      },
    ]);
  });

  it('gives a drag up with Esc, then saves and closes with it', async () => {
    const { roll, commands, store } = await setup();
    fireEvent.pointerDown(roll, { button: 0, ...at(240, 60) });
    fireEvent.pointerMove(roll, at(1200, 60));
    fireEvent.keyDown(roll, { key: 'Escape' });
    fireEvent.pointerUp(roll, at(1200, 60));
    expect(commands.changes).toEqual([]);
    // A frame given up: what was chosen before is again; Tab waits meanwhile.
    fireEvent.pointerDown(roll, { button: 0, ...at(2000, 70) });
    fireEvent.pointerMove(roll, at(3000, 72));
    expect(fireEvent.keyDown(roll, { key: 'Tab' })).toBe(false);
    fireEvent.keyDown(roll, { key: 'Escape' });
    // The grid's list has its own Esc.
    fireEvent.keyDown(screen.getByTestId('piano-roll-grid'), { key: 'Escape' });
    fireEvent.keyDown(roll, { key: 'ArrowUp' });
    await waitFor(() => expect(commands.changes).toHaveLength(1));
    fireEvent.keyDown(roll, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('piano-roll')).not.toBeInTheDocument(),
    );
    expect(store.get()).not.toContain(FILE);
    await waitFor(() => expect(screen.getByTestId('clip-k1')).toHaveFocus());
  });

  it('writes the song when the focus leaves, and says when it cannot', async () => {
    const { roll, commands, store } = await setup();
    fireEvent.keyDown(roll, { key: 'Tab' });
    fireEvent.keyDown(roll, { key: 'ArrowUp' });
    await waitFor(() => expect(commands.changes).toHaveLength(1));
    // To its own buttons: not yet.
    fireEvent.blur(roll, {
      relatedTarget: screen.getByRole('button', { name: '描く' }),
    });
    await act(async () => {});
    expect(store.get()).toBe(TEXT);
    commands.failNextSave('no room');
    fireEvent.blur(roll, { relatedTarget: document.body });
    expect(await screen.findByTestId('piano-roll-note')).toHaveTextContent(
      '曲に保存できませんでした（Error: no room）',
    );
    fireEvent.blur(roll, { relatedTarget: document.body });
    await waitFor(() => expect(store.get()).not.toBe(TEXT));
    expect(screen.queryByTestId('piano-roll-note')).not.toBeInTheDocument();
  });

  it('changes nothing while a take is recorded', async () => {
    const { roll, commands, store, view } = await setup();
    fireEvent.click(screen.getByRole('button', { name: 'クオンタイズ ▾' }));
    view.rerender(<View commands={commands} store={store} recording />);
    await drag(roll, at(240, 60), at(1200, 60));
    fireEvent.keyDown(roll, { key: 'Tab' });
    fireEvent.keyDown(roll, { key: 'Delete' });
    await act(async () => {});
    expect(commands.changes).toEqual([]);
    expect(live()).toBe('録音中は直せません');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(<View commands={commands} store={store} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('seeks by its ruler, and fills the view', async () => {
    const onSeek = vi.fn();
    await setup({ onSeek });
    fireEvent.click(screen.getByTestId('piano-roll-ruler'), {
      clientX: 2000 * S,
    });
    expect(onSeek).toHaveBeenCalledWith(1920);
    fireEvent.click(screen.getByRole('button', { name: '⤢ 広げる' }));
    expect(screen.getByTestId('clip-k1')).not.toBeVisible();
  });
});
