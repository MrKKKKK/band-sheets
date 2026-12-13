import { useMemo, type ReactNode } from 'react';
import { createTranslate, type Locale } from '../../lib/i18n/i18n';
import { I18nContext } from '../../lib/i18n/i18nContext';

/**
 * Gives the screens the wording of `locale` (#219). Changing it re-renders
 * them at once (no restart).
 */
export function I18nProvider({
  locale,
  children,
}: {
  locale: Locale;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ locale, t: createTranslate(locale) }),
    [locale],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
