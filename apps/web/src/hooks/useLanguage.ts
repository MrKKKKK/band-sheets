import { useContext } from 'react';
import { I18nContext, type I18n } from '../lib/i18n/i18nContext';

/** The display language and how to change it (`I18nProvider`). */
export function useLanguage(): Pick<
  I18n,
  'locale' | 'language' | 'setLanguage'
> {
  const { locale, language, setLanguage } = useContext(I18nContext);
  return { locale, language, setLanguage };
}
