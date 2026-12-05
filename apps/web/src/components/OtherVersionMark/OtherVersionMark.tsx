import styles from './OtherVersionMark.module.css';

/**
 * Issue #149: a chart section another device changed at the same time
 * (案A/案B). The section gets this module's `frame` class and this chip in
 * its heading; the notice above the editor opens the picker.
 */
export function OtherVersionChip() {
  return <span className={styles.chip}>別のバージョンあり</span>;
}
