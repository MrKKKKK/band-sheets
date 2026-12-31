import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArrangeView, type ArrangeViewProps } from './ArrangeView';
import { createSongTextStore } from '../../lib/engine/songText';
import { createFakeEngine } from '../../lib/engine/fakeEngine';
import { createFakeMidi } from '../../lib/midi/fakeMidi';
import { TRACK_MIDI_EVERY_MS } from '../../hooks/useTrackMidi';
import { useAudioImport } from '../../hooks/useAudioImport';
import {
  createFakeImports,
  type FakeImports,
} from '../../lib/audioImport/fakeImports';

const Q = 960;
const BAR = 4 * Q;
const BLOB = `${'ab'.repeat(32)}.wav`;
const OTHER = `${'cd'.repeat(32)}.wav`;

/** A (2 bars), サビ (3 bars), A (2 bars) at ♩120, a bass part, two tracks. */
const TEXT = [
  '{title: テスト}',
  '{tempo: 120}',
  '{time: 4/4}',
  '{start_of_verse: A}',
  '[C]a [G]b',
  '{end_of_verse}',
  '{start_of_chorus: サビ}',
  '[F]x [C]y [G]z',
  '{end_of_chorus}',
  '{start_of_verse: A}',
  '[C]a [G]b',
  '{end_of_verse}',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: a2 | ギター | audio}',
  `{x_clip: c1 | a1 | ${BLOB} | at: サビ#1 1.1 | bar: 3.1 | in: 0 | len: 96000 | rate: 48000}`,
  `{x_clip: c2 | a2 | ${OTHER} | at: A#2 1.1 | bar: 7.1 | in: 0 | len: 48000 | rate: 48000 | mute: 1}`,
  `{x_clip: c3 | a1 | ${BLOB} | in: 0 | len: 10}`,
  '',
].join('\n');

function setup(over: Partial<ArrangeViewProps> = {}, text = TEXT) {
  const store = createSongTextStore();
  store.set(text);
  const engine = createFakeEngine({ state: 'running' });
  const props: ArrangeViewProps = {
    songText: store,
    engine,
    running: true,
    tick: 0,
    playing: false,
    locked: false,
    recording: false,
    armed: [],
    onArm: vi.fn(),
    onSeek: vi.fn(),
    mutes: {},
    onMutes: vi.fn(),
    trackMutes: {},
    onTrackMutes: vi.fn(),
    solo: [],
    onSolo: vi.fn(),
    ...over,
  };
  const user = userEvent.setup();
  const view = render(<ArrangeView {...props} />);
  return { user, props, engine, store, view };
}

