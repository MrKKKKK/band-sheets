import { useState } from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ArrangeView, type ArrangeViewProps } from './ArrangeView';
import { createSongTextStore } from '../../lib/engine/songText';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import { createFakeMidiEdit } from '../../lib/engine/fakeMidiEdit';
import { useMidiEditor } from '../../hooks/useMidiEditor';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;
const MID = `${'ef'.repeat(32)}.mid`;

/** ♩120: a bar is 96000 frames, and 48 px wide at the first zoom. */
const TEXT = [
  '{tempo: 120}',
  '{start_of_verse: A}',
  '[C]a [G]b [C]c [G]d',
  '{end_of_verse}',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: m1 | 鍵盤 | midi | sound: chords}',
  `{x_clip: c1 | a1 | ${BLOB} | at: A#1 2.1 | bar: 2.1 | in: 0 | len: 192000 | rate: 48000}`,
  `{x_clip: k1 | m1 | ${MID} | at: A#1 1.1 | bar: 1.1 | in: 0 | len: ${2 * BAR}}`,
  '',
].join('\n');

function setup(over: Partial<ArrangeViewProps> = {}, text = TEXT) {
  const store = createSongTextStore();
  store.set(text);
  store.setEditor((change) => {
    store.set(change(store.get()!));
    return true;
  });
  const engine = createFakeEngine({ state: 'running' });
  const edits = createFakeMidiEdit(async () => ({
    notes: [
      [0, 240, 60, 90],
      [BAR, 240, 64, 90],
    ],
  }));
  engine.midiEdit = edits;
  function View(now: Partial<ArrangeViewProps>) {
    const { midiEditor } = useMidiEditor(edits, store, 'song-1');
    const [mutes, setMutes] = useState({});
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
        onArm={vi.fn()}
        onSeek={vi.fn()}
        mutes={mutes}
        onMutes={setMutes}
        trackMutes={{}}
        onTrackMutes={vi.fn()}
        solo={[]}
        onSolo={vi.fn()}
        midiEditor={midiEditor}
        {...over}
        {...now}
      />
    );
  }
  const view = render(<View />);
  return {
    user: userEvent.setup(),
    store,
    edits,
    again: (now: Partial<ArrangeViewProps>) => view.rerender(<View {...now} />),
  };
}

const clip = (id: string) => screen.getByTestId(`clip-${id}`);
/** The menu's items, switches too. */
const menuItems = () => [
  ...screen
    .getByTestId('clip-menu')
    .querySelectorAll<HTMLElement>('[role^="menuitem"]'),
];
const live = () => screen.getByTestId('arrange-live');
type Store = ReturnType<typeof setup>['store'];
const lineOf = (store: Store, id: string) =>
  store
    .get()!
    .split('\n')
    .find((l) => l.startsWith(`{x_clip: ${id} `));
const C1 = (fields: string) => `{x_clip: c1 | a1 | ${BLOB} | ${fields}}`;

