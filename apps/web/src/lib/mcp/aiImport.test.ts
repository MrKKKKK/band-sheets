import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSong } from '../parseSong';
import type { FakeFiles } from '../audioImport/fakeImports';
import { createAiImports, desktopAiImport, type AiImports } from './aiImport';
import { createFakeAiImport } from './fakeAiImport';

const SONG = [
  '{title: 夏の終わり}',
  '{start_of_verse: A}',
  '[C]a [G]b [C]c [G]d',
  '{end_of_verse}',
  '{start_of_chorus: サビ}',
  '[F]a [G]b',
  '{end_of_chorus}',
  '{x_track: a1 | 歌 | audio}',
  '',
].join('\n');

let running: AiImports | null = null;
afterEach(() => running?.stop());

let clock = 0;

function setUp(files: FakeFiles = {}, options = {}) {
  clock = 1000;
  const commands = createFakeAiImport(SONG, files, options);
  const imports = createAiImports({
    commands,
    sleep: () => new Promise((r) => setTimeout(r)),
    now: () => clock,
  });
  running = imports;
  imports.start('音声');
  return { commands, imports };
}

const asked = (imports: AiImports) =>
  vi.waitFor(() => {
    const state = imports.get();
    if (state?.phase !== 'asking') throw new Error('not asked');
    return state.ask.id;
  });
const allow = (imports: AiImports) => imports.allow(imports.get()!.ask.id);

