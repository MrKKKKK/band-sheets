import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AuditionState, VersionPlayer } from '../../lib/engine/audition';
import type { SyncConflict } from '../../lib/sync/syncTypes';
import {
  VersionPickerDialog,
  type VersionPickerDialogProps,
} from './VersionPickerDialog';

const CONFLICTS: SyncConflict[] = [
  {
    id: 'chart',
    place: 'chart',
    label: 'サビ',
    candidates: [
      '{start_of_chorus: サビ}\n[F]いつまでも [G]歌って\n{end_of_chorus}\n',
      '{start_of_chorus: サビ}\n[F]いつまでも [G7]歌って\n{end_of_chorus}\n',
    ],
  },
  {
    id: 'meta',
    place: 'meta',
    candidates: ['{tempo: 120}\n', '{tempo: 126}\n'],
  },
];

function setup(
  onChoose: VersionPickerDialogProps['onChoose'] = vi.fn(() =>
    Promise.resolve('chosen' as const),
  ),
) {
  const onClose = vi.fn();
  render(
    <VersionPickerDialog
      conflicts={CONFLICTS}
      onChoose={onChoose}
      onClose={onClose}
    />,
  );
  return { onChoose, onClose, dialog: screen.getByRole('dialog') };
}

describe('an audio clip (D14)', () => {
  const line = (rest: string) =>
    `{x_clip: take-3 | v1 | ${'a'.repeat(64)}.wav | rate: 48000 | bar: 1.1 | in: 0 | len: 96000${rest}}\n`;
  const candidates = [line(''), line(' | gain: 3')];
  const conflict: SyncConflict = {
    id: 'clip',
    place: 'clip',
    label: 'take-3',
    candidates,
  };

  it('keeps the version picked; there is no 「両方残す」', async () => {
    const onChoose = vi.fn().mockResolvedValue('chosen');
    render(
      <VersionPickerDialog
        conflicts={[conflict]}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    const second = screen.getByTestId('clip-version-1');
    expect(
      within(second).getByText('+3.0 dB', { exact: false }).parentElement,
    ).toHaveAttribute('data-changed');
    expect(
      screen.getByRole('radio', { name: /案B/ }),
    ).toHaveAccessibleDescription(/\+3\.0 dB（違うところ）/);
    expect(screen.queryByRole('button', { name: '両方残す' })).toBeNull();
    expect(screen.queryByRole('button', { name: /聞く/ })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: /案B/ }));
    await userEvent.click(screen.getByRole('button', { name: '案B を残す' }));
    expect(onChoose).toHaveBeenCalledWith('clip', candidates[1]);
    expect(await screen.findByText('すべて選びました')).toBeInTheDocument();
  });

  it('can be chosen while the engine does not run', async () => {
    const peaks = vi.fn().mockRejectedValue(new Error('not running'));
    render(
      <VersionPickerDialog
        conflicts={[conflict]}
        onChoose={vi.fn()}
        onClose={vi.fn()}
        engine={{ midiNotes: vi.fn(), peaks }}
      />,
    );
    expect(await screen.findAllByText(/波形はまだ出せません/)).toHaveLength(2);
    expect(screen.getByRole('button', { name: '案A を残す' })).toBeEnabled();
  });
});

describe('a MIDI clip (D11)', () => {
  const line = (file: string) =>
    `{x_clip: midi-3 | m1 | ${file.repeat(64)}.mid | bar: 1.1 | in: 0 | len: 960}\n`;
  const conflict = (candidates: string[]): SyncConflict => ({
    id: 'clip',
    place: 'clip',
    label: 'midi-3',
    candidates,
  });
  const show = (candidates: string[], onChoose = vi.fn()) => {
    onChoose.mockResolvedValue('chosen');
    render(
      <VersionPickerDialog
        conflicts={[conflict(candidates), CONFLICTS[1]]}
        onChoose={onChoose}
        onClose={vi.fn()}
      />,
    );
    return onChoose;
  };

  it('keeps the other version too, or only the chosen one', async () => {
    const onChoose = show([line('a'), line('b')]);
    // Without the desktop app there are no notes, but the choice is there.
    expect(screen.getAllByText(/デスクトップ版で見られます/)).toHaveLength(2);
    await userEvent.click(screen.getByRole('radio', { name: /案B/ }));
    await userEvent.click(screen.getByRole('button', { name: '両方残す' }));
    expect(onChoose).toHaveBeenCalledWith('clip', line('b'), [line('a')]);
    expect(screen.getByRole('status')).toHaveTextContent(
      'MIDI クリップ midi-3: 案B が鳴ります。もう一方は消音のクリップとして残しました。次は曲の情報です。',
    );
    await userEvent.click(screen.getByRole('button', { name: '‹ 前の箇所' }));
    expect(screen.getByText('この案にしました')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '両方残す' }),
    ).not.toBeInTheDocument();
  });

  it('plays one version alone; a choice stops it', async () => {
    let state: AuditionState = { ready: true, playing: null, error: null };
    let changed = () => {};
    const set = (over: Partial<AuditionState>) =>
      act(() => {
        state = { ...state, ...over };
        changed();
      });
    const player: VersionPlayer = {
      get: () => state,
      subscribe: (l) => {
        changed = l;
        return () => {};
      },
      play: vi.fn(),
      stop: vi.fn(),
      attach: vi.fn(),
      setReady: vi.fn(),
    };
    render(
      <VersionPickerDialog
        conflicts={[conflict([line('a'), line('b')])]}
        onChoose={vi.fn(() => Promise.resolve('chosen' as const))}
        onClose={vi.fn()}
        engine={{ midiNotes: async () => ({ notes: [[0, 480, 60, 90]] }) }}
        player={player}
      />,
    );
    const button = await screen.findByRole('button', {
      name: '案B: ▶ これを聞く',
    });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    expect(player.play).toHaveBeenCalledWith(line('b').trim());
    set({ playing: line('b').trim() });
    await userEvent.click(
      screen.getByRole('button', { name: '案B: ■ 止める' }),
    );
    expect(player.stop).toHaveBeenCalledTimes(1);
    set({ playing: null, error: 'cannot' });
    expect(screen.getByRole('status')).toHaveTextContent(
      'この案は鳴らせません',
    );
    await userEvent.click(screen.getByRole('button', { name: '両方残す' }));
    expect(player.stop).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole('button', { name: /これを聞く/ }),
    ).not.toBeInTheDocument();
  });

  it('only the chosen one', async () => {
    const onChoose = show([line('a'), line('b')]);
    await userEvent.click(screen.getByRole('button', { name: '案A を残す' }));
    expect(onChoose).toHaveBeenCalledWith('clip', line('a'));
  });

  it('is chosen as any line when only the place differs', () => {
    show([line('a'), line('a').replace('1.1', '2.1')]);
    expect(
      screen.queryByRole('button', { name: '両方残す' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'もう一方のバージョンにする' }),
    ).toBeInTheDocument();
  });
});

