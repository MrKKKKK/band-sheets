/**
 * UI wording by key (L1, #219; docs/roadmap.md §0.5). The wording lives in
 * the repository's `locales/<locale>.json` (shared by the web and desktop
 * apps); `ja.json` is the source, `ja.context.json` tells translators where
 * each key shows. Gemini writes the other locales (L3).
 *
 * Rules:
 * - Never build a key from pieces: every key is written whole in the code,
 *   so the type and the tests can see it.
 * - A value may hold `{name}` parameters.
 * - A key a locale lacks falls back to Japanese until `en.json` has every
 *   key, then to English (docs/ice-decisions.md: untranslated → English).
 */

import en from '../../../../../locales/en.json';
import ja from '../../../../../locales/ja.json';

export type MessageKey = keyof typeof ja;
export type Locale = 'ja' | 'en';
export const LOCALES: readonly Locale[] = ['ja', 'en'];
/** What the person chose (settings): the OS's language, or one of ours. */
export type LanguageChoice = 'system' | Locale;

/**
 * The locale a choice shows. 'system' takes the first of the OS's
 * languages we have (`navigator.languages`), else English.
 */
export function resolveLocale(
  choice: LanguageChoice,
  systemLanguages: readonly string[],
): Locale {
  if (choice !== 'system') return choice;
  for (const tag of systemLanguages) {
    const base = tag.toLowerCase().split('-')[0];
    if ((LOCALES as readonly string[]).includes(base)) return base as Locale;
  }
  return 'en';
}
export type MessageParams = Record<string, string | number>;
export type Translate = (key: MessageKey, params?: MessageParams) => string;
export type Catalog = Partial<Record<MessageKey, string>>;

export const CATALOGS: Record<Locale, Catalog> = { ja, en: en as Catalog };

/** The keys of `ja.json` a catalog has no wording for. */
export function missingKeys(catalog: Catalog): MessageKey[] {
  return (Object.keys(ja) as MessageKey[]).filter(
    (key) => typeof catalog[key] !== 'string' || catalog[key] === '',
  );
}

/** Where a missing key is looked up: English once it is complete. */
export function fallbackLocale(
  catalogs: Record<Locale, Catalog> = CATALOGS,
): Locale {
  return missingKeys(catalogs.en).length === 0 ? 'en' : 'ja';
}

/** `{name}` → the parameter; an unknown name is left as written. */
export function format(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  );
}

export function createTranslate(
  locale: Locale,
  catalogs: Record<Locale, Catalog> = CATALOGS,
): Translate {
  const fallback = fallbackLocale(catalogs);
  return (key, params) =>
    format(
      catalogs[locale][key] ||
        catalogs[fallback][key] ||
        catalogs.ja[key] ||
        key,
      params,
    );
}