describe('createAiImports', () => {
  it('asks first, then puts the files into a draft', async () => {
    const { commands, imports } = setUp({
      'broken.mp3': { damage: { cutAt: 3 } },
      'note.txt': { failed: 'unsupported' },
    });
    const files = ['vocal.wav', 'broken.mp3', 'note.txt', 'gt.wav'];
    commands.ask({
      files: files.map((name) => ({ name, folder: 'C:\\stems' })),
      section: 'サビ',
      bar: 2,
    });
    await asked(imports);
    expect(imports.get()).toMatchObject({
      place: { bar: 6, beat: 1 },
      trackName: null,
      until: 601_000,
    });
    expect(commands.flashes).toEqual([true]);
    expect(commands.imports.batches.size).toBe(0);

    await allow(imports);
    const leftOut = [
      { name: 'broken.mp3', reason: 'damaged' },
      { name: 'note.txt', reason: 'unsupported' },
    ];
    const imported = ['vocal.wav', 'gt.wav'];
    expect(imports.get()).toMatchObject({
      phase: 'done',
      files: [
        { name: 'vocal.wav', reason: null },
        { ...leftOut[0], damage: { cutAt: 3 } },
        leftOut[1],
        { name: 'gt.wav', reason: null },
      ],
    });
    expect(commands.drafts).toHaveLength(1);
    expect(commands.drafts[0]).toMatchObject({ imported, leftOut });
    const timeline = parseSong(commands.drafts[0].text).timeline!;
    expect(timeline.tracks.map((t) => t.name)).toEqual(['歌', 'vocal', 'gt']);
    expect(timeline.clips.map((c) => [c.track, c.at?.label, c.bar])).toEqual([
      ['a2', 'サビ', { bar: 6, beat: 1 }],
      ['a3', 'サビ', { bar: 6, beat: 1 }],
    ]);
    imports.close();
    expect(imports.get()).toBeNull();
  });

  it('reads nothing when the person refuses, and can be asked again', async () => {
    const { commands, imports } = setUp();
    const id = commands.ask();
    await asked(imports);
    await imports.refuse(id);
    expect(imports.get()).toBeNull();
    expect(commands.ended).toMatchObject([{ id, refused: true }]);
    expect(commands.imports.batches.size).toBe(0);
    commands.ask({ track: 'a1' });
    await asked(imports);
    expect(imports.get()).toMatchObject({ trackName: '歌' });
    expect(commands.flashes).toEqual([true, false, true]);
    await allow(imports);
    const { tracks, clips } = parseSong(commands.drafts[0].text).timeline!;
    expect([tracks.length, clips[0].track]).toEqual([1, 'a1']);
  });

  it('answers what cannot be done without asking the person', async () => {
    const { commands, imports } = setUp();
    const wrong = [
      { section: 'C' },
      { section: 'サビ', occurrence: 2 },
      { section: 'サビ', bar: 3 },
      { bar: 1, beat: 5 },
      { track: 'a9' },
      {
        files: Array.from({ length: 24 }, (_, i) => ({
          name: `${i}.wav`,
          folder: 'C:\\',
        })),
      },
    ];
    for (const [i, over] of wrong.entries()) {
      commands.ask(over);
      await vi.waitFor(() => expect(commands.ended).toHaveLength(i + 1));
      expect(commands.ended[i].refused).toBe(false);
      expect(imports.get()).toBeNull();
    }
    expect(commands.ended[5].reason).toContain('room for only 23 tracks');
  });

  it('takes the question away when nobody answered in time', async () => {
    const { commands, imports } = setUp();
    commands.ask();
    await asked(imports);
    clock += 600_000;
    commands.expire();
    await vi.waitFor(() => expect(imports.get()?.phase).toBe('expired'));
    expect(commands.flashes).toEqual([true, false]);
    imports.close();
    expect(imports.get()).toBeNull();

    // Taken away earlier (the app was not heard): nothing to say.
    commands.ask();
    await asked(imports);
    commands.expire();
    await vi.waitFor(() => expect(imports.get()).toBeNull());
  });

  it('stops while the files are read, and stores nothing', async () => {
    const { commands, imports } = setUp({}, { auto: false });
    const id = commands.ask();
    await asked(imports);
    const work = imports.allow(id);
    await vi.waitFor(() =>
      expect(imports.get()).toMatchObject({
        phase: 'reading',
        files: [{ state: 'reading' }],
      }),
    );
    await imports.cancel(id);
    await work;
    expect(imports.get()).toBeNull();
    expect(commands.ended).toMatchObject([{ id, refused: true }]);
    expect(commands.imports.batches.size).toBe(0);
    expect(commands.imports.stored).toEqual([]);
    commands.ask();
    await asked(imports);
  });

  it('says what stood in the way after it was allowed', async () => {
    const { commands, imports } = setUp();
    commands.ask({ section: 'サビ' });
    await asked(imports);
    commands.text = '{title: 夏の終わり}\n';
    await allow(imports);
    expect(imports.get()).toMatchObject({ phase: 'failed', cause: 'place' });

    commands.ask({ section: null });
    await asked(imports);
    commands.store = async () => {
      throw new Error('disk full');
    };
    await allow(imports);
    expect(imports.get()).toMatchObject({
      phase: 'failed',
      cause: 'store',
      detail: 'disk full',
    });
  });

  it('listens again after a stop', async () => {
    const { commands, imports } = setUp();
    imports.stop();
    imports.start('音声');
    commands.ask();
    await asked(imports);
    expect(commands.flashes).toEqual([true]);

    // … with the question that stands, once.
    imports.stop();
    imports.start('音声');
    await new Promise((r) => setTimeout(r, 5));
    expect(imports.get()?.phase).toBe('asking');
    expect(commands.flashes).toEqual([true, false]);
  });

  it('takes a request again whose look-up a stop cut off', async () => {
    const { commands, imports } = setUp();
    const song = commands.song;
    const waiting: (() => void)[] = [];
    commands.song = async (id) => {
      await new Promise<void>((r) => waiting.push(r));
      return song(id);
    };
    commands.ask();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    imports.stop();
    commands.song = song;
    waiting[0]();
    await new Promise((r) => setTimeout(r, 5));
    expect(imports.get()).toBeNull();
    expect(commands.ended).toEqual([]);
    imports.start('音声');
    await asked(imports);
  });

  it('answers only the request that was seen, and asks the next one after', async () => {
    const { commands, imports } = setUp();
    const first = commands.ask();
    await asked(imports);
    commands.beforeDraft = () => {
      commands.beforeDraft = null;
      // The next one comes the moment the first is over.
      queueMicrotask(() => commands.ask({ title: '次' }));
    };
    await imports.allow(first);
    const second = await vi.waitFor(async () => {
      const id = await asked(imports);
      expect(id).not.toBe(first);
      return id;
    });
    await imports.allow(first);
    await imports.refuse(first);
    expect(imports.get()).toMatchObject({
      phase: 'asking',
      ask: { id: second, title: '次' },
    });
    expect(commands.drafts).toHaveLength(1);
    expect(commands.ended).toEqual([]);
  });

  it('ends a request another page had begun', async () => {
    const { commands, imports } = setUp();
    commands.ask({ allowed: true });
    await vi.waitFor(() => expect(commands.ended).toHaveLength(1));
    expect(imports.get()).toBeNull();
  });

  it('writes on the song as it is by then', async () => {
    const { commands, imports } = setUp();
    commands.ask();
    await asked(imports);
    commands.beforeDraft = () => {
      commands.beforeDraft = null;
      commands.text = SONG.replace('| 歌 |', '| Vo |');
    };
    await allow(imports);
    expect(commands.drafts[0].text).toContain('| Vo |');
    expect(imports.get()?.phase).toBe('done');
  });

  it('tells why when no file could be used', async () => {
    const { commands, imports } = setUp({
      'vocal.wav': { failed: 'cannotOpen' },
    });
    commands.ask();
    await asked(imports);
    await allow(imports);
    expect(imports.get()).toMatchObject({
      phase: 'failed',
      cause: 'files',
      files: [{ name: 'vocal.wav', reason: 'cannotOpen' }],
    });
    expect(commands.ended[0].reason).toContain('vocal.wav: cannotOpen');
    expect(commands.drafts).toEqual([]);
  });
});

it('names the desktop commands', async () => {
  const invoke = vi.fn(async () => null);
  const c = desktopAiImport(invoke);
  await c.draft(3, { revision: 'r', text: 't', imported: [], leftOut: [] });
  await c.end(3, true, 'no');
  expect(invoke.mock.calls).toEqual([
    [
      'mcp_import_draft',
      { id: 3, revision: 'r', text: 't', imported: [], leftOut: [] },
    ],
    ['mcp_import_end', { id: 3, refused: true, reason: 'no' }],
  ]);
});
