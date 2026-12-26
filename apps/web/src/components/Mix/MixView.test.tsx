import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MixView, type MixViewProps } from './MixView';
import { createSongTextStore } from '../../lib/engine/songText';
import type { EngineMeters } from '../../lib/engine/engine';

const TEXT = [
  '{title: テスト}',
  '{start_of_part: Bass}',
  '\\section "A"',
  ':1 C2',
  '{end_of_part}',
  '{x_track: a1 | 歌 | audio}',
  '{x_track: rv | リバーブ | return}',
  '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -12}',
  '',
].join('\n');

function setup(over: Partial<MixViewProps> = {}, text = TEXT) {
  const store = createSongTextStore();
  store.set(text);
  store.setEditor((change) => {
    store.set(change(store.get()!));
    return true;
  });
  const props: MixViewProps = {
    songText: store,
    meters: null,
    project: 'workspace',
    recording: false,
    onPreview: vi.fn(),
    mutes: {},
    onMutes: vi.fn(),
    trackMutes: {},
    onTrackMutes: vi.fn(),
    solo: [],
    onSolo: vi.fn(),
    returnMutes: {},
    onReturnMutes: vi.fn(),
    masterMute: false,
    onMasterMute: vi.fn(),
    selected: null,
    onSelect: vi.fn(),
    ...over,
  };
  const user = userEvent.setup();
  const view = render(<MixView {...props} />);
  return { user, props, store, view };
}

const lines = (text: string | null) =>
  (text ?? '').split('\n').filter((l) => l.startsWith('{x_mix'));