describe('splitting a clip (D14)', () => {
  it('splits at the playhead with S, chooses the right side, and takes it back', async () => {
    const { user, store } = setup({ tick: 2 * BAR });
    clip('c1').focus();
    await user.keyboard('s');
    expect(lineOf(store, 'c1')).toBe(
      C1('at: A#1 2.1 | bar: 2.1 | in: 0 | len: 96000 | rate: 48000'),
    );
    expect(lineOf(store, 'c1-s2')).toBe(
      `{x_clip: c1-s2 | a1 | ${BLOB} | at: A#1 3.1 | bar: 3.1 | in: 96000 | len: 96000 | rate: 48000}`,
    );
    await waitFor(() => expect(clip('c1-s2')).toHaveFocus());
    expect(clip('c1-s2')).toHaveAttribute('aria-pressed', 'true');
    expect(clip('c1-s2')).toHaveAccessibleName(/前のクリップと続いています/);
    expect(screen.getByTestId('seam-c1-s2')).toHaveStyle({ left: '96px' });
    const band = screen.getByTestId('arrange-undo');
    expect(band).toHaveTextContent('c1 を 3 小節目で 2 つに分けました');
    expect(live()).toHaveTextContent('c1 を 3 小節目で 2 つに分けました');
    await user.click(within(band).getByRole('button', { name: '元に戻す' }));
    expect(store.get()).toBe(TEXT);
    expect(live()).toHaveTextContent('c1 を元に戻しました');
    expect(clip('c1')).toHaveFocus();
    expect(clip('c1')).toHaveAttribute('aria-pressed', 'true');
  });

  it('does nothing with the playhead outside, and says why until it is inside', async () => {
    const { user, store, again } = setup({ tick: 0 });
    const split = screen.getByTestId('arrange-split');
    expect(split).toBeDisabled();
    await user.click(clip('c1'));
    await user.click(split);
    expect(store.get()).toBe(TEXT);
    const why = '再生位置が c1 の中にありません';
    expect(screen.getByTestId('arrange-refused')).toHaveTextContent(why);
    expect(live()).toHaveTextContent(why);
    again({ tick: BAR + Q });
    expect(screen.queryByTestId('arrange-refused')).toBeNull();
  });

  it('shows where Ctrl + click cuts, on a beat, with Alt between them', async () => {
    const { store } = setup();
    const at = (clientX: number, altKey = false) => ({
      clientX,
      altKey,
      ctrlKey: true,
    });
    // 12 px a beat: 2.1 is at 48 px.
    fireEvent.pointerMove(clip('c1'), at(75));
    expect(screen.getByTestId('clip-cut')).toHaveStyle({ left: '72px' });
    expect(screen.getByTestId('clip-cut')).toHaveTextContent(
      '✂ ここで分ける · 2 小節 3 拍目',
    );
    expect(screen.queryByTestId('fine-marks')).toBeNull();
    // Alt pressed without moving.
    fireEvent.keyDown(document.body, {
      key: 'Alt',
      ctrlKey: true,
      altKey: true,
    });
    expect(screen.getByTestId('clip-cut')).toHaveTextContent(
      '2 小節 3 拍目から 0.25 拍後ろ',
    );
    expect(screen.getByTestId('fine-marks')).toBeInTheDocument();
    fireEvent.keyUp(document.body, { key: 'Control', altKey: true });
    expect(screen.queryByTestId('clip-cut')).toBeNull();

    fireEvent.click(clip('c1'), { ...at(75, true), detail: 1 });
    await waitFor(() =>
      expect(lineOf(store, 'c1-s2')).toContain(
        'at: A#1 2.3 | bar: 2.3 | in: 54000 | len: 138000 | rate: 48000 | tick: 240',
      ),
    );
    expect(screen.getByTestId('arrange-undo')).toHaveTextContent(
      'c1 を 2 小節 3 拍目から 0.25 拍後ろで 2 つに分けました',
    );
  });

  it('says so when no beat is near inside the clip', async () => {
    const { store } = setup();
    fireEvent.pointerMove(clip('c1'), { clientX: 50, ctrlKey: true });
    expect(screen.queryByTestId('clip-cut')).toBeNull();
    fireEvent.click(clip('c1'), { clientX: 50, ctrlKey: true, detail: 1 });
    expect(await screen.findByTestId('arrange-refused')).toHaveTextContent(
      'この近くに、分けられる拍がありません',
    );
    expect(store.get()).toBe(TEXT);
  });

  it('keeps what was changed in the piano roll, on both sides', async () => {
    const { user, store } = setup({ tick: BAR });
    await user.dblClick(clip('k1'));
    const roll = await screen.findByTestId('piano-roll');
    await within(roll).findByTestId('note-0');
    const notes = within(roll).getByTestId('piano-roll-notes');
    await act(async () => void fireEvent.keyDown(notes, { key: 'Tab' }));
    await act(async () => void fireEvent.keyDown(notes, { key: 'Delete' }));
    expect(lineOf(store, 'k1')).toContain(MID);
    clip('k1').focus();
    await user.keyboard('s');
    await waitFor(() => expect(lineOf(store, 'k1-s2')).toBeDefined());
    const blob = (id: string) => lineOf(store, id)!.split(' | ')[2];
    expect(blob('k1')).not.toBe(MID);
    expect(blob('k1-s2')).toBe(blob('k1'));
    expect(lineOf(store, 'k1')).toContain(`in: 0 | len: ${BAR}`);
    expect(lineOf(store, 'k1-s2')).toContain(`in: ${BAR} | len: ${BAR}`);
    // 「元に戻す」 takes back the split, not the notes.
    await user.click(
      within(screen.getByTestId('arrange-undo')).getByRole('button'),
    );
    expect(lineOf(store, 'k1-s2')).toBeUndefined();
    expect(blob('k1')).not.toBe(MID);
  });

  it('writes nothing once a recording began while the notes were saved', async () => {
    const { user, store, edits, again } = setup({ tick: BAR });
    await user.dblClick(clip('k1'));
    const roll = await screen.findByTestId('piano-roll');
    await within(roll).findByTestId('note-0');
    const notes = within(roll).getByTestId('piano-roll-notes');
    await act(async () => void fireEvent.keyDown(notes, { key: 'Tab' }));
    await act(async () => void fireEvent.keyDown(notes, { key: 'Delete' }));
    const save = edits.save;
    let go = () => {};
    const gate = new Promise<void>((done) => (go = done));
    edits.save = async (edit) => {
      await gate;
      return save(edit);
    };
    clip('k1').focus();
    await user.keyboard('s');
    again({ recording: true });
    await act(async () => go());
    await waitFor(() => expect(live()).toHaveTextContent('録音'));
    expect(lineOf(store, 'k1-s2')).toBeUndefined();
  });

  it('lets 「元に戻す」 go once the editor took the split back', async () => {
    const { user, store } = setup({ tick: 2 * BAR });
    clip('c1').focus();
    await user.keyboard('s');
    await screen.findByTestId('arrange-undo');
    await waitFor(() => expect(clip('c1-s2')).toHaveFocus());
    act(() => store.set(TEXT));
    expect(screen.queryByTestId('arrange-undo')).toBeNull();
  });

  it('only moves when Ctrl is pressed during a drag', async () => {
    const { store } = setup();
    fireEvent.pointerDown(clip('c1'), { button: 0, clientX: 60 });
    fireEvent.pointerMove(clip('c1'), { clientX: 84, ctrlKey: true });
    fireEvent.pointerUp(clip('c1'), { clientX: 84, ctrlKey: true });
    fireEvent.click(clip('c1'), { clientX: 84, ctrlKey: true, detail: 1 });
    await act(async () => {});
    expect(lineOf(store, 'c1')).toContain('at: A#1 2.3');
    expect(lineOf(store, 'c1-s2')).toBeUndefined();
  });

  it('keeps an Alt used for a drag from the window menu', () => {
    setup();
    const alt = (type: 'keyDown' | 'keyUp') =>
      fireEvent[type](document.body, {
        key: 'Alt',
        altKey: type === 'keyDown',
      });
    // Not used: the window's.
    expect(alt('keyDown')).toBe(true);
    fireEvent.pointerDown(clip('c1'), { button: 0, clientX: 60 });
    fireEvent.pointerMove(clip('c1'), { clientX: 75, altKey: true });
    fireEvent.pointerUp(clip('c1'), { clientX: 75, altKey: true });
    expect(alt('keyUp')).toBe(false);
    expect(alt('keyDown')).toBe(true);
    expect(alt('keyUp')).toBe(true);
  });
});

