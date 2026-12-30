/** The desktop's `mcp_import_*` commands in memory, for tests and stories. */
import {
  createFakeImports,
  type FakeFiles,
  type FakeImports,
} from '../audioImport/fakeImports';
import type { AiImportAsk, AiImportCommands, LeftOutFile } from './aiImport';

export interface FakeAiImport extends AiImportCommands {
  /** An AI asks; its number. */
  ask(over?: Partial<AiImportAsk>): number;
  /** The question was not answered in time. */
  expire(): void;
  /** The song's text now (each change is a new revision). */
  text: string;
  /** Runs before a draft is written. */
  beforeDraft: (() => void) | null;
  readonly imports: FakeImports;
  readonly drafts: {
    text: string;
    imported: string[];
    leftOut: LeftOutFile[];
  }[];
  readonly ended: { id: number; refused: boolean; reason: string }[];
}

export function createFakeAiImport(
  text: string,
  files: FakeFiles = {},
): FakeAiImport {
  let seq = 0;
  let last = 0;
  let current: AiImportAsk | null = null;
  let batch: number | null = null;
  let waiting: (() => void)[] = [];
  const imports = createFakeImports(files);
  const news = () => {
    seq += 1;
    const all = waiting;
    waiting = [];
    for (const w of all) w();
  };
  const mine = (id: number, allowed: boolean): AiImportAsk => {
    if (current?.id !== id || current.allowed !== allowed)
      throw new Error('this request is over');
    return current;
  };
  const over = () => {
    current = null;
    news();
  };
  const fake: FakeAiImport = {
    text,
    beforeDraft: null,
    imports,
    drafts: [],
    ended: [],
    ask: (given = {}) => {
      last += 1;
      current = {
        id: last,
        client: 'Claude Code',
        song: 's1',
        songTitle: '夏の終わり',
        files: [{ name: 'vocal.wav', folder: 'C:\\Music\\stems' }],
        section: null,
        occurrence: 1,
        bar: 1,
        beat: 1,
        track: null,
        title: '歌を読み込む',
        allowed: false,
        ...given,
      };
      news();
      return last;
    },
    expire: over,
    next: async (after) => {
      if (after === seq) await new Promise<void>((r) => waiting.push(r));
      return { seq, ask: current && { ...current } };
    },
    song: async () => ({ revision: fake.text, text: fake.text }),
    allow: async (id) => {
      const ask = mine(id, false);
      current = { ...ask, allowed: true };
      imports.nextPick = ask.files.map((f) => f.name);
      const picked = await imports.pick();
      batch = picked!.batch;
      news();
      return imports.start(batch);
    },
    status: imports.status,
    store: async (id, ids) => {
      mine(id, true);
      return imports.store(batch!, ids);
    },
    draft: async (id, draft) => {
      mine(id, true);
      fake.beforeDraft?.();
      if (draft.revision !== fake.text) throw new Error('stale');
      fake.drafts.push(draft);
      over();
    },
    end: async (id, refused, reason) => {
      if (current?.id !== id) throw new Error('this request is over');
      fake.ended.push({ id, refused, reason });
      over();
    },
  };
  return fake;
}