describe('MixView', () => {
  it('shows a strip per track and part, then the returns and the master', () => {
    setup();
    const mixer = screen.getByRole('group', { name: 'ミキサー' });
    const names = within(mixer)
      .getAllByRole('group')
      .filter((g) => g.dataset.testid?.startsWith('strip-'))
      .map((g) => g.getAttribute('aria-label'));
    expect(names).toEqual(['歌', 'Bass', 'リバーブ', 'マスター']);
    const fader = screen.getByRole('slider', { name: '歌のフェーダー' });
    expect(fader).toHaveAttribute('aria-valuetext', '−3.5 dB');
    expect(screen.getByRole('slider', { name: '歌のパン' })).toHaveAttribute(
      'aria-valuetext',
      'L20',
    );
    expect(
      screen.getByRole('slider', { name: '歌からリバーブへのセンド' }),
    ).toHaveAttribute('aria-valuetext', '−12.0 dB');
    // Returns send nothing and have no S; the master has no pan either.
    const ret = screen.getByTestId('strip-return:rv');
    expect(within(ret).queryAllByRole('slider')).toHaveLength(2);
    expect(within(ret).queryByRole('button', { name: /ソロ/ })).toBeNull();
    const master = screen.getByTestId('strip-master');
    expect(within(master).getAllByRole('slider')).toHaveLength(1);
  });

  it('sends a fader to the engine while it moves and writes it once when let go', () => {
    const { props, store } = setup();
    const fader = screen.getByRole('slider', { name: '歌のフェーダー' });
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    expect(props.onPreview).toHaveBeenLastCalledWith({
      kind: 'track',
      id: 'a1',
      gain: -2.5,
      pan: -0.2,
      sends: { rv: -12 },
    });
    expect(lines(store.get())).toEqual([
      '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -12}',
    ]);
    fireEvent.keyUp(fader, { key: 'ArrowUp' });
    expect(lines(store.get())).toEqual([
      '{x_mix: track:a1 | gain: -2.5 | pan: L20 | send: rv -12}',
    ]);
    expect(fader).toHaveAttribute('aria-valuetext', '−2.5 dB');
    expect(screen.getByTestId('mix-live')).toHaveTextContent(
      '歌のフェーダーを −2.5 dB にしました',
    );
  });

  it('writes a new line for a strip that has none, after the other mix lines', () => {
    const { props, store } = setup();
    const pan = screen.getByRole('slider', { name: 'Bassのパン' });
    fireEvent.keyDown(pan, { key: 'PageUp' });
    fireEvent.keyUp(pan, { key: 'PageUp' });
    expect(props.onPreview).toHaveBeenCalledWith({
      kind: 'part',
      id: 'Bass',
      gain: 0,
      pan: 0.2,
      sends: {},
    });
    expect(lines(store.get())).toEqual([
      '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -12}',
      '{x_mix: part:Bass | pan: R20}',
    ]);
  });

  it('turns a send off at the bottom and the master up to +6 dB', () => {
    const { props, store } = setup();
    const send = screen.getByRole('slider', {
      name: '歌からリバーブへのセンド',
    });
    fireEvent.keyDown(send, { key: 'Home' });
    fireEvent.keyUp(send, { key: 'Home' });
    expect(lines(store.get())[0]).toBe(
      '{x_mix: track:a1 | gain: -3.5 | pan: L20}',
    );
    const master = screen.getByRole('slider', { name: 'マスターのフェーダー' });
    // A drag far up stops at the top.
    fireEvent.pointerDown(master, { button: 0, clientX: 0, clientY: 300 });
    fireEvent.pointerMove(master, { clientX: 0, clientY: 0 });
    expect(props.onPreview).toHaveBeenLastCalledWith({
      kind: 'master',
      gain: 6,
    });
    fireEvent.pointerUp(master);
    expect(lines(store.get())).toContain('{x_mix: master | gain: 6}');
  });

  it('gives the engine the text’s values back when a move changes nothing', () => {
    const { props, store } = setup();
    const before = store.get();
    const fader = screen.getByRole('slider', { name: '歌のフェーダー' });
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    fireEvent.keyDown(fader, { key: 'ArrowDown' });
    fireEvent.keyUp(fader, { key: 'ArrowDown' });
    expect(store.get()).toBe(before);
    expect(props.onPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'a1', gain: -3.5 }),
    );
  });

  it('writes nothing while a take is being recorded', () => {
    const { store } = setup({ recording: true });
    const before = store.get();
    const fader = screen.getByRole('slider', { name: '歌のフェーダー' });
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    fireEvent.keyUp(fader, { key: 'ArrowUp' });
    expect(store.get()).toBe(before);
    expect(fader).toHaveAttribute('aria-valuetext', '−3.5 dB');
    expect(screen.getByTestId('mix-live')).toHaveTextContent('録音中');
  });

  it('puts a control back to its default on a double click', () => {
    const { store } = setup();
    fireEvent.doubleClick(screen.getByRole('slider', { name: '歌のパン' }));
    expect(lines(store.get())[0]).toBe(
      '{x_mix: track:a1 | gain: -3.5 | pan: C | send: rv -12}',
    );
  });

  it('shares M and S with the arrange view; returns and the master have their own M', async () => {
    const { user, props } = setup({ solo: ['part:Bass'] });
    await user.click(screen.getByRole('button', { name: '歌をミュート' }));
    expect(props.onTrackMutes).toHaveBeenCalledWith({ a1: true });
    await user.click(screen.getByRole('button', { name: 'Bassをミュート' }));
    expect(props.onMutes).toHaveBeenCalledWith({ Bass: true });
    await user.click(screen.getByRole('button', { name: 'Bassをソロ' }));
    expect(props.onSolo).toHaveBeenCalledWith([]);
    await user.click(screen.getByRole('button', { name: '歌をソロ' }));
    expect(props.onSolo).toHaveBeenCalledWith(['part:Bass', 'track:a1']);
    await user.click(
      screen.getByRole('button', { name: 'リバーブをミュート' }),
    );
    expect(props.onReturnMutes).toHaveBeenCalledWith({ rv: true });
    await user.click(
      screen.getByRole('button', { name: 'マスターをミュート' }),
    );
    expect(props.onMasterMute).toHaveBeenCalledWith(true);
  });

  it('shows the meters of the song’s channels', () => {
    const meters = {
      projects: { workspace: [0.5, 0.25] },
      channels: { workspace: { track: { a1: [1, 0.001] } } },
    } as unknown as EngineMeters;
    setup({ meters });
    const fills = (key: string) =>
      [
        ...screen
          .getByTestId(`strip-${key}`)
          .querySelectorAll('[class*="meterFill"]'),
      ].map((el) => (el as HTMLElement).style.height);
    expect(fills('track:a1')).toEqual(['100%', '0%']);
    expect(fills('part:Bass')).toEqual(['0%', '0%']);
    expect(parseFloat(fills('master')[0])).toBeCloseTo(90, 0);
  });

  it('shows the chosen strip’s channel on the right', async () => {
    const { user, props, view } = setup();
    expect(screen.getByTestId('mix-detail')).toHaveTextContent(
      'ストリップの名前を押すと',
    );
    await user.click(
      screen.getByRole('button', { name: '歌', pressed: false }),
    );
    expect(props.onSelect).toHaveBeenCalledWith('track:a1');
    view.rerender(<MixView {...props} selected="track:a1" />);
    const detail = screen.getByTestId('mix-detail');
    expect(
      within(detail).getByRole('heading', { name: 'チャンネル · 歌' }),
    ).toBeInTheDocument();
    expect(detail).toHaveTextContent('フェーダー−3.5 dB');
    expect(detail).toHaveTextContent('センド（リバーブ）−12.0 dB');
    expect(detail).toHaveTextContent('D7-3 から');
  });

  it('sends at most +12 dB, whatever the line says', () => {
    const { props } = setup(
      {},
      TEXT.replace(
        '{x_mix: track:a1 | gain: -3.5 | pan: L20 | send: rv -12}',
        '{x_mix: track:a1 | gain: 20 | send: rv 15}',
      ),
    );
    const pan = screen.getByRole('slider', { name: '歌のパン' });
    fireEvent.keyDown(pan, { key: 'ArrowRight' });
    expect(props.onPreview).toHaveBeenLastCalledWith({
      kind: 'track',
      id: 'a1',
      gain: 12,
      pan: 0.05,
      sends: { rv: 12 },
    });
    // The slider says where it is within its range.
    expect(
      screen.getByRole('slider', { name: '歌のフェーダー' }),
    ).toHaveAttribute('aria-valuenow', '12');
  });

  it('writes a value when the control loses focus mid-move', () => {
    const { store } = setup();
    const fader = screen.getByRole('slider', { name: '歌のフェーダー' });
    fireEvent.keyDown(fader, { key: 'ArrowDown' });
    fireEvent.blur(fader);
    expect(lines(store.get())[0]).toBe(
      '{x_mix: track:a1 | gain: -4 | pan: L20 | send: rv -12}',
    );
  });

  it('reads a return named like an Object method as off and unmuted', () => {
    const meters = {
      projects: { workspace: [0, 0] },
      channels: { workspace: { return: { other: [0.5, 0.5] } } },
    } as unknown as EngineMeters;
    setup(
      { meters },
      `{title: S}
{x_track: a1 | 歌 | audio}
{x_track: toString | リバーブ | return}
`,
    );
    expect(
      screen.getByRole('slider', { name: '歌からリバーブへのセンド' }),
    ).toHaveAttribute('aria-valuetext', 'オフ');
    expect(
      screen.getByRole('button', { name: 'リバーブをミュート' }),
    ).toHaveAttribute('aria-pressed', 'false');
  });

  it('says a setlist has no mix', () => {
    setup({ isSet: true });
    expect(screen.getByTestId('mix')).toHaveTextContent(
      'セットリストには MIX がありません',
    );
  });
});
