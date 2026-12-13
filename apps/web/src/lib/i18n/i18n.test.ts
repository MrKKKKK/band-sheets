import { describe, expect, it } from 'vitest';
import {
  createTranslate,
  fallbackLocale,
  format,
  missingKeys,
  resolveLocale,
  type Catalog,
  type Locale,
} from './i18n';

const ja: Catalog = {
  'settings.title': '設定',
  'settings.close': '閉じる',
};
const catalogs = (en: Catalog): Record<Locale, Catalog> => ({ ja, en });

describe('format', () => {
  it('fills {name} parameters and leaves unknown ones', () => {
    expect(
      format('「{title}」・{when}', { title: '帰り道', when: '今日' }),
    ).toBe('「帰り道」・今日');
    expect(format('{count} 件', { count: 3 })).toBe('3 件');
    expect(format('{a}{b}', { a: 'x' })).toBe('x{b}');
    expect(format('{a}')).toBe('{a}');
  });
});

describe('createTranslate', () => {
  it('reads Japanese', () => {
    const t = createTranslate('ja');
    expect(
      t('startOffer.message', { title: '帰り道', when: '今日 14:32' }),
    ).toBe('「帰り道」・最後に開いたのは 今日 14:32');
  });

  it('falls back to Japanese while English is incomplete', () => {
    const t = createTranslate('en', catalogs({ 'settings.title': 'Settings' }));
    expect(t('settings.title')).toBe('Settings');
    expect(t('settings.close')).toBe('閉じる');
  });

  it('treats an empty value as missing', () => {
    const t = createTranslate('en', catalogs({ 'settings.title': '' }));
    expect(t('settings.title')).toBe('設定');
  });
});

describe('fallbackLocale', () => {
  it('is Japanese until English has every key of ja.json, then English', () => {
    expect(fallbackLocale(catalogs({}))).toBe('ja');
    const full = Object.fromEntries(
      missingKeys({}).map((k) => [k, `en:${k}`]),
    ) as Catalog;
    expect(missingKeys(full)).toEqual([]);
    expect(fallbackLocale({ ja, en: full })).toBe('en');
  });
});

describe('resolveLocale', () => {
  it('takes the choice, or the first OS language we have', () => {
    expect(resolveLocale('en', ['ja-JP'])).toBe('en');
    expect(resolveLocale('system', ['ja-JP', 'en-US'])).toBe('ja');
    expect(resolveLocale('system', ['fr-FR', 'en-GB'])).toBe('en');
    expect(resolveLocale('system', ['fr-FR'])).toBe('en');
    expect(resolveLocale('system', [])).toBe('en');
  });
});
