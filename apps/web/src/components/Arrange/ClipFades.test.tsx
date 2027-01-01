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
import type { BlobLevel } from '../../lib/engine/engine';

const BLOB = `${'ab'.repeat(32)}.wav`;
const MID = `${'ef'.repeat(32)}.mid`;

/** ♩120: a bar is 96000 frames (2 s), and 48 px wide at the first zoom. */
const clipLine = (id: string, track: string, bar: number, len: number) =>
  `{x_clip: ${id} | ${track} | ${BLOB} | bar: ${bar}.1 | in: 0 | len: ${len} | rate: 48000}`;
const TEXT = [
  '{tempo: 120}',
  '{start_of_verse: A}',
  '[C]a [G]b [C]c [G]d',
  '{end_of_verse}',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: a2 | 声 | audio}',
  '{x_track: m1 | 鍵盤 | midi}',
  clipLine('c1', 'a1', 1, 192000),
  clipLine('o1', 'a2', 1, 192000),
  clipLine('o2', 'a2', 2, 192000),
  `{x_clip: k1 | m1 | ${MID} | bar: 1.1 | in: 0 | len: 3840}`,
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
  function View(now: Partial<ArrangeViewProps>) {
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
        {...over}
        {...now}
      />
    );
  }
  const view = render(<View />);
  const line = (id: string) =>
    store
      .get()!
      .split('\n')
      .find((l) => l.startsWith(`{x_clip: ${id} `))!;
  return {
    user: userEvent.setup(),
    store,
    engine,
    line,
    again: (now: Partial<ArrangeViewProps>) => view.rerender(<View {...now} />),
  };
}

const clip = (id: string) => screen.getByTestId(`clip-${id}`);
const live = () => screen.getByTestId('arrange-live');
const fade = (side: 'in' | 'out', id = 'c1') =>
  screen.getByTestId(`fade-${side}-${id}`);

describe('a fade by its handle (D14)', () => {
  it('goes by the keys: length, curve, off, 自動', async () => {
    const { user, line } = setup();
    clip('c1').focus();
    await user.keyboard('f');
    expect(fade('in')).toHaveFocus();
    await user.keyboard('{ArrowRight}{Shift>}{ArrowRight}{/Shift}');
    expect(line('c1')).toContain('| fadein: 5280}');
    await user.keyboard('{Alt>}{ArrowLeft}{/Alt}c');
    expect(line('c1')).toContain('| fadein: 5232 fast}');
    expect(live()).toHaveTextContent(
      'c1 のフェードインを 109 ms（すばやく）にしました',
    );
    expect(fade('in')).toHaveAttribute('aria-valuetext', '109 ms、すばやく');
    await user.keyboard('0');
    expect(line('c1')).toContain('| fadein: 0}');
    await user.keyboard('{Backspace}');
    expect(line('c1')).not.toContain('fadein');
    // The fade out is longer towards the left.
    await user.keyboard('{Shift>}F{/Shift}');
    expect(fade('out')).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowRight}');
    expect(line('c1')).toContain('| fadeout: 480}');
    await user.keyboard('{Escape}');
    expect(clip('c1')).toHaveFocus();
  });

  it('is dragged, and off again at the corner', async () => {
    const { line } = setup();
    const drag = (from: number, to: number) => {
      fireEvent.pointerDown(fade('in'), { button: 0, clientX: from });
      fireEvent.pointerMove(fade('in'), { clientX: to });
      expect(line('c1')).toBe(before);
      fireEvent.pointerUp(fade('in'), { clientX: to });
    };
    let before = line('c1');
    drag(0, 24);
    // 24 px = half a bar.
    expect(line('c1')).toContain('| fadein: 48000}');
    expect(fade('in')).toHaveStyle({ left: '24px' });
    expect(screen.getByTestId('fades-c1')).toBeInTheDocument();
    before = line('c1');
    drag(24, -10);
    expect(line('c1')).not.toContain('fadein');
  });

  it('is given up with Esc while dragged', () => {
    const { store } = setup();
    fireEvent.pointerDown(fade('in'), { button: 0, clientX: 0 });
    fireEvent.pointerMove(fade('in'), { clientX: 24 });
    expect(fade('in')).toHaveStyle({ left: '24px' });
    fireEvent.keyDown(fade('in'), { key: 'Escape' });
    expect(fade('in')).toHaveStyle({ left: '0px' });
    fireEvent.pointerMove(fade('in'), { clientX: 30 });
    fireEvent.pointerUp(fade('in'), { clientX: 30 });
    expect(store.get()).toBe(TEXT);
  });

  it('chooses the curve by its menu', async () => {
    const { user, line } = setup();
    clip('c1').focus();
    await user.keyboard('f{ArrowRight}');
    fireEvent.contextMenu(fade('in'), { button: 2, clientX: 5, clientY: 5 });
    await user.click(
      screen.getByRole('menuitemcheckbox', { name: 'ゆっくり' }),
    );
    expect(line('c1')).toContain('| fadein: 480 slow}');
    await waitFor(() => expect(fade('in')).toHaveFocus());
  });

  it('is changed in the inspector', async () => {
    const { user, line } = setup();
    await user.click(clip('c1'));
    const field = within(screen.getByTestId('fade-field-out'));
    expect(field.getByText(/重なっていないので/)).toBeInTheDocument();
    await user.click(field.getByRole('radio', { name: '長さを決める' }));
    expect(line('c1')).toContain('| fadeout: 4800}');
    const ms = field.getByRole('textbox');
    expect(ms).toHaveValue('100');
    await user.click(ms);
    await user.keyboard('{ArrowUp}{Shift>}{ArrowUp}{/Shift}');
    expect(line('c1')).toContain('| fadeout: 10080}');
    await user.clear(ms);
    await user.keyboard('50{Enter}');
    expect(line('c1')).toContain('| fadeout: 2400}');
    await user.click(field.getByRole('radio', { name: 'すばやく' }));
    expect(line('c1')).toContain('| fadeout: 2400 fast}');
    await user.click(field.getByRole('radio', { name: 'フェードなし' }));
    expect(line('c1')).toContain('| fadeout: 0}');
  });

  it('is not there for a MIDI clip, and does nothing while recording', async () => {
    const { user, store } = setup({ recording: true });
    expect(screen.queryByTestId('fade-in-k1')).toBeNull();
    fade('in').focus();
    await user.keyboard('{ArrowRight}0');
    fireEvent.pointerDown(fade('in'), { button: 0, clientX: 0 });
    fireEvent.pointerMove(fade('in'), { clientX: 24 });
    fireEvent.pointerUp(fade('in'), { clientX: 24 });
    expect(store.get()).toBe(TEXT);
  });
});

