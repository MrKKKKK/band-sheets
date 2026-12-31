import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';

function Stacked({ onOuterClose }: { onOuterClose: () => void }) {
  const [inner, setInner] = useState(false);
  return (
    <Dialog open onClose={onOuterClose} title="設定">
      <button type="button" onClick={() => setInner(true)}>
        確かめる
      </button>
      {inner ? (
        <Dialog open onClose={() => setInner(false)} title="確認">
          <button type="button">はい</button>
        </Dialog>
      ) : null}
    </Dialog>
  );
}

describe('Dialog', () => {
  it('keeps Tab inside when it begins with radio buttons', async () => {
    const user = userEvent.setup();
    render(
      <Dialog open onClose={vi.fn()} title="選ぶ">
        <input type="radio" name="x" aria-label="A" />
        <input type="radio" name="x" aria-label="B" defaultChecked />
        <button type="button">閉じる</button>
      </Dialog>,
    );
    const b = screen.getByRole('radio', { name: 'B' });
    expect(b).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: '閉じる' })).toHaveFocus();
    await user.tab();
    expect(b).toHaveFocus();
  });

  it('lets only the newest of stacked dialogs take Esc', async () => {
    const user = userEvent.setup();
    const onOuterClose = vi.fn();
    render(<Stacked onOuterClose={onOuterClose} />);
    await user.click(screen.getByRole('button', { name: '確かめる' }));
    expect(screen.getByRole('dialog', { name: '確認' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '確認' })).toBeNull();
    expect(onOuterClose).not.toHaveBeenCalled();
    // Focus goes back into the settings, which now take Esc again.
    expect(screen.getByRole('button', { name: '確かめる' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onOuterClose).toHaveBeenCalledTimes(1);
  });
});
