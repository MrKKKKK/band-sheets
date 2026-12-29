import { describe, expect, it, vi } from 'vitest';
import { parseSong } from '../parseSong';
import { createSongTextStore } from '../engine/songText';
import { createFakeImports, type FakeImports } from './fakeImports';
import { createImporter, type ImportState } from './importer';

const TEXT = '{title: t}\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n';
const TARGET = { track: null, place: { bar: 1, beat: 1 } };

/** Time stands still but for the importer's own waits. */
function setup(files: FakeImports) {
  const store = createSongTextStore();
  store.set(TEXT);
  store.setEditor((change) => {
    store.set(change(store.get()!));
    return true;
  });
  const at = { now: 0, recording: false };
  const states: ImportState[] = [];
  /** Runs at each wait: what happens meanwhile. */
  const meanwhile: (() => void)[] = [];
  const importer = createImporter({
    commands: files,
    songText: store,
    prepare: vi.fn(async () => {}),
    recording: () => at.recording,
    unnamed: () => '音声',
    now: () => at.now,
    sleep: async (ms) => {
      at.now += ms;
      meanwhile.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    },
  });
  importer.subscribe(() => states.push(importer.get()));
  const drop = async (...names: string[]) => {
    files.nextPick = names;
    return (await files.pick())!;
  };
  const clips = () => parseSong(store.get()!).timeline?.clips.length ?? 0;
  return { store, importer, at, states, meanwhile, drop, clips };
}