describe('an overlap (D14)', () => {
  const overlap = () => screen.getByTestId('overlap-o1-o2');

  it('shows its crossfade, turned off and back in one edit', async () => {
    const { user, line } = setup();
    expect(overlap()).toHaveAttribute('data-state', 'cross');
    await user.click(clip('o2'));
    const field = within(screen.getByTestId('fade-field-in'));
    expect(field.getByText(/o1 と 2.0 秒重なっています/)).toBeInTheDocument();
    await user.click(
      field.getByRole('button', { name: 'この重なりはフェードしない' }),
    );
    expect(line('o1')).toContain('| fadeout: 0}');
    expect(line('o2')).toContain('| fadein: 0}');
    expect(overlap()).toHaveAttribute('data-state', 'none');
    fireEvent.contextMenu(clip('o1'), { button: 2 });
    const off = screen.getByRole('menuitem', {
      name: /この重なりはフェードしない/,
    });
    expect(off).toHaveAttribute('aria-disabled', 'true');
    await user.click(
      screen.getByRole('menuitem', { name: '重なりを自動に戻す' }),
    );
    expect(line('o1')).not.toContain('fade');
    expect(line('o2')).not.toContain('fade');
  });

  it('chooses the one behind by its tag', async () => {
    const { user } = setup();
    await user.click(screen.getByTestId('behind-o1'));
    expect(clip('o1')).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(clip('o1')).toHaveFocus());
    expect(screen.getByTestId('behind-o2')).toBeInTheDocument();
  });

  it('says why there is none', () => {
    setup(
      {},
      TEXT.replace(
        clipLine('o2', 'a2', 2, 192000),
        clipLine('o2', 'a2', 1, 48000),
      ),
    );
    expect(overlap()).toHaveAttribute('data-state', 'inside');
    expect(clip('o2')).toHaveAccessibleName(/すっぽり入っている/);
  });

  it('lists the curves of its fades in the menu, and comes back', async () => {
    const { user, line } = setup();
    clip('o1').focus();
    fireEvent.contextMenu(clip('o1'), { button: 0 });
    const curves = () =>
      screen.getByRole('menuitem', { name: /フェードの曲線/ });
    curves().focus();
    await user.keyboard('{ArrowRight}');
    // The fade in is not there: only the crossfade's end.
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(3);
    await user.keyboard('{Escape}');
    expect(curves()).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('menuitem', { name: '戻る' }));
    expect(curves()).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.click(
      screen.getByRole('menuitemcheckbox', {
        name: 'フェードアウト：ゆっくり',
      }),
    );
    expect(line('o1')).toContain('| fadeout: 96000 slow}');
    expect(line('o2')).not.toContain('fade');
  });
});

