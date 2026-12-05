import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SyncConflictNotice } from './SyncConflictNotice';

describe('SyncConflictNotice', () => {
  it('lists each place once, opens the picker, and is absent without conflicts', async () => {
    const onPick = vi.fn();
    const { rerender } = render(
      <SyncConflictNotice
        onPick={onPick}
        conflicts={[
          { id: '1', place: 'chart', label: 'A', candidates: ['x', 'y'] },
          { id: '2', place: 'chart', label: 'A', candidates: ['x', 'y'] },
          { id: '3', place: 'meta', candidates: ['x', 'y'] },
        ]}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      '別の端末で更新されたバージョンがあります（A、曲の情報）',
    );
    await userEvent.click(
      screen.getByRole('button', { name: '見比べて選ぶ（3 か所）' }),
    );
    expect(onPick).toHaveBeenCalledOnce();
    rerender(<SyncConflictNotice conflicts={[]} onPick={onPick} />);
    expect(screen.queryByTestId('sync-conflict-notice')).toBeNull();
  });
});
