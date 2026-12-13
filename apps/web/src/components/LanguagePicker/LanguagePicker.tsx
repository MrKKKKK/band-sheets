import { useId } from 'react';
import { useLanguage } from '../../hooks/useLanguage';
import { useT } from '../../hooks/useT';
import {
  CATALOGS,
  missingKeys,
  type LanguageChoice,
} from '../../lib/i18n/i18n';
import styles from './LanguagePicker.module.css';

const CHOICES: readonly LanguageChoice[] = ['system', 'ja', 'en'];

/**
 * The display language (#212; first-run setup and 設定 › 一般・言語): saved
 * on this device and shown at once. `dark` = on the desktop's dark frame.
 */
export function LanguagePicker({ dark = false }: { dark?: boolean }) {
  const t = useT();
  const { language, setLanguage } = useLanguage();
  const name = useId();
  const label = (c: LanguageChoice) =>
    c === 'system'
      ? t('language.system')
      : c === 'ja'
        ? t('language.ja')
        : t('language.en');
  const enIncomplete = missingKeys(CATALOGS.en).length > 0;
  return (
    <fieldset className={`${styles.picker} ${dark ? styles.dark : ''}`}>
      <legend className={styles.legend}>{t('language.legend')}</legend>
      <p className={styles.lead}>{t('language.lead')}</p>
      <div className={styles.choices}>
        {CHOICES.map((c) => (
          <label
            key={c}
            className={`${styles.choice} ${language === c ? styles.chosen : ''}`}
          >
            <input
              type="radio"
              name={name}
              value={c}
              checked={language === c}
              onChange={() => setLanguage(c)}
            />
            {label(c)}
          </label>
        ))}
      </div>
      {enIncomplete && language !== 'ja' ? (
        <p className={styles.note} data-testid="language-en-note">
          {t('language.enNote')}
        </p>
      ) : null}
    </fieldset>
  );
}