describe('playing backwards (D14)', () => {
  it('turns with Shift + R, says so and is taken back', async () => {
    const { user, store, line } = setup();
    clip('c1').focus();
    await user.keyboard('{Shift>}R{/Shift}');
    expect(line('c1')).toContain('| reverse: 1}');
    expect(clip('c1')).toHaveTextContent('◀ 逆');
    expect(screen.getByTestId('arrange-reverse')).toBeChecked();
    const band = screen.getByTestId('arrange-undo');
    expect(band).toHaveTextContent('c1 を逆向きにしました');
    await user.click(within(band).getByRole('button'));
    expect(store.get()).toBe(TEXT);
  });
});

describe('ノーマライズ (D14)', () => {
  const press = () => screen.getByTestId('arrange-normalize');

  it('writes the gain, with the one before it, and is taken back', async () => {
    const { user, store, engine, line } = setup();
    await user.click(clip('c1'));
    await user.click(press());
    await waitFor(() => expect(line('c1')).toContain('| gain: 6.3}'));
    expect(screen.getByTestId('arrange-undo')).toHaveTextContent(
      'c1 の音量を +6.3 dB にしました（一番大きい所が −1 dBFS）',
    );
    engine.level = async () => ({ peak: -33.4 });
    await user.click(press());
    await waitFor(() => expect(line('c1')).toContain('| gain: 24}'));
    expect(screen.getByTestId('arrange-undo')).toHaveTextContent(
      'それでも一番大きい所は −9.4 dBFS です',
    );
    engine.level = async () => ({ peak: 1 });
    await user.click(press());
    await waitFor(() => expect(line('c1')).toContain('| gain: -2}'));
    expect(screen.getByTestId('arrange-undo')).toHaveTextContent(
      'c1 の音量を +24.0 → −2.0 dB にしました',
    );
    const band = screen.getByTestId('arrange-undo');
    await user.click(within(band).getByRole('button'));
    expect(store.get()).toBe(
      TEXT.replace(line('c1').replace(' | gain: 24', ''), line('c1')),
    );
  });

  it.each([
    [{ peak: null }, '無音なので'],
    [{ waiting: true }, 'まだ届いていないので'],
  ] as [BlobLevel, string][])('changes nothing for %o', async (level, why) => {
    const { user, store, engine } = setup();
    engine.level = async () => level;
    await user.click(clip('c1'));
    await user.click(press());
    expect(await screen.findByTestId('arrange-refused')).toHaveTextContent(why);
    expect(store.get()).toBe(TEXT);
  });

  it('does nothing once the clip was changed, or a recording began, meanwhile', async () => {
    const { user, store, engine, again } = setup();
    let answer: (level: BlobLevel) => void = () => {};
    engine.level = () => new Promise((done) => (answer = done));
    await user.click(clip('c1'));
    await user.click(press());
    expect(press()).toHaveTextContent('測っています…');
    expect(press()).toHaveAttribute('aria-disabled', 'true');
    const cut = TEXT.replace(
      clipLine('c1', 'a1', 1, 192000),
      clipLine('c1', 'a1', 1, 96000),
    );
    act(() => store.set(cut));
    await act(async () => answer({ peak: -7.3 }));
    expect(store.get()).toBe(cut);
    expect(press()).toHaveTextContent('ノーマライズ');
    await user.click(press());
    again({ recording: true });
    await act(async () => answer({ peak: -7.3 }));
    expect(store.get()).toBe(cut);
  });

  it('measures once when pressed twice, and a song again after another', async () => {
    const { user, engine, line, again } = setup({ songId: 'one' });
    const answers: ((level: BlobLevel) => void)[] = [];
    engine.level = () => new Promise((done) => answers.push(done));
    await user.click(clip('c1'));
    act(() => {
      press().click();
      press().click();
    });
    expect(answers).toHaveLength(1);
    // Another song with the same clip: not held up, and not written by it.
    again({ songId: 'two' });
    expect(press()).not.toHaveAttribute('aria-disabled');
    await user.click(press());
    await act(async () => answers[0]({ peak: -20 }));
    expect(line('c1')).not.toContain('gain');
    expect(press()).toHaveTextContent('測っています…');
    await act(async () => answers[1]({ peak: -7.3 }));
    expect(line('c1')).toContain('| gain: 6.3}');
  });

  it('is off while the engine does not run', async () => {
    const { user } = setup({ running: false });
    await user.click(clip('c1'));
    expect(press()).toHaveAttribute('aria-disabled', 'true');
  });
});