describe('duplicating a clip (D14)', () => {
  it('puts a copy behind it with Ctrl+D and the toolbar, and takes it back', async () => {
    const { user, store } = setup();
    clip('c1').focus();
    await user.keyboard('{Control>}d{/Control}');
    expect(lineOf(store, 'c1-c2')).toContain('at: A#1 4.1 | bar: 4.1 | in: 0');
    expect(screen.getByTestId('arrange-undo')).toHaveTextContent(
      'c1 を複製しました（c1-c2）',
    );
    await waitFor(() => expect(clip('c1-c2')).toHaveFocus());
    await user.click(screen.getByTestId('arrange-duplicate'));
    expect(lineOf(store, 'c1-c2-c2')).toContain('bar: 6.1');
    await user.click(
      within(screen.getByTestId('arrange-undo')).getByRole('button'),
    );
    expect(lineOf(store, 'c1-c2-c2')).toBeUndefined();
    expect(lineOf(store, 'c1-c2')).toBeDefined();
    expect(live()).toHaveTextContent('c1-c2-c2 を消しました');
  });
});

describe('off the beat (D14)', () => {
  it('drags with Alt between the beats, and back onto one', async () => {
    const { user, store } = setup();
    const c1 = clip('c1');
    fireEvent.pointerDown(c1, { button: 0, clientX: 60, clientY: 0 });
    fireEvent.pointerMove(c1, { clientX: 78, clientY: 0 });
    expect(screen.queryByTestId('clip-place')).toBeNull();
    fireEvent.pointerMove(c1, { clientX: 78, clientY: 0, altKey: true });
    expect(screen.getByTestId('clip-place')).toHaveTextContent(
      'Alt：拍の途中にも · 2 小節 2 拍目から 0.5 拍後ろ',
    );
    expect(screen.getByTestId('fine-marks')).toBeInTheDocument();
    fireEvent.pointerUp(c1);
    expect(screen.queryByTestId('clip-place')).toBeNull();
    expect(lineOf(store, 'c1')).toContain('at: A#1 2.2 | bar: 2.2');
    expect(lineOf(store, 'c1')).toContain('tick: 480');
    expect(clip('c1')).toHaveAttribute('title', '拍の途中');
    expect(live()).toHaveTextContent(
      'c1 を 2 小節 2 拍目へ動かしました（＋ 0.5 拍）',
    );

    await user.click(clip('c1'));
    const inspector = screen.getByRole('complementary', {
      name: 'インスペクター',
    });
    expect(inspector).toHaveTextContent('2 小節 2 拍目 ＋ 0.5 拍');
    await user.click(screen.getByTestId('arrange-to-beat'));
    expect(lineOf(store, 'c1')).not.toContain('tick:');
    expect(live()).toHaveTextContent('c1 を 2 小節 2 拍目にそろえました');
    expect(screen.queryByTestId('arrange-to-beat')).toBeNull();
    expect(clip('c1')).toHaveFocus();
  });

  it('moves finely with Alt + arrows, and keeps the browser from going back', () => {
    const { store, again } = setup();
    const press = () =>
      fireEvent.keyDown(clip('c1'), { key: 'ArrowLeft', altKey: true });
    // false = prevented.
    expect(press()).toBe(false);
    expect(lineOf(store, 'c1')).toContain('bar: 1.4');
    expect(lineOf(store, 'c1')).toContain('tick: 912');
    const moved = store.get();
    again({ recording: true });
    expect(press()).toBe(false);
    expect(store.get()).toBe(moved);
  });
});

