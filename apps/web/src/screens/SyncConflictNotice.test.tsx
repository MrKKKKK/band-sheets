import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SyncConflictNotice } from './SyncConflictNotice';

describe('SyncConflictNotice', () => {
  it('lists each place once, and is absent without conflicts', () => {
    const { rerender } = render(
      <SyncConflictNotice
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
    rerender(<SyncConflictNotice conflicts={[]} />);
    expect(screen.queryByTestId('sync-conflict-notice')).toBeNull();
  });
});
