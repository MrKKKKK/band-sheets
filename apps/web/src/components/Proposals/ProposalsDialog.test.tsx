import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ProposalActions } from '../../hooks/useDeviceSync';
import type { ProposalState } from '../../lib/sync/editorSync';
import { MEMBER_STATE, OWNER_STATE } from './fixtures';
import { ProposalsDialog } from './ProposalsDialog';

function actions(): ProposalActions {
  return {
    send: vi.fn(() => Promise.resolve()),
    unsend: vi.fn(() => Promise.resolve()),
    revert: vi.fn(() => Promise.resolve()),
    decide: vi.fn(() => Promise.resolve()),
    adoptMine: vi.fn(() => Promise.resolve()),
  };
}

function setup(state: ProposalState, autoAdopt = true) {
  const a = actions();
  const onAutoAdopt = vi.fn();
  const onShowMine = vi.fn();
  render(
    <ProposalsDialog
      state={state}
      actions={a}
      autoAdopt={autoAdopt}
      onAutoAdopt={onAutoAdopt}
      unseen={state.results}
      onShowMine={onShowMine}
      onClose={vi.fn()}
    />,
  );
  return { a, onAutoAdopt, onShowMine, dialog: screen.getByRole('dialog') };
}

describe('ProposalsDialog', () => {
  it('counts the results as seen only once 「自分の提案」 is shown', async () => {
    const user = userEvent.setup();
    const { onShowMine, dialog } = setup(OWNER_STATE);
    expect(onShowMine).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('tab', { name: /^自分の提案/ }));
    expect(onShowMine).toHaveBeenCalled();
  });

  it('adopts the chosen blocks of a proposal with a message', async () => {
    const user = userEvent.setup();
    const { a, dialog } = setup(OWNER_STATE);
    expect(
      within(dialog).getByRole('tab', { name: '届いた提案 2' }),
    ).toHaveAttribute('aria-selected', 'true');
    // Both start chosen; leave the new bridge out.
    await user.click(within(dialog).getByRole('checkbox', { name: 'Cメロ' }));
    await user.type(within(dialog).getByLabelText(/一言/), 'G7 のほうがいいね');
    await user.click(
      within(dialog).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    expect(a.decide).toHaveBeenCalledWith(
      'wtablet',
      ['chorus'],
      true,
      'G7 のほうがいいね',
    );
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      '1 か所を本線に取り込みました。',
    );
  });

  it('declines, and refuses a message longer than 100 characters', async () => {
    const user = userEvent.setup();
    const { a, dialog } = setup(OWNER_STATE);
    const input = within(dialog).getByLabelText(/一言/);
    await user.click(input);
    await user.paste('あ'.repeat(101));
    expect(within(dialog).getByText('一言は 100 文字までです。')).toBeVisible();
    expect(
      within(dialog).getByRole('button', { name: '見送る' }),
    ).toBeDisabled();
    await user.clear(input);
    await user.click(within(dialog).getByRole('button', { name: '見送る' }));
    expect(a.decide).toHaveBeenCalledWith(
      'wtablet',
      ['chorus', 'bridge'],
      false,
      '',
    );
  });

  it('shows a member only their own proposals, the verdict and its message', async () => {
    const user = userEvent.setup();
    const { a, dialog } = setup(MEMBER_STATE);
    expect(
      within(dialog).queryByRole('tab', { name: /届いた提案/ }),
    ).toBeNull();
    expect(
      within(dialog).queryByRole('checkbox', { name: /自動で本線/ }),
    ).toBeNull();
    const results = within(dialog).getByRole('region', {
      name: '送った提案の結果',
    });
    expect(results).toHaveTextContent('新着');
    expect(results).toHaveTextContent('見送られました');
    expect(results).toHaveTextContent('サビは明るいままにしたい');

    await user.click(
      within(dialog).getByRole('button', { name: '選んだ 1 か所を本線に提案' }),
    );
    expect(a.send).toHaveBeenCalledWith(['verse']);
    await user.click(
      within(dialog).getByRole('button', { name: '本線に戻す' }),
    );
    expect(a.revert).toHaveBeenCalledWith(['chorus']);
  });

  it('lets a mainline device turn 「自動で採用」 off and put blocks in itself', async () => {
    const user = userEvent.setup();
    const state: ProposalState = {
      ...OWNER_STATE,
      inbox: [],
      mine: [MEMBER_STATE.mine[0]],
      results: [],
    };
    const { a, onAutoAdopt, dialog } = setup(state, false);
    await user.click(within(dialog).getByRole('tab', { name: '自分の提案 1' }));
    const box = within(dialog).getByRole('checkbox', {
      name: 'この端末の編集を自動で本線に入れる',
    });
    expect(box).not.toBeChecked();
    expect(
      within(dialog).getByText(/この端末の編集は自分のレイヤーに保存されます/),
    ).toBeInTheDocument();
    await user.click(box);
    expect(onAutoAdopt).toHaveBeenCalledWith(true);
    await user.click(
      within(dialog).getByRole('button', {
        name: '選んだ 1 か所を本線に入れる',
      }),
    );
    expect(a.adoptMine).toHaveBeenCalledWith(['verse']);
  });

  it('says it failed when an action throws', async () => {
    const user = userEvent.setup();
    const a = actions();
    a.decide = vi.fn(() => Promise.reject(new Error('x')));
    render(
      <ProposalsDialog
        state={OWNER_STATE}
        actions={a}
        autoAdopt
        onAutoAdopt={vi.fn()}
        unseen={[]}
        onClose={vi.fn()}
      />,
    );
    await user.click(screen.getByRole('button', { name: '見送る' }));
    expect(
      await screen.findAllByText('できませんでした。もう一度お試しください。'),
    ).not.toHaveLength(0);
  });
});
