import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SyncConflict } from '../../lib/sync/syncTypes';
import { VersionPickerDialog } from './VersionPickerDialog';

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

function setup(onChoose = vi.fn(() => Promise.resolve())) {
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

  it('keeps the place when choosing fails', async () => {
    const { dialog } = setup(vi.fn(() => Promise.reject(new Error('x'))));
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'もう一方のバージョンにする',
      }),
    );
    expect(
      within(dialog).getByText('選べませんでした。もう一度お試しください。'),
    ).toBeInTheDocument();
    expect(within(dialog).getByText('1 / 2 か所')).toBeInTheDocument();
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