describe('VersionPickerDialog', () => {
  it('shows one place at a time, both versions side by side', () => {
    const { dialog } = setup();
    expect(dialog).toHaveAccessibleName(
      '別の端末で更新されたバージョンを見比べる',
    );
    expect(
      within(dialog).getByRole('heading', { level: 3, name: 'サビ' }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('1 / 2 か所')).toBeInTheDocument();
    const other = within(dialog).getByRole('region', {
      name: 'もう一方のバージョン',
    });
    expect(within(other).getByText('G7')).toBeInTheDocument();
    expect(
      within(dialog).getByText('まだ選んでいない箇所: 2'),
    ).toBeInTheDocument();
  });

  it('choosing settles the place and moves on to the next one', async () => {
    const { dialog, onChoose } = setup();
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'もう一方のバージョンにする',
      }),
    );
    expect(onChoose).toHaveBeenCalledWith('chart', CONFLICTS[0].candidates[1]);
    expect(
      within(dialog).getByRole('heading', { level: 3, name: '曲の情報' }),
    ).toHaveFocus();
    expect(within(dialog).getByText('2 / 2 か所')).toBeInTheDocument();
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'サビ: もう一方のバージョンにしました。次は曲の情報です。',
    );
    expect(within(dialog).getByText('126')).toBeInTheDocument();

    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'いま表示しているバージョンにする',
      }),
    );
    expect(within(dialog).getByText('すべて選びました')).toBeInTheDocument();
    expect(within(dialog).getByText('このバージョンにしました')).toBeVisible();
    expect(within(dialog).getAllByRole('status')).toHaveLength(1);

    await userEvent.click(
      within(dialog).getByRole('button', { name: '‹ 前の箇所' }),
    );
    expect(
      within(dialog).getByRole('button', {
        name: 'いま表示しているバージョンにする',
      }),
    ).toBeDisabled();
  });

  it('keeps the place when choosing fails, says so and keeps focus', async () => {
    const { dialog } = setup(vi.fn(() => Promise.reject(new Error('x'))));
    const button = within(dialog).getByRole('button', {
      name: 'もう一方のバージョンにする',
    });
    await userEvent.click(button);
    expect(
      within(dialog).getAllByText('選べませんでした。もう一度お試しください。'),
    ).toHaveLength(2); // shown, and said in the live region
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      '選べませんでした。もう一度お試しください。',
    );
    expect(button).toHaveFocus();
    expect(within(dialog).getByText('1 / 2 か所')).toBeInTheDocument();
  });

  it('cannot be closed or moved while a choice is running', async () => {
    let finish: (r: 'chosen') => void = () => {};
    const { dialog, onClose } = setup(
      vi.fn(() => new Promise<'chosen'>((r) => (finish = r))),
    );
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'もう一方のバージョンにする',
      }),
    );
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(
      within(dialog).getByRole('button', { name: 'あとで決める' }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: '次の箇所 ›' }),
    ).toBeDisabled();
    await act(async () => finish('chosen'));
    expect(within(dialog).getByText('2 / 2 か所')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a place that changed meanwhile says so and counts as done', async () => {
    const { dialog } = setup(vi.fn(() => Promise.resolve('stale' as const)));
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'もう一方のバージョンにする',
      }),
    );
    const text =
      'この箇所は、開いている間にほかの変更で変わりました。エディタに出ている内容が今のものです。';
    expect(within(dialog).getAllByText(text, { exact: false })).toHaveLength(2);
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      `サビ: ${text}`,
    );
    expect(within(dialog).getByText('1 / 2 か所')).toBeInTheDocument();
    expect(
      within(dialog).getByText('まだ選んでいない箇所: 1'),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', {
        name: 'いま表示しているバージョンにする',
      }),
    ).toBeDisabled();
  });

  it('Esc and 「あとで決める」 close it', async () => {
    const { dialog, onClose } = setup();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'あとで決める' }),
    );
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