describe('ArrangeView', () => {
  it('shows the sections, marking the one a clip to check is tied to, and seeks to them', async () => {
    const { user, props } = setup();
    const sections = screen.getByRole('group', { name: 'セクション' });
    const buttons = within(sections).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([
      'A 1',
      'サビ 3',
      'A 6 ⚠',
    ]);
    expect(buttons[2]).toHaveAccessibleName(
      '「A」から （要確認のクリップあり）',
    );
    await user.click(buttons[1]);
    expect(props.onSeek).toHaveBeenCalledWith(2 * BAR);
  });

  it('seeks to the beat clicked on the ruler, not while recording', async () => {
    const { user, props, view } = setup();
    // 12 px a quarter (jsdom puts the ruler at x 0): 30 px is in beat 3.
    await user.pointer({
      keys: '[MouseLeft]',
      target: screen.getByTestId('arrange-ruler'),
      coords: { clientX: 30, clientY: 5 },
    });
    expect(props.onSeek).toHaveBeenCalledWith(2 * Q);
    view.rerender(<ArrangeView {...props} locked onSeek={vi.fn()} />);
    expect(
      within(screen.getByRole('group', { name: 'セクション' })).getAllByRole(
        'button',
      )[0],
    ).toBeDisabled();
  });

  it('draws the audio tracks with their clips and waveforms, then the parts', async () => {
    const { engine } = setup();
    const vocal = screen.getByRole('group', { name: '歌' });
    const c1 = within(vocal).getByRole('button', {
      name: 'c1：3.1 から 2.0 秒',
    });
    // Bar 3 at 12 px a quarter; 2 s at ♩120 = a bar.
    expect(c1).toHaveStyle({ left: '96px', width: '48px' });
    expect(await screen.findByTestId('wave-c1')).toBeInTheDocument();
    expect(await screen.findByTestId('wave-c2')).toBeInTheDocument();
    // One question per blob of a clip that plays.
    expect([...engine.peakCalls].sort()).toEqual([BLOB, OTHER].sort());
    const guitar = screen.getByRole('group', { name: 'ギター' });
    expect(
      within(guitar).getByRole('button', { name: /^c2：/ }),
    ).toHaveTextContent('⚠ c2 · 消音');
    // The chart's parts follow, read only.
    expect(
      screen.getByRole('group', { name: 'コード（コード譜から）' }),
    ).toHaveTextContent('譜面から');
  });

  it('names a clip with its place, and says when it is to check or muted', () => {
    setup(
      {},
      TEXT.replace(
        `{x_clip: c3 | a1 | ${BLOB} | in: 0 | len: 10}`,
        `{x_clip: c3 | a1 | ${BLOB} | at: サビ#1 2.1 | in: 0 | len: 48000}`,
      ),
    );
    expect(screen.getByTestId('clip-c2')).toHaveAccessibleName(
      'c2：7.1 から 1.0 秒、要確認：セクションの位置とずれています、消音',
    );
    // Only `at`: its place in the song.
    expect(screen.getByTestId('clip-c3')).toHaveAccessibleName(
      'c3：4.1 から 1.0 秒',
    );
  });

  it('zooms with Ctrl + wheel, not on a sideways wheel', () => {
    setup();
    const scroller = screen.getByTestId('arrange-scroller');
    act(() => {
      scroller.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -100,
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    expect(screen.getByTestId('clip-c1')).toHaveStyle({ left: '128px' });
    act(() => {
      scroller.dispatchEvent(
        new WheelEvent('wheel', {
          deltaX: 50,
          ctrlKey: true,
          cancelable: true,
        }),
      );
    });
    expect(screen.getByTestId('clip-c1')).toHaveStyle({ left: '128px' });
  });

  it('chooses one of two clips that share an id in 「その他」', async () => {
    const { user } = setup(
      {},
      TEXT + `{x_clip: c1 | a1 | ${OTHER} | bar: 2.1 | in: 0 | len: 10}\n`,
    );
    const others = screen.getByRole('group', { name: 'その他' });
    await user.click(within(others).getByRole('button', { name: '⚠ c1' }));
    const inspector = screen.getByRole('complementary', {
      name: 'インスペクター',
    });
    expect(inspector).toHaveTextContent(
      '同じ id のクリップが前にあるため、鳴りません。',
    );
    expect(
      within(others).getByRole('button', { name: '⚠ c1' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      within(others).getByRole('button', { name: '⚠ c3' }),
    ).toHaveAttribute('aria-pressed', 'false');
  });

  it('says why there is no waveform', async () => {
    setup({ running: false });
    expect(screen.getByTestId('clip-c1')).toHaveTextContent(
      'エンジンを起動すると波形が出ます',
    );
  });

  it('asks again for a blob whose file has not come', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const store = createSongTextStore();
      store.set(TEXT);
      const engine = createFakeEngine({ state: 'running' });
      engine.missingBlobs.add(OTHER);
      render(
        <ArrangeView
          songText={store}
          engine={engine}
          running
          tick={0}
          playing={false}
          locked={false}
          recording={false}
          armed={[]}
          onArm={() => {}}
          onSeek={() => {}}
          mutes={{}}
          onMutes={() => {}}
          trackMutes={{}}
          onTrackMutes={() => {}}
          solo={[]}
          onSolo={() => {}}
        />,
      );
      expect(await screen.findByTestId('wave-c1')).toBeInTheDocument();
      expect(screen.getByTestId('clip-c2')).toHaveTextContent(
        '音声ファイルを待っています',
      );
      // Only the waiting blob is asked again.
      const asked = engine.peakCalls.length;
      engine.missingBlobs.clear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(await screen.findByTestId('wave-c2')).toBeInTheDocument();
      expect(engine.peakCalls.slice(asked)).toEqual([OTHER]);
      // Nothing waits: nothing more is asked.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000);
      });
      expect(engine.peakCalls.slice(asked)).toEqual([OTHER]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns M and S of tracks and parts', async () => {
    const { user, props } = setup({ solo: ['part:chart:chords'] });
    await user.click(screen.getByRole('button', { name: '歌をミュート' }));
    expect(props.onTrackMutes).toHaveBeenCalledWith({ a1: true });
    await user.click(screen.getByRole('button', { name: '歌をソロ' }));
    expect(props.onSolo).toHaveBeenCalledWith([
      'part:chart:chords',
      'track:a1',
    ]);
    await user.click(
      screen.getByRole('button', { name: 'コード（コード譜から）をソロ' }),
    );
    expect(props.onSolo).toHaveBeenLastCalledWith([]);
    await user.click(
      screen.getByRole('button', { name: 'コード（コード譜から）をミュート' }),
    );
    expect(props.onMutes).toHaveBeenCalledWith({ 'chart:chords': true });
  });

  it('lists the clips that do not play and says why in the inspector', async () => {
    const { user } = setup();
    const others = screen.getByRole('group', { name: 'その他' });
    await user.click(within(others).getByRole('button', { name: '⚠ c3' }));
    const inspector = screen.getByRole('complementary', {
      name: 'インスペクター',
    });
    expect(inspector).toHaveTextContent(
      '置き場所（小節）が分からないため、鳴りません。',
    );
  });

  it('shows the chosen clip and track in the inspector', async () => {
    const { user } = setup();
    const inspector = screen.getByRole('complementary', {
      name: 'インスペクター',
    });
    expect(inspector).toHaveTextContent('トラックかクリップを選ぶと');
    await user.click(screen.getByTestId('clip-c2'));
    expect(inspector).toHaveTextContent('位置7 小節 1 拍目');
    expect(inspector).toHaveTextContent('セクションA の 1 小節 1 拍目');
    expect(inspector).toHaveTextContent('長さ1.0 秒');
    expect(
      within(inspector).getByRole('button', { name: '消音' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(inspector).toHaveTextContent('合わなくなっています');
    await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
    expect(inspector).toHaveTextContent('クリップ1 個');
    expect(inspector).not.toHaveTextContent('D7 から');
    // 「MIX で開く」 opens the track's channel (D7-1).
    expect(screen.queryByTestId('arrange-open-mix')).toBeNull();
    // A part's role comes from its instrument (D7-4).
    await user.click(
      within(
        screen.getByRole('group', { name: 'コード（コード譜から）' }),
      ).getAllByRole('button')[0],
    );
    expect(inspector).toHaveTextContent('役割コード（楽器から）');
  });

  it('opens a track or part channel in the MIX view (D7-1)', async () => {
    const onOpenMix = vi.fn();
    const { user } = setup({ onOpenMix });
    await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
    await user.click(screen.getByRole('button', { name: 'MIX で開く' }));
    expect(onOpenMix).toHaveBeenLastCalledWith('track:a1');
  });

  it('follows the playhead while playing until scrolled by hand', async () => {
    const { props, view } = setup({ playing: true, tick: 0 });
    const scroller = screen.getByTestId('arrange-scroller');
    Object.defineProperty(scroller, 'clientWidth', { value: 400 });
    // Bar 6 = 240 px, past the 212 px left of the heads: a page on.
    view.rerender(<ArrangeView {...props} tick={5 * BAR} />);
    expect(scroller.scrollLeft).toBeCloseTo(240 - 21.2);
    expect(screen.getByTestId('arrange-follow')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // A scroll of the person's own.
    scroller.scrollLeft = 10;
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(screen.getByTestId('arrange-follow')).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    view.rerender(<ArrangeView {...props} tick={7 * BAR} />);
    expect(scroller.scrollLeft).toBe(10);
  });

  it('zooms with − / ＋', async () => {
    const { user } = setup();
    await user.click(screen.getByRole('button', { name: '広くする' }));
    expect(screen.getByTestId('clip-c1')).toHaveStyle({ left: '128px' });
    await user.click(screen.getByRole('button', { name: '狭くする' }));
    await user.click(screen.getByRole('button', { name: '狭くする' }));
    expect(screen.getByTestId('clip-c1')).toHaveStyle({ left: '64px' });
  });

  it('draws the song again when its text changes', async () => {
    const { store } = setup();
    act(() => store.set(TEXT.replace('{x_track: a2 | ギター | audio}\n', '')));
    expect(screen.queryByRole('group', { name: 'ギター' })).toBeNull();
  });

  it('has nothing for a setlist, and waits for the text', () => {
    setup({ isSet: true });
    expect(screen.getByTestId('arrange')).toHaveTextContent(
      'セットリストにはアレンジがありません',
    );
  });

  it('says so while the song is loading, and where to record', () => {
    const store = createSongTextStore();
    const { view, props } = setup({ songText: store });
    expect(screen.getByTestId('arrange')).toHaveTextContent(
      '曲を読み込んでいます',
    );
    act(() => store.set('{title: 空}\n'));
    view.rerender(<ArrangeView {...props} />);
    expect(screen.getByTestId('arrange')).toHaveTextContent(
      '音声トラックはまだありません',
    );
  });

  describe('edits (D6-3b)', () => {
    /** The store with an editor that takes every change. */
    function editable(over: Partial<ArrangeViewProps> = {}) {
      const result = setup(over);
      result.store.setEditor((change) => {
        result.store.set(change(result.store.get()!));
        return true;
      });
      return result;
    }
    const lineOf = (text: string, id: string) =>
      text.split('\n').find((l) => l.startsWith(`{x_clip: ${id} `));
    const live = () => screen.getByTestId('arrange-live');

    it('moves a focused clip by a beat with the arrows, a bar with Shift', async () => {
      const { user, store } = editable();
      screen.getByTestId('clip-c1').focus();
      await user.keyboard('{ArrowRight}');
      expect(lineOf(store.get()!, 'c1')).toBe(
        `{x_clip: c1 | a1 | ${BLOB} | at: サビ#1 1.2 | bar: 3.2 | in: 0 | len: 96000 | rate: 48000}`,
      );
      expect(live()).toHaveTextContent('c1 を 3 小節 2 拍目へ動かしました');
      expect(screen.getByTestId('clip-c1')).toHaveFocus();
      await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');
      expect(lineOf(store.get()!, 'c1')).toContain('at: A#1 2.2 | bar: 2.2');
    });

    it('mutes with M and deletes with Delete, 元に戻す putting the line back', async () => {
      const { user, store } = editable();
      screen.getByTestId('clip-c1').focus();
      await user.keyboard('m');
      expect(lineOf(store.get()!, 'c1')).toMatch(/\| mute: 1}$/);
      expect(live()).toHaveTextContent('c1 を消音しました');
      await user.keyboard('{Delete}');
      expect(lineOf(store.get()!, 'c1')).toBeUndefined();
      expect(screen.queryByTestId('clip-c1')).toBeNull();
      const band = screen.getByTestId('arrange-undo');
      expect(band).toHaveTextContent('c1 を消しました');
      const back = within(band).getByRole('button', { name: '元に戻す' });
      expect(back).toHaveFocus();
      await user.click(back);
      expect(store.get()!.split('\n')[14]).toMatch(/^\{x_clip: c1 /);
      expect(screen.queryByTestId('arrange-undo')).toBeNull();
      expect(screen.getByTestId('clip-c1')).toHaveFocus();
      expect(live()).toHaveTextContent('c1 を元に戻しました');
    });

    it('forgets 元に戻す when the text changes elsewhere', async () => {
      const { user, store } = editable();
      screen.getByTestId('clip-c1').focus();
      await user.keyboard('{Delete}');
      expect(screen.getByTestId('arrange-undo')).toBeInTheDocument();
      act(() => store.set(store.get()!.replace('テスト', 'テスト2')));
      expect(screen.queryByTestId('arrange-undo')).toBeNull();
    });

    it('sets the gain and settles a clip to check in the inspector', async () => {
      const { user, store } = editable();
      await user.click(screen.getByTestId('clip-c2'));
      const inspector = screen.getByRole('complementary', {
        name: 'インスペクター',
      });
      const gain = within(inspector).getByLabelText('音量（dB）');
      await user.clear(gain);
      await user.type(gain, '-6{Enter}');
      expect(lineOf(store.get()!, 'c2')).toMatch(/\| gain: -6}$/);
      expect(live()).toHaveTextContent('c2 の音量を -6 dB にしました');
      expect(gain).toHaveFocus();
      await user.clear(gain);
      await user.type(gain, '30{Enter}');
      expect(lineOf(store.get()!, 'c2')).toMatch(/\| gain: 24}$/);
      expect(gain).toHaveValue(24);
      await user.clear(gain);
      await user.type(gain, '{Enter}');
      expect(gain).toHaveValue(24);
      await user.click(
        within(inspector).getByRole('button', {
          name: 'セクションに合わせてずらす',
        }),
      );
      expect(lineOf(store.get()!, 'c2')).toContain('bar: 6.1');
      expect(screen.getByTestId('clip-c2')).toHaveFocus();
      expect(
        within(inspector).queryByRole('button', {
          name: 'この位置のままにする',
        }),
      ).toBeNull();
      await user.click(within(inspector).getByRole('button', { name: '消音' }));
      expect(lineOf(store.get()!, 'c2')).not.toContain('mute');
    });

    it('drags a clip to another beat, and its end to trim it, writing once', async () => {
      const { user, store } = editable();
      const before = store.get();
      const clip = screen.getByTestId('clip-c1');
      // 12 px a quarter: 48 px = a bar.
      await user.pointer([
        { keys: '[MouseLeft>]', target: clip, coords: { clientX: 100 } },
        { target: clip, coords: { clientX: 130 } },
      ]);
      expect(store.get()).toBe(before);
      await user.pointer([
        { target: clip, coords: { clientX: 148 } },
        { keys: '[/MouseLeft]', target: clip, coords: { clientX: 148 } },
      ]);
      expect(lineOf(store.get()!, 'c1')).toContain('at: サビ#1 2.1 | bar: 4.1');
      const end = screen
        .getByTestId('clip-c1')
        .querySelector('[data-edge="end"]')!;
      await user.pointer([
        { keys: '[MouseLeft>]', target: end, coords: { clientX: 300 } },
        { target: end, coords: { clientX: 276 } },
        { keys: '[/MouseLeft]', target: end, coords: { clientX: 276 } },
      ]);
      expect(lineOf(store.get()!, 'c1')).toContain('len: 48000');
      expect(live()).toHaveTextContent(
        'c1 を 4 小節 1 拍目から 1.0 秒にしました',
      );
    });

    it('deletes a clip of 「その他」 from the inspector', async () => {
      const { user, store } = editable();
      await user.click(
        within(screen.getByTestId('arrange-others')).getByRole('button'),
      );
      await user.click(screen.getByRole('button', { name: 'クリップを消す' }));
      expect(lineOf(store.get()!, 'c3')).toBeUndefined();
      await user.click(screen.getByRole('button', { name: '元に戻す' }));
      expect(lineOf(store.get()!, 'c3')).toBeDefined();
      expect(
        within(screen.getByTestId('arrange-others')).getByRole('button'),
      ).toHaveFocus();
    });

    it('changes nothing and says so when the line is no longer in the text', async () => {
      const { user, store } = setup();
      // Another change lands first: the editor's text lacks c1's line.
      store.setEditor((change) => {
        const current = store.get()!.replace(/^\{x_clip: c1 .*$/m, '');
        const next = change(current);
        if (next !== current) store.set(next);
        return true;
      });
      const before = store.get();
      screen.getByTestId('clip-c1').focus();
      await user.keyboard('m');
      expect(store.get()).toBe(before);
      expect(live()).toHaveTextContent('曲が変わったため、直せませんでした');
    });
  });

  describe('tracks (D6-3b)', () => {
    function editable(text = TEXT, over: Partial<ArrangeViewProps> = {}) {
      const result = setup(over, text);
      result.store.setEditor((change) => {
        result.store.set(change(result.store.get()!));
        return true;
      });
      return result;
    }
    const trackLines = (text: string) =>
      text.split('\n').filter((l) => l.startsWith('{x_track:'));
    const live = () => screen.getByTestId('arrange-live');
    const inspector = () =>
      screen.getByRole('complementary', { name: 'インスペクター' });

    it('adds an audio track, chosen and focused', async () => {
      const { user, store } = editable();
      await user.click(screen.getByRole('button', { name: '＋ トラック ▾' }));
      await user.click(screen.getByRole('button', { name: /^音声トラック/ }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(trackLines(store.get()!)).toEqual([
        '{x_track: a1 | 歌 | audio}',
        '{x_track: a2 | ギター | audio}',
        '{x_track: a3 | 音声 3 | audio}',
      ]);
      expect(live()).toHaveTextContent('音声 3 を足しました');
      const head = within(screen.getByTestId('track-a3')).getAllByRole(
        'button',
      )[0];
      expect(head).toHaveFocus();
      expect(head).toHaveAttribute('aria-pressed', 'true');
    });

    it('renames a track in the inspector and by a double-click', async () => {
      const { user, store } = editable();
      await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
      const field = within(inspector()).getByLabelText('名前');
      await user.clear(field);
      await user.type(field, 'ボーカル{Enter}');
      expect(trackLines(store.get()!)).toEqual([
        '{x_track: a1 | ボーカル | audio}',
        '{x_track: a2 | ギター | audio}',
      ]);
      expect(live()).toHaveTextContent('トラックの名前を ボーカル にしました');
      await user.dblClick(
        screen.getByRole('button', { name: /^ギター\s*音声$/ }),
      );
      const inline = screen.getByLabelText('ギターの名前を変える');
      expect(inline).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(trackLines(store.get()!)[1]).toBe(
        '{x_track: a2 | ギター | audio}',
      );
      await user.dblClick(
        screen.getByRole('button', { name: /^ギター\s*音声$/ }),
      );
      await user.keyboard('Gt{Enter}');
      expect(trackLines(store.get()!)[1]).toBe('{x_track: a2 | Gt | audio}');
      expect(screen.getByRole('button', { name: /^Gt\s*音声$/ })).toHaveFocus();
    });

    it('guesses a track’s role from its name and writes the one chosen (D7-4)', async () => {
      const { user, store } = editable();
      await user.click(screen.getByRole('button', { name: /^ギター\s*音声$/ }));
      const role = within(inspector()).getByLabelText('役割');
      expect(role).toHaveDisplayValue('名前から（コード）');
      await user.selectOptions(role, 'リード');
      expect(trackLines(store.get()!)[1]).toBe(
        '{x_track: a2 | ギター | audio | role: lead}',
      );
      expect(live()).toHaveTextContent('ギターの役割をリードにしました');
      await user.selectOptions(
        within(inspector()).getByLabelText('役割'),
        '名前から（コード）',
      );
      expect(trackLines(store.get()!)[1]).toBe(
        '{x_track: a2 | ギター | audio}',
      );
    });

    it('moves a track with 上へ / 下へ, keeping focus on a button that works', async () => {
      const { user, store } = editable();
      await user.click(screen.getByRole('button', { name: /^ギター\s*音声$/ }));
      await user.click(
        within(inspector()).getByRole('button', { name: '上へ' }),
      );
      expect(trackLines(store.get()!)).toEqual([
        '{x_track: a2 | ギター | audio}',
        '{x_track: a1 | 歌 | audio}',
      ]);
      expect(live()).toHaveTextContent('ギター を 1 番目にしました');
      expect(
        within(inspector()).getByRole('button', { name: '上へ' }),
      ).toBeDisabled();
      expect(
        within(inspector()).getByRole('button', { name: '下へ' }),
      ).toHaveFocus();
    });

    it('asks before deleting a track with clips, then takes them all out', async () => {
      const { user, store } = editable();
      await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
      await user.click(
        within(inspector()).getByRole('button', { name: 'トラックを消す' }),
      );
      const dialog = screen.getByRole('dialog', {
        name: '「歌」を消しますか？',
      });
      // c1 and c3 (in 「その他」) are on it.
      expect(dialog).toHaveTextContent('クリップ 2 個');
      await user.click(within(dialog).getByRole('button', { name: '消す' }));
      const text = store.get()!;
      expect(trackLines(text)).toEqual(['{x_track: a2 | ギター | audio}']);
      expect(text).not.toContain('{x_clip: c1 ');
      expect(text).not.toContain('{x_clip: c3 ');
      expect(text).toContain('{x_clip: c2 ');
      expect(live()).toHaveTextContent('歌 を消しました');
      expect(screen.getByTestId('arrange-add-track')).toHaveFocus();
    });

    it('leaves the name to the IME, and writes nothing for an empty or unchanged name', async () => {
      const { user, store } = editable(
        TEXT.replace(
          '{x_track: a2 | ギター | audio}',
          '{x_track: a2 |  | audio}',
        ),
      );
      const before = store.get();
      await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
      const field = within(inspector()).getByLabelText('名前');
      await user.clear(field);
      await user.type(field, 'ボ');
      fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
      expect(store.get()).toBe(before);
      await user.clear(field);
      await user.type(field, '|||{Enter}');
      expect(field).toHaveValue('歌');
      await user.clear(field);
      await user.type(field, '歌|{Enter}');
      expect(store.get()).toBe(before);
      // A track without a name: its id is shown, never written as its name.
      await user.dblClick(screen.getByRole('button', { name: /^a2\s*音声$/ }));
      expect(screen.getByLabelText('a2の名前を変える')).toHaveValue('');
      await user.keyboard('{Escape}');
      expect(store.get()).toBe(before);
    });

    it('will not move a track after a line with its own id', async () => {
      const { user, store } = editable(
        TEXT.replace(
          '{x_track: a2 | ギター | audio}',
          '{x_track: a1 | 二つ目 | audio}\n{x_track: a2 | ギター | audio}',
        ),
      );
      const before = store.get();
      await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
      await user.click(
        within(inspector()).getByRole('button', { name: '下へ' }),
      );
      expect(store.get()).toBe(before);
      expect(live()).toHaveTextContent('同じ id のトラックがあるため');
    });

    it('shows an unused track in 「その他」, and deletes it at once when it has no clips', async () => {
      const { user, store } = editable(
        TEXT.replace(
          '{x_track: a2 | ギター | audio}',
          '{x_track: a2 | ギター | audio}\n{x_track: m1 | 謎 | hologram}',
        ),
      );
      await user.click(
        within(screen.getByTestId('arrange-others')).getByRole('button', {
          name: '⚠ トラック m1',
        }),
      );
      expect(inspector()).toHaveTextContent('知らない種類のトラック');
      await user.click(
        within(inspector()).getByRole('button', { name: 'トラックを消す' }),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(store.get()).not.toContain('m1 |');
    });

    describe('recording (D6-3c)', () => {
      it('arms the tracks R is pressed on, each with its input shown', async () => {
        const onArm = vi.fn();
        const { user, props, view, engine } = editable(TEXT, {
          onArm,
          songId: 'song-1',
        });
        await engine.setTrackInput('song-1', 'a2', 1, true);
        const r1 = screen.getByRole('button', { name: '歌に録音する' });
        const r2 = screen.getByRole('button', { name: 'ギターに録音する' });
        expect(r1).toHaveAttribute('aria-pressed', 'false');
        // Parts have no R.
        expect(
          screen.queryByRole('button', { name: /Leadに録音する/ }),
        ).toBeNull();
        await user.click(r1);
        expect(onArm).toHaveBeenLastCalledWith(['a1']);
        expect(live()).toHaveTextContent('歌に録音します');
        view.rerender(<ArrangeView {...props} armed={['a1']} />);
        expect(r1).toHaveAttribute('aria-pressed', 'true');
        await user.click(r2);
        expect(onArm).toHaveBeenLastCalledWith(['a1', 'a2']);
        view.rerender(<ArrangeView {...props} armed={['a1', 'a2']} />);
        // Every assignment is seen before ●.
        expect(
          await screen.findByRole('button', { name: /^歌\s*入力 1$/ }),
        ).toBeInTheDocument();
        expect(
          screen.getByRole('button', { name: /^ギター\s*入力 1–2$/ }),
        ).toBeInTheDocument();
        await user.click(r1);
        expect(onArm).toHaveBeenLastCalledWith(['a2']);
        expect(live()).toHaveTextContent('歌の録音を外しました');
        expect(live()).not.toHaveTextContent('● は');
        view.rerender(<ArrangeView {...props} armed={['a2']} />);
        await user.click(r2);
        expect(onArm).toHaveBeenLastCalledWith([]);
        expect(live()).toHaveTextContent('● は「録音」トラックに録ります');
      });

      it('takes R off when its track goes', async () => {
        const onArm = vi.fn();
        const { user } = editable(TEXT, { armed: ['a1', 'a2'], onArm });
        await user.click(
          screen.getByRole('button', { name: /^ギター\s*(音声|入力 1)$/ }),
        );
        await user.click(
          within(inspector()).getByRole('button', { name: 'トラックを消す' }),
        );
        await user.click(
          within(screen.getByRole('dialog')).getByRole('button', {
            name: '消す',
          }),
        );
        await waitFor(() => expect(onArm).toHaveBeenCalledWith(['a1']));
      });

      it('chooses the input channel a track records, kept per song', async () => {
        const { user, engine } = editable(TEXT, { songId: 'song-1' });
        await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
        const select = await within(inspector()).findByTestId(
          'arrange-track-input',
        );
        expect(
          within(select)
            .getAllByRole('option')
            .map((o) => o.textContent),
        ).toEqual(['1 チャンネル目', '2 チャンネル目', 'ステレオ 1–2']);
        expect(inspector()).toHaveTextContent(
          '入力の機器：マイク (Realtek(R) Audio)',
        );
        await user.selectOptions(select, '2');
        await waitFor(() =>
          expect(live()).toHaveTextContent(
            '歌は入力の 2 チャンネル目を録ります',
          ),
        );
        expect((await engine.audioSettings()).trackInputs).toEqual([
          { song: 'song-1', track: 'a1', channel: 2 },
        ]);
        expect(select).toHaveValue('2');
        await user.selectOptions(select, '1–2');
        await waitFor(() =>
          expect(live()).toHaveTextContent(
            '歌は入力の 1–2 チャンネル目をステレオで録ります',
          ),
        );
        expect((await engine.audioSettings()).trackInputs).toEqual([
          { song: 'song-1', track: 'a1', channel: 1, stereo: true },
        ]);
        expect(select).toHaveValue('1–2');
      });

      it('lists no channels while the engine is not running', async () => {
        const { user } = editable(TEXT, { running: false, songId: 'song-1' });
        await user.click(screen.getByRole('button', { name: /^歌\s*音声$/ }));
        expect(
          within(inspector()).queryByTestId('arrange-track-input'),
        ).toBeNull();
        await waitFor(() =>
          expect(inspector()).toHaveTextContent(
            '1 チャンネル目エンジンが動いていると',
          ),
        );
      });

      it('changes nothing while a take is being recorded', async () => {
        const onArm = vi.fn();
        const { user, store } = editable(TEXT, {
          recording: true,
          locked: true,
          armed: ['a1'],
          onArm,
          songId: 'song-1',
        });
        const before = store.get();
        expect(
          screen.getByRole('button', { name: '歌に録音する' }),
        ).toBeDisabled();
        expect(screen.getByTestId('arrange-add-track')).toBeDisabled();
        screen.getByTestId('clip-c1').focus();
        await user.keyboard('{ArrowRight}m{Delete}');
        await user.dblClick(
          screen.getByRole('button', { name: /^歌\s*(音声|入力 1)$/ }),
        );
        expect(
          screen.queryByRole('textbox', { name: /名前を変える/ }),
        ).toBeNull();
        expect(
          within(inspector()).getByText('録音中は直せません'),
        ).toBeInTheDocument();
        expect(
          await within(inspector()).findByTestId('arrange-track-input'),
        ).toBeDisabled();
        expect(
          within(inspector()).getByRole('button', { name: 'トラックを消す' }),
        ).toBeDisabled();
        expect(store.get()).toBe(before);
        expect(onArm).not.toHaveBeenCalled();
      });
    });
  });
});

describe('ArrangeView: MIDI tracks (D11)', () => {
  const MID = `${'ab'.repeat(32)}.mid`;
  const LATE = `${'cd'.repeat(32)}.mid`;
  const BAD = `${'ef'.repeat(32)}.mid`;
  const SONG = TEXT.replace(
    '{x_clip: c1',
    [
      '{x_track: m1 | ドラム | midi | sound: drums | kit: ad5}',
      '{x_track: m2 | ピアノ | midi}',
      `{x_clip: d1 | m1 | ${MID} | at: A#1 1.1 | bar: 1.1 | in: 0 | len: ${2 * BAR}}`,
      `{x_clip: d2 | m1 | ${LATE} | at: サビ#1 1.1 | bar: 3.1 | in: 0 | len: ${BAR} | mute: 1}`,
      `{x_clip: p1 | m2 | ${BAD} | at: A#1 1.1 | bar: 1.1 | in: 0 | len: 960}`,
      '{x_clip: c1',
    ].join('\n'),
  );
  const trigger = { kind: 'cc', number: 1, channel: 1 } as const;
  const instruments = () =>
    createFakeMidi({
      inputs: ['nano', 'aD5', 'UM-ONE'],
      mappings: [{ action: 'viewer.next', trigger, device: 'nano' }],
    });
  function editable(text = SONG, over: Partial<ArrangeViewProps> = {}) {
    const engine = createFakeEngine({ state: 'running' });
    engine.missingBlobs.add(LATE);
    const read = engine.midiNotes;
    engine.midiNotes = async (blob) => {
      if (blob === BAD) throw new Error('not MIDI');
      return read(blob);
    };
    const midi = instruments();
    const result = setup({ engine, midi, songId: 's1', ...over }, text);
    result.store.setEditor((change) => {
      result.store.set(change(result.store.get()!));
      return true;
    });
    return { ...result, engine, midi };
  }
  const line = (text: string, id: string) =>
    text.split('\n').find((l) => l.startsWith(`{x_track: ${id} `));
  const live = () => screen.getByTestId('arrange-live');
  const head = (id: string) =>
    within(screen.getByTestId(`track-${id}`)).getAllByRole('button')[0];

  it('draws their clips with the notes, or why there are none', async () => {
    // Read by the app: also while the engine does not run.
    editable(SONG, { running: false });
    expect(await screen.findByTestId('notes-d1')).toBeInTheDocument();
    expect(screen.getByTestId('clip-d1')).toHaveAccessibleName(
      'd1：1.1 から 2 小節（MIDI）',
    );
    await waitFor(() =>
      expect(screen.getByTestId('clip-d2')).toHaveAccessibleName(
        'd2：3.1 から 1 小節（MIDI）、消音、MIDI ファイルを待っています',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('clip-p1')).toHaveTextContent(
        '! p1 · 読めませんでした',
      ),
    );
    expect(screen.getByTestId('arrange-arm-m1')).toBeEnabled();
    expect(screen.queryByTestId('arrange-others')).toHaveTextContent('⚠ c3');
  });

  it('shows a clip’s length and notes, without a gain', async () => {
    const { user, store } = editable();
    await screen.findByTestId('notes-d1');
    await user.click(screen.getByTestId('clip-d1'));
    const inspector = screen.getByRole('complementary', {
      name: 'インスペクター',
    });
    expect(inspector).toHaveTextContent('長さ2 小節');
    expect(inspector).toHaveTextContent('音符16 個');
    expect(
      within(inspector).queryByLabelText('音量（dB）'),
    ).not.toBeInTheDocument();
    screen.getByTestId('clip-d1').focus();
    await user.keyboard('{ArrowRight}');
    expect(store.get()).toContain(`bar: 1.2 | in: 0 | len: ${2 * BAR}`);
  });

  it('adds one that listens to the instrument there is, and changes it', async () => {
    const { user, store, engine, midi } = editable(TEXT);
    await engine.setTrackMidi('other', 'm1', 'aD5');
    await user.click(screen.getByTestId('arrange-add-track'));
    await user.click(screen.getByRole('button', { name: /^MIDI のトラック/ }));
    await waitFor(() =>
      expect(line(store.get()!, 'm1')).toBe(
        '{x_track: m1 | MIDI 1 | midi | sound: drums}',
      ),
    );
    expect(live()).toHaveTextContent('MIDI 1 を足しました（入力：aD5）');
    await waitFor(() => expect(head('m1')).toHaveTextContent('MIDI · aD5'));
    expect(head('m1')).toHaveFocus();

    const select = screen.getByLabelText('入力の機器');
    expect(select).toHaveValue('aD5');
    expect(
      screen.getByRole('option', { name: 'nano（操作用・選べません）' }),
    ).toBeDisabled();
    await user.selectOptions(select, 'UM-ONE');
    await waitFor(() =>
      expect(live()).toHaveTextContent('MIDI 1の入力を UM-ONE にしました'),
    );
    expect((await engine.audioSettings()).trackMidi).toEqual([
      { song: 'other', track: 'm1', device: 'aD5' },
      { song: 's1', track: 'm1', device: 'UM-ONE' },
    ]);
    // Unplugged: its name stays chosen.
    midi.setInputs(['nano', 'aD5']);
    await waitFor(
      () =>
        expect(head('m1')).toHaveTextContent('MIDI · 入力：つながっていません'),
      { timeout: TRACK_MIDI_EVERY_MS + 1500 },
    );
    expect(select).toHaveDisplayValue('UM-ONE（つながっていません）');
    await user.selectOptions(select, 'なし');
    await waitFor(() =>
      expect(head('m1')).toHaveTextContent('MIDI · 入力なし'),
    );

    await user.selectOptions(screen.getByLabelText('音'), 'リード');
    expect(line(store.get()!, 'm1')).toBe(
      '{x_track: m1 | MIDI 1 | midi | sound: lead}',
    );
    expect(live()).toHaveTextContent('MIDI 1の音をリードにしました');
  }, 10_000);

  it('adds one without an input when no instrument is there', async () => {
    const { user, store } = editable(TEXT, {
      midi: createFakeMidi({ inputs: [] }),
    });
    await user.click(screen.getByTestId('arrange-add-track'));
    await user.click(screen.getByRole('button', { name: /^MIDI のトラック/ }));
    await waitFor(() =>
      expect(line(store.get()!, 'm1')).toBe(
        '{x_track: m1 | MIDI 1 | midi | sound: chords}',
      ),
    );
    expect(live()).toHaveTextContent('MIDI 1 を足しました');
  });

  it('switches whether what is played sounds, and draws it while recorded', async () => {
    const onInstrument = vi.fn();
    const text =
      '{title: t}\n{tempo: 120}\n[C]a\n' +
      '{x_track: m1 | ドラム | midi | sound: drums}\n{x_track: m2 | ピアノ | midi}\n';
    const { user, view, props, engine } = editable(text, { onInstrument });
    await user.click(screen.getByRole('button', { name: /^ドラム\s*MIDI/ }));
    const live = () =>
      screen.getByRole('switch', { name: '弾いた音を ICE で鳴らす' });
    // Without an instrument there is nothing to hear.
    expect(live()).toBeDisabled();
    await waitFor(() =>
      expect(screen.getByLabelText('入力の機器')).toBeEnabled(),
    );
    await user.selectOptions(screen.getByLabelText('入力の機器'), 'aD5');
    await waitFor(() => expect(live()).toBeEnabled());
    expect(live()).toHaveAttribute('aria-checked', 'false');
    await user.click(live());
    await waitFor(() => expect(live()).toHaveAttribute('aria-checked', 'true'));
    expect((await engine!.audioSettings()).trackMidi).toEqual([
      { song: props.songId, track: 'm1', device: 'aD5', live: true },
    ]);
    await waitFor(() => expect(onInstrument).toHaveBeenCalledTimes(2));

    view.rerender(
      <ArrangeView
        {...props}
        recording
        tick={960}
        liveMidi={{ start: 0, notes: new Map([['m1', [[480, 100, 38, 90]]]]) }}
      />,
    );
    expect(screen.getByTestId('live-m1')).toHaveTextContent('● 録音中');
    expect(screen.queryByTestId('live-m2')).toBeNull();
    expect(live()).toBeDisabled();
  });

  it('adds a MIDI track to no other song', async () => {
    const { user, store, view, props, midi } = editable(TEXT);
    let answer: () => void = () => {};
    midi.inputs = () =>
      new Promise((done) => {
        answer = () => done({ inputs: ['aD5'] });
      });
    await user.click(screen.getByTestId('arrange-add-track'));
    await user.click(screen.getByRole('button', { name: /^MIDI のトラック/ }));
    view.rerender(<ArrangeView {...props} songId="s2" />);
    const before = store.get();
    await act(async () => answer());
    expect(store.get()).toBe(before);
  });

  it('drags a clip only onto a track of its kind', async () => {
    const { store } = editable();
    const clip = screen.getByTestId('clip-d1');
    const over = (id: string) => {
      document.elementsFromPoint = () => [
        document.querySelector(`[data-track-id="${id}"]`)!,
      ];
    };
    const drag = (id: string) => {
      over(id);
      fireEvent.pointerDown(clip, { button: 0, clientX: 0, clientY: 0 });
      fireEvent.pointerMove(clip, { clientX: 0, clientY: 60 });
      fireEvent.pointerUp(clip);
    };
    try {
      drag('a1');
      expect(store.get()).toContain('{x_clip: d1 | m1 |');
      drag('m2');
      expect(store.get()).toContain('{x_clip: d1 | m2 |');
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint');
    }
  });
});

describe('ArrangeView: audio files (D12)', () => {
  const noWait = async () => {};
  function Importing({
    files,
    ...props
  }: ArrangeViewProps & { files: FakeImports }) {
    const imports = useAudioImport({
      commands: files,
      songText: props.songText,
      songId: 'song-1',
      title: 'テスト',
      recording: props.recording,
      prepare: noWait,
      unnamed: '音声',
    });
    return <ArrangeView {...props} imports={imports} />;
  }

  /** jsdom has no layout: the timeline fills 1000 × 500 px from 0, 0. */
  async function importing(
    files: FakeImports,
    over: Partial<ArrangeViewProps> = {},
    text = TEXT,
  ) {
    const store = createSongTextStore();
    store.set(text);
    store.setEditor((change) => {
      store.set(change(store.get()!));
      return true;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 1000, 500),
    );
    const engine = createFakeEngine({ state: 'running' });
    const props: ArrangeViewProps = {
      songText: store,
      engine,
      running: true,
      tick: 5 * Q,
      playing: false,
      locked: false,
      recording: false,
      armed: [],
      onArm: vi.fn(),
      onSeek: vi.fn(),
      mutes: {},
      onMutes: vi.fn(),
      trackMutes: {},
      onTrackMutes: vi.fn(),
      solo: [],
      onSolo: vi.fn(),
      ...over,
    };
    const user = userEvent.setup();
    render(<Importing {...props} files={files} />);
    await screen.findByTestId('arrange-import');
    return { user, store };
  }
  /** The pointer over a track's row (null = over none). */
  const under = (row: string | null) => {
    document.elementsFromPoint = () =>
      row === null
        ? []
        : [document.querySelector(`[data-track-row="${row}"]`)!];
  };
  /** Bar 3 at 12 px a quarter, past the 188 px of heads. */
  const BAR_3 = { x: 188 + 96 + 5, y: 100 };

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'elementsFromPoint');
  });

  it('puts a file held over a MIDI track onto a new one (D11)', async () => {
    const files = createFakeImports();
    const { store } = await importing(files);
    act(() =>
      store.set(
        TEXT.replace('{x_clip: c1', '{x_track: m1 | 鍵盤 | midi}\n{x_clip: c1'),
      ),
    );
    under('m1');
    act(() => files.drop(['gt.wav'], BAR_3));
    await waitFor(() =>
      expect(store.get()).toContain('{x_track: a3 | gt | audio}'),
    );
    expect(store.get()).toContain('{x_clip: clip-1 | a3 |');
  });

  it('shows where a file would go and puts it there: onto the track, at the bar', async () => {
    const files = createFakeImports();
    const { user, store } = await importing(files);
    under('a2');
    act(() => files.drag(['gt.wav'], BAR_3));
    expect(await screen.findByTestId('import-mark')).toHaveTextContent(
      'gt.wav · ギター の 3 小節目の頭',
    );
    act(() => files.drop(['gt.wav'], BAR_3));
    await waitFor(() =>
      expect(store.get()).toMatch(
        /\{x_clip: clip-1 \| a2 \| .* \| at: サビ#1 1\.1 \| bar: 3\.1 \|/,
      ),
    );
    expect(screen.queryByTestId('import-mark')).not.toBeInTheDocument();
    expect(await screen.findByTestId('import-band')).toHaveTextContent(
      '1 つ読み込みました',
    );
    expect(screen.getByTestId('arrange-live')).toHaveTextContent(
      '1 つ読み込みました',
    );
    await user.click(
      within(screen.getByTestId('import-band')).getByRole('button', {
        name: '元に戻す',
      }),
    );
    expect(store.get()).toBe(TEXT);
    expect(screen.getByTestId('arrange-import')).toHaveFocus();
  });

  it('gives several files a new track each', async () => {
    const files = createFakeImports();
    const { store } = await importing(files);
    under('a2');
    act(() => files.drag(['b.wav', 'ギター.wav'], BAR_3));
    expect(await screen.findAllByTestId('import-new-track')).toHaveLength(2);
    expect(screen.getAllByTestId('import-mark')[0]).toHaveTextContent(
      '2 つのファイル · 新しいトラック 2 本 · 頭をそろえて 3 小節目の頭',
    );
    act(() => files.drop(['b.wav', 'ギター.wav'], BAR_3));
    await waitFor(() =>
      expect(store.get()).toContain('{x_track: a4 | ギター (2) | audio}'),
    );
    expect(store.get()).toContain('{x_track: a3 | b | audio}');
  });

  it('takes nothing while recording, a folder, or outside the timeline', async () => {
    const files = createFakeImports();
    const { store } = await importing(files, { recording: true });
    under('a2');
    act(() => files.drag(['gt.wav'], BAR_3));
    expect(await screen.findByTestId('import-tag')).toHaveTextContent(
      '録音中は読み込めません',
    );
    expect(screen.queryByTestId('import-mark')).not.toBeInTheDocument();
    act(() => files.drop(['gt.wav'], BAR_3));
    await waitFor(() => expect(files.batches.size).toBe(0));
    expect(store.get()).toBe(TEXT);
  });

  it('refuses a folder and a drop beside the timeline', async () => {
    const files = createFakeImports();
    const { store } = await importing(files);
    under(null);
    act(() => files.drag(['stems'], BAR_3, true));
    expect(await screen.findByTestId('import-tag')).toHaveTextContent(
      'フォルダは読み込めません',
    );
    act(() => files.drop(['gt.wav'], { x: 1200, y: 100 }));
    await waitFor(() => expect(files.batches.size).toBe(0));
    expect(store.get()).toBe(TEXT);
  });

  it('puts picked files at the beat the playhead is in (Ctrl+Shift+I)', async () => {
    const files = createFakeImports();
    const { store } = await importing(files);
    files.nextPick = ['take.wav'];
    fireEvent.keyDown(document.body, {
      code: 'KeyI',
      key: 'I',
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => expect(store.get()).toContain('bar: 2.2'));
    expect(store.get()).toContain('{x_track: a3 | take | audio}');
  });

  it('asks about a damaged file, lists the ones it could not read', async () => {
    const files = createFakeImports({
      'cut.mp3': { damage: { cutAt: 238 } },
      'notes.txt': { failed: 'unsupported' },
    });
    const { user, store } = await importing(files);
    under(null);
    act(() => files.drop(['cut.mp3', 'notes.txt'], BAR_3));
    const results = await screen.findByTestId('import-results');
    expect(results).toHaveTextContent('3:58 で途切れています');
    expect(
      within(results).getByTestId('import-result-notes.txt'),
    ).toHaveTextContent('対応していない形式です');
    expect(screen.getByTestId('import-file-cut.mp3')).toHaveAccessibleName(
      'cut.mp3：壊れた所があります · 返事を待っています（まだ曲に入っていません）',
    );
    expect(store.get()).toBe(TEXT);
    await user.click(
      screen.getByRole('button', { name: 'cut.mp3をそれでも置く' }),
    );
    await waitFor(() =>
      expect(store.get()).toContain('{x_track: a3 | cut | audio}'),
    );
    expect(screen.queryByTestId('import-file-cut.mp3')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('import-results-close'));
    expect(screen.queryByTestId('import-results')).not.toBeInTheDocument();
  });

  it('has no import without the commands (the web app)', () => {
    setup();
    expect(screen.queryByTestId('arrange-import')).not.toBeInTheDocument();
  });
});
