import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeMidiEdit } from './fakeMidiEdit';
import {
  createMidiEditor,
  MIDI_FILE_EVERY_MS,
  SAVE_MIDI_MS,
} from './midiEditor';
import { createSongTextStore } from './songText';

const FILE = `${'ab'.repeat(32)}.mid`;
const OTHER = `${'cd'.repeat(32)}.mid`;
const line = (blob = FILE, more = '') =>
  `{x_clip: k1 | m1 | ${blob} | bar: 1.1 | in: 0 | len: 3840${more}}`;
const TEXT = `{title: x}
{x_track: m1 | ドラム | midi | sound: drums | kit: ad5}
${line()}
`;

function setup() {
  const store = createSongTextStore();
  store.set(TEXT);
  let edits = 0;
  store.setEditor((change) => {
    edits += 1;
    store.set(change(store.get()!));
    return true;
  });
  const late = new Set<string>();
  const commands = createFakeMidiEdit(async (blob) =>
    late.has(blob)
      ? { waiting: true }
      : { notes: [[0, 480, blob === FILE ? 60 : 72, 100]] },
  );
  let taking = false;
  const editor = createMidiEditor({
    commands,
    songText: store,
    song: 's1',
    recording: () => taking,
  });
  return {
    store,
    commands,
    editor,
    late,
    edits: () => edits,
    take: (on: boolean) => {
      taking = on;
    },
    key: () => editor.get()?.view?.notes[0]?.[3],
    blob: () => /\| (\w+\.mid)/.exec(store.get()!)?.[1],
    up: () => editor.change({ op: 'move', ids: [0], ticks: 0, keys: 1 }),
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('the MIDI clip open in the piano roll (D11)', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('writes the clip into the song a while after the first change, as one edit', async () => {
    const s = setup();
    await s.editor.open('k1');
    expect(s.commands.opened).toEqual([
      { song: 's1', clip: 'k1', blob: FILE, in: 0, len: 3840, kit: 'ad5' },
    ]);
    await s.up();
    await pass(SAVE_MIDI_MS / 2);
    await s.up();
    expect([s.key(), s.edits()]).toEqual([62, 0]);
    await pass(SAVE_MIDI_MS / 2);
    expect(s.edits()).toBe(1);
    expect(s.blob()).not.toBe(FILE);
    expect(s.store.get()).toBe(TEXT.replace(FILE, s.blob()!));
    // The same open clip goes on, its history too.
    expect(s.commands.opened).toHaveLength(1);
    expect(s.editor.get()?.view).toMatchObject({ unsaved: false, undo: true });
    await pass(SAVE_MIDI_MS * 2);
    expect(s.edits()).toBe(1);
  });

  it('saves when it closes; one that cannot be saved stays, until closed again', async () => {
    const s = setup();
    await s.editor.open('k1');
    await s.up();
    s.commands.failNextSave('no room');
    expect(await s.editor.close()).toBe(false);
    expect(s.editor.get()).toMatchObject({ clip: 'k1' });
    expect(s.editor.get()?.saveError).toContain('no room');
    expect(s.store.get()).toBe(TEXT);
    s.commands.failNextSave('no room');
    expect(await s.editor.close()).toBe(true);
    expect(s.editor.get()).toBeNull();
    expect(s.commands.closed).toHaveLength(1);
    // Nothing changed: nothing is written.
    await s.editor.open('k1');
    expect(await s.editor.close()).toBe(true);
    expect(s.edits()).toBe(0);
  });

  it('writes nothing while a take runs, and after it', async () => {
    const s = setup();
    await s.editor.open('k1');
    await s.up();
    s.take(true);
    expect(await s.editor.save()).toBe(false);
    await pass(SAVE_MIDI_MS);
    expect(s.edits()).toBe(0);
    s.take(false);
    await pass(SAVE_MIDI_MS);
    expect(s.edits()).toBe(1);
    // The take that is about to begin waits for it.
    await s.up();
    s.take(true);
    expect(await s.editor.settle()).toBe(true);
    expect(s.edits()).toBe(2);
  });

  it('follows its line: trimmed, another version, gone', async () => {
    const s = setup();
    await s.editor.open('k1');
    s.store.set(TEXT.replace('len: 3840', 'len: 1920'));
    await pass(0);
    expect(s.commands.opened.at(-1)).toMatchObject({ len: 1920 });
    // Moved only: nothing to do.
    s.store.set(s.store.get()!.replace('bar: 1.1', 'bar: 2.1'));
    await pass(0);
    expect(s.commands.opened).toHaveLength(2);
    await s.up();
    s.store.set(s.store.get()!.replace(FILE, OTHER));
    await pass(0);
    expect(s.key()).toBe(72);
    expect(s.editor.get()?.replaced).toBe(true);
    await pass(SAVE_MIDI_MS);
    expect(s.blob()).toBe(OTHER);
    s.store.set('{title: x}\n');
    await pass(0);
    expect(s.editor.get()).toBeNull();
  });

  it('asks again for a file that has not come, also of a version that came in', async () => {
    const s = setup();
    s.late.add(FILE);
    await s.editor.open('k1');
    expect(s.editor.get()).toMatchObject({ view: null, waiting: true });
    await expect(s.up()).rejects.toThrow();
    s.late.clear();
    await pass(MIDI_FILE_EVERY_MS);
    expect(s.key()).toBe(60);
    await s.up();
    s.late.add(OTHER);
    s.store.set(TEXT.replace(FILE, OTHER));
    await pass(0);
    expect(s.editor.get()?.waiting).toBe(true);
    s.late.clear();
    await pass(MIDI_FILE_EVERY_MS);
    expect(s.key()).toBe(72);
    expect(s.editor.get()?.replaced).toBe(true);
  });

  it('writes nothing over a version that came in while the file was stored', async () => {
    const s = setup();
    await s.editor.open('k1');
    await s.up();
    const { save } = s.commands;
    s.commands.save = async (edit) => {
      const file = await save(edit);
      s.store.set(TEXT.replace(FILE, OTHER));
      return file;
    };
    expect(await s.editor.save()).toBe(false);
    await pass(0);
    expect(s.blob()).toBe(OTHER);
    expect(s.key()).toBe(72);
  });
});
