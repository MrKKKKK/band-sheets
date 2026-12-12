import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProposalsNotice } from './ProposalsNotice';

describe('ProposalsNotice', () => {
  it('shows nothing when nothing waits', () => {
    render(<ProposalsNotice waiting={0} results={0} onOpen={vi.fn()} />);
    expect(screen.queryByTestId('proposals-notice')).toBeNull();
  });

  it('tells a mainline device what it has not put in yet (#194)', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <ProposalsNotice
        waiting={0}
        results={0}
        pending={3}
        mainline
        onOpen={onOpen}
      />,
    );
    expect(
      screen.getByText('本線にまだ入れていない変更があります（3 か所）。'),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: '確かめて本線に入れる' }),
    );
    expect(onOpen).toHaveBeenCalledWith('mine');
  });

  it('offers a member to propose what differs from the mainline', async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(
      <ProposalsNotice waiting={0} results={0} pending={2} onOpen={onOpen} />,
    );
    expect(
      screen.getByText('本線と違うところがあります（2 か所）。'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '本線に提案する' }));
    expect(onOpen).toHaveBeenCalledWith('mine');
  });
});
