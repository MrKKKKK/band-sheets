/**
 * What AIs ask to import (D12, #334), for the whole app: listens while the
 * desktop app has a sync folder, which is what offers the tool to AIs.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  createAiImports,
  type AiImportCommands,
  type AiImports,
  type AiImportState,
} from '../lib/mcp/aiImport';
import { useT } from './useT';

export interface AiImport {
  state: NonNullable<AiImportState>;
  imports: AiImports;
}

const nothing = () => null;
const deaf = () => () => {};

/** `commands` null = not listening; a new object begins anew. */
export function useAiImport(commands: AiImportCommands | null) {
  const t = useT();
  const imports = useMemo(
    () => commands && createAiImports({ commands }),
    [commands],
  );
  useEffect(() => {
    if (!imports) return;
    imports.start(t('arrange.kind.audio'));
    return imports.stop;
  }, [imports, t]);
  const state = useSyncExternalStore(
    imports?.subscribe ?? deaf,
    imports?.get ?? nothing,
  );
  return useMemo<AiImport | null>(
    () => (imports && state ? { state, imports } : null),
    [imports, state],
  );
}
