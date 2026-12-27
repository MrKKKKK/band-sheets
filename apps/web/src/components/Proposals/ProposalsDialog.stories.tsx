import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { MEMBER_STATE, ORDER_STATE, OWNER_STATE } from './fixtures';
import { ProposalsDialog } from './ProposalsDialog';

const meta = {
  title: 'Dialog/ProposalsDialog',
  component: ProposalsDialog,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: {
    state: OWNER_STATE,
    actions: {
      send: fn(() => Promise.resolve()),
      unsend: fn(() => Promise.resolve()),
      revert: fn(() => Promise.resolve()),
      decide: fn(() => Promise.resolve()),
      adoptMine: fn(() => Promise.resolve()),
    },
    autoAdopt: true,
    onAutoAdopt: fn(),
    unseen: [],
    onClose: fn(),
  },
} satisfies Meta<typeof ProposalsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A mainline device: a proposal from the tablet waits in the inbox. */
export const Inbox: Story = {
  play: async ({ args }) => {
    const dialog = within(document.body).getByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: '選んだ 2 か所を本線に取り込む',
      }),
    );
    await expect(args.actions.decide).toHaveBeenCalledWith(
      'wtablet',
      ['chorus', 'bridge'],
      true,
      '',
    );
  },
};

/** A member: one block not sent yet, one declined with a message. */
export const Member: Story = {
  args: { state: MEMBER_STATE, unseen: MEMBER_STATE.results },
};

/** Nothing waiting and nothing changed. */
export const Empty: Story = {
  args: {
    state: { ...OWNER_STATE, inbox: [] },
  },
};

/** A new order of the song's sections (#269), as one item. */
export const NewForm: Story = {
  args: { state: ORDER_STATE },
  play: async ({ args }) => {
    const dialog = within(document.body).getByRole('dialog');
    await expect(
      within(dialog).getByText('曲の構成（セクションの順番）'),
    ).toBeVisible();
    await expect(within(dialog).getByText('並べ替え')).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: '選んだ 1 か所を本線に取り込む',
      }),
    );
    await expect(args.actions.decide).toHaveBeenCalledWith(
      'wtablet',
      ['order:form'],
      true,
      '',
    );
  },
};
