import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  CATALOGS,
  createTranslate,
  fallbackLocale,
  missingKeys,
  resolveLocale,
  type LanguageChoice,
  type Locale,
} from '../../lib/i18n/i18n';
import { I18nContext } from '../../lib/i18n/i18nContext';
import {
  loadLanguage,
  saveLanguage,
  type KeyValueStorage,
} from '../../lib/storage';

const browserLanguages = (): readonly string[] =>
  typeof navigator === 'undefined'
    ? []
    : navigator.languages?.length
      ? navigator.languages
      : [navigator.language];

/**
 * Gives the screens the wording of this device's language (#219, #212):
 * the choice saved in `storage` (unset = the OS's), or a fixed `locale`
 * (tests). Changing it re-renders the screens at once (no restart). The
 * page's `lang` names the language its text is mostly in.
 */
export function I18nProvider({
  storage = null,
  locale: fixed,
  systemLanguages,
  children,
}: {
  storage?: KeyValueStorage | null;
  locale?: Locale;
  systemLanguages?: readonly string[];
  children: ReactNode;
}) {
  const [language, setChoice] = useState<LanguageChoice>(
    () => fixed ?? loadLanguage(storage),
  );
  const locale =
    fixed ?? resolveLocale(language, systemLanguages ?? browserLanguages());
  const value = useMemo(
    () => ({
      locale,
      t: createTranslate(locale),
      language,
      setLanguage: (choice: LanguageChoice) => {
        saveLanguage(storage, choice);
        setChoice(choice);
      },
    }),
    [locale, language, storage],
  );
  useEffect(() => {
    document.documentElement.lang =
      missingKeys(CATALOGS[locale]).length === 0 ? locale : fallbackLocale();
  }, [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}
