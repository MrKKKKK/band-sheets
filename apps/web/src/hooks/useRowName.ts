import { rowName, type DrumRow } from '../lib/drumGrid';
import { useT } from './useT';

/** What a row of the drum grid is called. */
export function useRowName(): (row: DrumRow) => string {
  const t = useT();
  return (row) => {
    const name = rowName(row);
    if (name)
      return t(name.key, {
        pad: t(name.values.pad),
        zone: t(name.values.zone),
      });
    return t(row.ignored ? 'drumGrid.row.ignored' : 'drumGrid.row.unknown', {
      note: String(row.key),
    });
  };
}
