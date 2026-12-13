import { render, screen } from '@testing-library/react';
import { useContext } from 'react';
import { describe, expect, it } from 'vitest';
import { useT } from '../../hooks/useT';
import { I18nContext } from '../../lib/i18n/i18nContext';
import { I18nProvider } from './I18nProvider';

function Probe() {
  const t = useT();
  const { locale } = useContext(I18nContext);
  return (
    <p>
      {locale}:{t('settings.title')}
    </p>
  );
}

describe('I18nProvider', () => {
  it('is Japanese without a provider', () => {
    render(<Probe />);
    expect(screen.getByText('ja:設定')).toBeInTheDocument();
  });

  it('switches the locale at once (missing English falls back)', () => {
    const { rerender } = render(
      <I18nProvider locale="ja">
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText('ja:設定')).toBeInTheDocument();
    rerender(
      <I18nProvider locale="en">
        <Probe />
      </I18nProvider>,
    );
    expect(screen.getByText(/^en:/)).toBeInTheDocument();
  });
});