describe("a clip's menu (D14)", () => {
  const items = () => menuItems().map((i) => i.textContent);

  it('opens at the pointer with what can be done there', async () => {
    const { user, store } = setup();
    fireEvent.contextMenu(clip('c1'), { button: 2, clientX: 97, clientY: 10 });
    const menu = screen.getByRole('menu', { name: 'c1 のメニュー' });
    expect(items()).toEqual([
      'ここで分けるCtrl+クリック',
      '再生位置で分ける再生位置が c1 の中にありませんS',
      'すぐ後ろに複製Ctrl+D',
      'フェードの曲線 ▸このクリップにはフェードがありません',
      'ノーマライズ（−1 dBFS）',
      '逆向きにするShift+R',
      '拍にそろえるもう拍にそろっています',
      '消音M',
      'クリップを消すDelete',
    ]);
    // A gray one does nothing and leaves the menu open.
    await user.click(
      within(menu).getByRole('menuitem', { name: /再生位置で分ける/ }),
    );
    expect(store.get()).toBe(TEXT);
    await user.click(
      within(menu).getByRole('menuitem', { name: /ここで分ける/ }),
    );
    expect(screen.queryByTestId('clip-menu')).toBeNull();
    expect(lineOf(store, 'c1-s2')).toContain('bar: 3.1');
    await waitFor(() => expect(clip('c1-s2')).toHaveFocus());
  });

  it('goes by the keyboard, and gives the focus back', async () => {
    const { user, store } = setup();
    clip('k1').focus();
    fireEvent.contextMenu(clip('k1'), { button: 0 });
    expect(items()[0]).toBe('ピアノロールで開く');
    expect(items().join()).not.toContain('ここで分ける');
    const has = (name: string) =>
      expect(document.activeElement).toHaveTextContent(name);
    has('ピアノロール');
    await user.keyboard('{ArrowUp}');
    has('クリップを消す');
    await user.keyboard('{ArrowUp}{Enter}');
    expect(lineOf(store, 'k1')).toContain('mute: 1');
    expect(clip('k1')).toHaveFocus();
    fireEvent.contextMenu(clip('k1'), { button: 0 });
    expect(screen.getByRole('menuitemcheckbox')).toBeChecked();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('clip-menu')).toBeNull();
    expect(clip('k1')).toHaveFocus();
  });

  it('edits nothing while recording, and says so', () => {
    const { store } = setup({ recording: true, tick: 2 * BAR });
    fireEvent.contextMenu(clip('c1'), { button: 2, clientX: 97 });
    const menu = screen.getByTestId('clip-menu');
    expect(menu).toHaveTextContent('● 録音中は直せません');
    for (const item of menuItems()) {
      expect(item).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(item);
    }
    fireEvent.keyDown(clip('c1'), { key: 's' });
    fireEvent.click(clip('c1'), { clientX: 97, ctrlKey: true, detail: 1 });
    expect(store.get()).toBe(TEXT);
    expect(screen.getByTestId('arrange-split')).toBeDisabled();
    expect(screen.getByTestId('arrange-duplicate')).toBeDisabled();
    // Anywhere else closes it.
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('clip-menu')).toBeNull();
  });
});
