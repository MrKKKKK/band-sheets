import { useContext } from 'react';
import { I18nContext } from '../lib/i18n/i18nContext';
import type { Translate } from '../lib/i18n/i18n';

/** The UI wording of the current locale (`I18nProvider`). */
export function useT(): Translate {
  return useContext(I18nContext).t;
}
