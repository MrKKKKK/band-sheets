/** The desktop's `import_*` commands in memory, for tests and stories. */
import type {
  DropPlace,
  ImportBatch,
  ImportCommands,
  ImportDrops,
  ImportFile,
  ImportInfo,
  TooMuch,
} from './audioImport';

export const FAKE_INFO: ImportInfo = {
  rate: 48000,
  channels: 2,
  frames: 96000,
  gain: 0,
  quieter: false,
  sourceChannels: 2,
  delayUnknown: false,
  damage: null,
};

/** What becomes of a file by its name; default: read, 2 s long. */
export type FakeFiles = Record<
  string,
  Partial<ImportInfo> | { failed: string }
>;

export interface FakeImports extends ImportCommands {
  /** Has a file (or all) read, when they are not read at once. */
  finish(name?: string): void;
  progress(name: string, progress: number): void;
  /** The next `store` answers this. */
  nextOver: TooMuch | null;
  /** What `start` fails with. */
  failStart: string | null;
  /** The picker's answer. */
  nextPick: string[] | null;
  drag(names: string[], place: Partial<DropPlace>, folder?: boolean): void;
  leave(): void;
  drop(names: string[], place: Partial<DropPlace>, folder?: boolean): void;
  /** Batches not discarded. */
  readonly batches: ReadonlyMap<number, ImportFile[]>;
  readonly stored: string[];
}

export function createFakeImports(
  files: FakeFiles = {},
  /** Files are read at once; false = by `finish`. */
  { auto = true }: { auto?: boolean } = {},
): FakeImports {
  const batches = new Map<number, ImportFile[]>();
  const stored: string[] = [];
  let last = 0;
  let seq = 0;
  let drag: ImportDrops['drag'] = null;
  let dropped: { seq: number; drop: ImportDrops['dropped'] } | null = null;
  let waiting: (() => void)[] = [];

  const news = () => {
    seq += 1;
    const all = waiting;
    waiting = [];
    for (const w of all) w();
  };
  const offer = (names: string[]): ImportBatch => {
    last += 1;
    batches.set(
      last,
      names.map((name, id) => ({ id, name, state: 'waiting' })),
    );
    return view(last);
  };
  const view = (batch: number): ImportBatch => {
    const items = batches.get(batch);
    if (!items) throw new Error('no such batch');
    return { batch, files: items.map((f) => ({ ...f })) };
  };
  const change = (batch: number, id: number, next: ImportFile) => {
    const items = batches.get(batch);
    if (items) items[id] = next;
  };
  const read = ({ id, name }: ImportFile): ImportFile => {
    const how = files[name];
    return how && 'failed' in how
      ? { id, name, state: 'failed', reason: how.failed!, message: '' }
      : { id, name, state: 'read', info: { ...FAKE_INFO, ...how } };
  };
  const place = (p: Partial<DropPlace>): DropPlace => ({
    x: 0,
    y: 0,
    alt: false,
    ...p,
  });

  const fake: FakeImports = {
    batches,
    stored,
    nextOver: null,
    failStart: null,
    nextPick: null,
    pick: async () => (fake.nextPick ? offer(fake.nextPick) : null),
    start: async (batch) => {
      if (fake.failStart) throw new Error(fake.failStart);
      const items = batches.get(batch) ?? [];
      items.forEach((f, i) =>
        change(
          batch,
          f.id,
          auto
            ? read(f)
            : i < 2
              ? { id: f.id, name: f.name, state: 'reading', progress: 0 }
              : f,
        ),
      );
      return view(batch);
    },
    status: async (batch) => view(batch),
    cancel: async (batch, file) => {
      for (const f of batches.get(batch) ?? [])
        if (
          (file === undefined || f.id === file) &&
          ['waiting', 'reading', 'read'].includes(f.state)
        )
          change(batch, f.id, { id: f.id, name: f.name, state: 'cancelled' });
      return view(batch);
    },
    store: async (batch, ids) => {
      const over = fake.nextOver;
      if (over) {
        fake.nextOver = null;
        return over;
      }
      for (const id of ids) {
        const f = batches.get(batch)?.[id];
        if (f?.state !== 'read') throw new Error(`file ${id} is not read`);
        const n = (stored.push(f.name) - 1).toString(16).padStart(2, '0');
        const blob = `${n.repeat(32)}.wav`;
        change(batch, id, { ...f, state: 'stored', blob });
      }
      return { files: view(batch).files.filter((f) => ids.includes(f.id)) };
    },
    discard: async (batch) => {
      batches.delete(batch);
    },
    drops: async (after) => {
      if (after === seq) await new Promise<void>((r) => waiting.push(r));
      return {
        seq,
        drag,
        dropped:
          dropped && after !== null && dropped.seq > after
            ? dropped.drop
            : null,
      };
    },
    finish: (name) => {
      for (const [batch, items] of batches)
        for (const f of items)
          if (
            (name === undefined || f.name === name) &&
            (f.state === 'waiting' || f.state === 'reading')
          )
            change(batch, f.id, read(f));
    },
    progress: (name, progress) => {
      for (const [batch, items] of batches)
        for (const f of items)
          if (f.name === name)
            change(batch, f.id, { id: f.id, name, state: 'reading', progress });
    },
    drag: (names, p, folder = false) => {
      drag = { files: names, folder, ...place(p) };
      news();
    },
    leave: () => {
      drag = null;
      news();
    },
    drop: (names, p, folder = false) => {
      drag = null;
      dropped = {
        seq: seq + 1,
        drop: { batch: offer(names), folder, ...place(p) },
      };
      news();
    },
  };
  return fake;
}
