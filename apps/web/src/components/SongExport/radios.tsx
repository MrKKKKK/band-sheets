/** A row of the export's choices: its name, then its radios (#328). */
import type { ReactNode } from 'react';
import styles from './SongExport.module.css';

/** `prefix` keeps the radios' names apart from other groups'. */
export const radios = (prefix: string, busy: boolean) => ({
  radio: (
    name: string,
    label: string,
    checked: boolean,
    choose: () => void,
  ) => (
    <label key={label} className={styles.radio}>
      <input
        type="radio"
        name={`${prefix}${name}`}
        checked={checked}
        disabled={busy}
        onChange={choose}
      />
      {label}
    </label>
  ),
  group: (label: string, inside: ReactNode) => (
    <div role="radiogroup" aria-label={label} className={styles.group}>
      <span className={styles.groupName} aria-hidden="true">
        {label}
      </span>
      <div className={styles.radios}>{inside}</div>
    </div>
  ),
});
