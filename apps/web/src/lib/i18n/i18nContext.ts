import { createContext } from 'react';
import { createTranslate, type Locale, type Translate } from './i18n';

export type I18n = { locale: Locale; t: Translate };

/** Without a provider: Japanese (stories and tests need none). */
export const I18nContext = createContext<I18n>({
  locale: 'ja',
  t: createTranslate('ja'),
});
