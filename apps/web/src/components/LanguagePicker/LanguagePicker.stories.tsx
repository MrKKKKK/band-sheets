import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { createMemoryStorage } from '../../lib/storage';
import { I18nProvider } from '../I18nProvider/I18nProvider';
import { LanguagePicker } from './LanguagePicker';

function Host({ dark }: { dark: boolean }) {
  return (
    <I18nProvider storage={createMemoryStorage({})} systemLanguages={['ja']}>
      <div
        style={{
          padding: 24,
          background: dark ? 'var(--frame-surface)' : undefined,
        }}
      >
        <LanguagePicker dark={dark} />
      </div>
    </I18nProvider>
  );
}

const meta = {
  title: 'Settings/LanguagePicker',
  component: Host,
  parameters: { a11y: { test: 'error' } },
  args: { dark: false },
} satisfies Meta<typeof Host>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Light: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(c.getByRole('radio', { name: 'English' }));
    expect(c.getByRole('radio', { name: 'English' })).toBeChecked();
    expect(c.getByTestId('language-en-note')).toBeVisible();
  },
};

export const Dark: Story = { args: { dark: true } };
