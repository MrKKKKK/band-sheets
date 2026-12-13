import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, fn, userEvent, within } from 'storybook/test';
import { I18nProvider } from '../I18nProvider/I18nProvider';
import { createMemoryStorage } from '../../lib/storage';
import { FirstRun, type FirstRunStep } from './FirstRun';

/** The screen with a folder picker that answers at once. */
function Host({
  initialStep,
  onDone,
}: {
  initialStep?: FirstRunStep;
  onDone: () => void;
}) {
  const [root, setRoot] = useState<string | null>(null);
  return (
    <I18nProvider storage={createMemoryStorage({})} systemLanguages={['ja']}>
      <FirstRun
        root={root}
        name="DESKTOP-7Q2"
        owner=""
        code="D-7F3K-Q9"
        initialStep={initialStep}
        onPickFolder={async () => {
          setRoot('G:\\マイドライブ\\ICE');
          return { path: 'G:\\マイドライブ\\ICE', songs: 12 };
        }}
        onClearFolder={async () => setRoot(null)}
        onSaveProfile={async () => {}}
        onDone={onDone}
      />
    </I18nProvider>
  );
}

const meta = {
  title: 'Desktop/FirstRun',
  component: Host,
  parameters: { a11y: { test: 'error' }, layout: 'fullscreen' },
  args: { onDone: fn() },
} satisfies Meta<typeof Host>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Language: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(
      c.getByRole('heading', { name: '表示する言語を選んでください' }),
    ).toBeVisible();
    expect(c.getByText('表示言語', { selector: 'li' })).toHaveAttribute(
      'aria-current',
      'step',
    );
  },
};

/** The canvas' step 2: a folder picked, its songs counted. */
export const Folder: Story = {
  args: { initialStep: 'folder' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const next = c.getByRole('button', { name: '次へ：端末の名前' });
    expect(next).toBeDisabled();
    await userEvent.click(c.getByRole('button', { name: 'フォルダを選ぶ…' }));
    expect(
      await c.findByText(
        'Google ドライブ（パソコン版）のフォルダ · 曲 12 が見つかりました',
      ),
    ).toBeVisible();
    expect(next).toBeEnabled();
  },
};

export const Device: Story = {
  args: { initialStep: 'device' },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    expect(c.getByTestId('first-run-code')).toHaveTextContent('D-7F3K-Q9');
    await userEvent.clear(c.getByLabelText('端末の名前'));
    expect(c.getByRole('button', { name: '次へ：オーディオ' })).toBeDisabled();
  },
};

export const Audio: Story = {
  args: { initialStep: 'audio' },
  play: async ({ canvasElement, args }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('button', { name: 'はじめる' }));
    expect(args.onDone).toHaveBeenCalled();
  },
};