describe('createImporter', () => {
  it('writes the files in one edit, without frames when it is quick, and takes them back', async () => {
    const files = createFakeImports();
    const s = setup(files);
    await s.importer.begin(await s.drop('b.wav', 'a.wav'), TARGET);
    expect(files.stored).toEqual(['a.wav', 'b.wav']);
    expect(s.clips()).toBe(2);
    expect(s.states.some((x) => x.job?.shown)).toBe(false);
    expect(s.importer.get()).toMatchObject({
      job: null,
      canUndo: true,
      open: false,
    });
    expect(files.batches.size).toBe(0);
    expect(s.importer.undo()).toBe(true);
    expect(s.store.get()).toBe(TEXT);
    expect(s.importer.get().rows).toEqual([]);
  });

  it('shows the frames once it takes a while, for a while', async () => {
    const files = createFakeImports({}, { auto: false });
    const s = setup(files);
    s.meanwhile.push(
      () => {},
      () => {},
      () => {},
      () => files.finish(),
    );
    await s.importer.begin(await s.drop('a.wav'), TARGET);
    expect(s.states.some((x) => x.job?.shown)).toBe(true);
    expect(s.at.now).toBeGreaterThanOrEqual(900);
    expect(s.clips()).toBe(1);
  });

  it('writes nothing until a recording is over', async () => {
    const files = createFakeImports();
    const s = setup(files);
    s.at.recording = true;
    const seen: number[] = [];
    s.meanwhile.push(
      () => seen.push(s.clips()),
      () => {
        s.at.recording = false;
      },
    );
    await s.importer.begin(await s.drop('a.wav'), TARGET);
    expect(seen).toEqual([0]);
    expect(s.states.some((x) => x.job?.phase === 'recording')).toBe(true);
    expect(s.clips()).toBe(1);
  });

  it('puts a damaged file only when told to, and takes back both edits at once', async () => {
    const files = createFakeImports({ 'b.mp3': { damage: { cutAt: 3 } } });
    const s = setup(files);
    await s.importer.begin(await s.drop('a.wav', 'b.mp3'), TARGET);
    expect(s.clips()).toBe(1);
    const row = s.importer.get().rows.find((r) => r.state === 'asking')!;
    expect(row.name).toBe('b.mp3');
    expect(files.batches.size).toBe(1);
    await s.importer.answer(row.key, true);
    expect(s.clips()).toBe(2);
    expect(files.batches.size).toBe(0);
    expect(s.importer.undo()).toBe(true);
    expect(s.store.get()).toBe(TEXT);
  });

  it('puts none when they do not fit in the memory', async () => {
    const files = createFakeImports();
    files.nextOver = { over: 5, needs: 10, limit: 20 };
    const s = setup(files);
    await s.importer.begin(await s.drop('a.wav', 'b.wav'), TARGET);
    expect(s.store.get()).toBe(TEXT);
    expect(s.importer.get().notice).toEqual({
      kind: 'memory',
      count: 2,
      over: 5,
      needs: 10,
      limit: 20,
    });
    expect(files.batches.size).toBe(0);
  });

  it('gives up one file or all of them', async () => {
    const files = createFakeImports({}, { auto: false });
    const s = setup(files);
    s.meanwhile.push(
      () => void s.importer.cancel(0),
      () => files.finish(),
    );
    await s.importer.begin(await s.drop('a.wav', 'b.wav'), TARGET);
    expect(files.stored).toEqual(['b.wav']);

    s.meanwhile.push(() => void s.importer.cancel());
    await s.importer.begin(await s.drop('c.wav'), TARGET);
    expect(s.importer.get().job).toBeNull();
    expect(files.stored).toEqual(['b.wav']);
    expect(files.batches.size).toBe(0);
  });

  it('writes nothing given up while a recording holds stored files', async () => {
    const files = createFakeImports();
    const s = setup(files);
    // The recording begins while the files are stored.
    const store = files.store;
    files.store = async (batch, ids) => {
      s.at.recording = true;
      return store(batch, ids);
    };
    s.meanwhile.push(
      () => void s.importer.cancel(0),
      () => {
        s.at.recording = false;
      },
    );
    await s.importer.begin(await s.drop('a.wav', 'b.wav'), TARGET);
    expect(s.clips()).toBe(1);
    expect(s.importer.get().rows.map((r) => r.name)).toEqual(['b.wav']);

    s.meanwhile.push(
      () => void s.importer.cancel(),
      () => {
        s.at.recording = false;
      },
    );
    await s.importer.begin(await s.drop('c.wav'), TARGET);
    expect(s.clips()).toBe(1);
    expect(files.batches.size).toBe(0);

    // One after the other.
    s.meanwhile.push(
      () => void s.importer.cancel(0),
      () => void s.importer.cancel(1),
      () => {
        s.at.recording = false;
      },
    );
    await s.importer.begin(await s.drop('d.wav', 'e.wav'), TARGET);
    expect(s.clips()).toBe(1);
    expect(s.importer.get().job).toBeNull();
  });

  it('tries a damaged file again after the song was full', async () => {
    const files = createFakeImports({ 'b.mp3': { damage: { cutAt: 3 } } });
    const s = setup(files);
    await s.importer.begin(await s.drop('b.mp3'), TARGET);
    const [{ key }] = s.importer.get().rows;
    const full = Array.from(
      { length: 24 },
      (_, i) => `{x_track: t${i} | t${i} | audio}\n`,
    ).join('');
    s.store.set(TEXT + full);
    await s.importer.answer(key, true);
    expect(s.importer.get()).toMatchObject({
      notice: { kind: 'limit' },
      rows: [{ state: 'asking' }],
    });
    s.store.set(TEXT);
    await s.importer.answer(key, true);
    expect(s.clips()).toBe(1);
  });

  it('writes nothing where a line would be read as chart text', async () => {
    const files = createFakeImports();
    const s = setup(files);
    const open = '{start_of_part: 歌}\n:4 C4\n';
    s.store.set(open);
    await s.importer.begin(await s.drop('a.wav'), TARGET);
    expect(s.store.get()).toBe(open);
    expect(s.importer.get().rows).toMatchObject([
      { state: 'failed', reason: 'notWritten' },
    ]);
  });

  it('forgets its undo once the text is another', async () => {
    const files = createFakeImports();
    const s = setup(files);
    await s.importer.begin(await s.drop('a.wav'), TARGET);
    s.store.set(`${s.store.get()}{comment: x}\n`);
    expect(s.importer.get().canUndo).toBe(false);
    expect(s.importer.undo()).toBe(false);
  });

  it('says that a sync folder is needed', async () => {
    const files = createFakeImports();
    files.failStart = 'no sync folder is set';
    const s = setup(files);
    await s.importer.begin(await s.drop('a.wav'), TARGET);
    expect(s.importer.get()).toMatchObject({
      job: null,
      notice: { kind: 'noRoot' },
    });
  });

  it('writes nothing into a song that was left', async () => {
    const files = createFakeImports({}, { auto: false });
    const s = setup(files);
    let left = 0;
    s.meanwhile.push(() => {
      left = s.importer.dispose();
      files.finish();
    });
    await s.importer.begin(await s.drop('a.wav', 'b.wav'), TARGET);
    expect(left).toBe(2);
    expect(s.store.get()).toBe(TEXT);
    expect(files.batches.size).toBe(0);
  });
});
