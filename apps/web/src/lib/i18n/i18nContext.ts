import { createContext } from 'react';
import {
  createTranslate,
  type LanguageChoice,
  type Locale,
  type Translate,
} from './i18n';

export type I18n = {
  locale: Locale;
  t: Translate;
  /** The person's choice (settings); 'system' follows the OS. */
  language: LanguageChoice;
  /** Saves the choice on this device and shows it at once. */
  setLanguage: (choice: LanguageChoice) => void;
};

/** Without a provider: Japanese, no choice to change (stories, tests). */
export const I18nContext = createContext<I18n>({
  locale: 'ja',
  t: createTranslate('ja'),
  language: 'ja',
  setLanguage: () => {},
});
