import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { useLanguage } from '../../hooks/useLanguage';
import { createMemoryStorage, LANGUAGE_KEY } from '../../lib/storage';
import { I18nProvider } from '../I18nProvider/I18nProvider';
import { LanguagePicker } from './LanguagePicker';

function Locale() {
  return <p data-testid="locale">{useLanguage().locale}</p>;
}

describe('LanguagePicker', () => {
  it('saves the choice on this device and shows it at once', async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({});
    render(
      <I18nProvider storage={storage} systemLanguages={['ja-JP']}>
        <LanguagePicker />
        <Locale />
      </I18nProvider>,
    );
    // Unset = the OS's language.
    expect(
      screen.getByRole('radio', { name: 'システムに合わせる' }),
    ).toBeChecked();
    expect(screen.getByTestId('locale')).toHaveTextContent('ja');

    await user.click(screen.getByRole('radio', { name: 'English' }));
    expect(storage.getItem(LANGUAGE_KEY)).toBe('en');
    expect(screen.getByTestId('locale')).toHaveTextContent('en');
    // English is not translated yet: the page still says Japanese.
    expect(document.documentElement.lang).toBe('ja');
    expect(screen.getByTestId('language-en-note')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: '日本語' }));
    expect(storage.getItem(LANGUAGE_KEY)).toBe('ja');
    expect(screen.queryByTestId('language-en-note')).toBeNull();
  });

  it('reads the saved choice', () => {
    render(
      <I18nProvider
        storage={createMemoryStorage({ [LANGUAGE_KEY]: 'en' })}
        systemLanguages={['ja-JP']}
      >
        <LanguagePicker />
        <Locale />
      </I18nProvider>,
    );
    expect(screen.getByRole('radio', { name: 'English' })).toBeChecked();
    expect(screen.getByTestId('locale')).toHaveTextContent('en');
  });
});
