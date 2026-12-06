import { describe, expect, it } from 'vitest';
import {
  createMemoryStorage,
  loadBase,
  loadIndex,
  saveDraftRecord,
  saveIndex,
} from '../storage';
import { applyDesktopList, folderBase } from './desktopLibrary';

const SONG = '{title: 共有}\n{key: C}\n{tempo: 100}\n';
const at = new Date('2026-12-06T05:00:00Z');

describe('applyDesktopList', () => {
  it('lists the songs of the sync folder with their text as the base', () => {
    const s = createMemoryStorage();
    expect(applyDesktopList(s, [{ song: 's1', text: SONG }], at)).toBe(true);
    const [e] = loadIndex(s).songs;
    expect(e).toMatchObject({
      songId: 's1',
      title: '共有',
      inFolder: true,
      modifiedTime: at.toISOString(),
    });
    expect(e.fileId).toBeUndefined();
    expect(loadBase(s, 's1')?.text).toBe(SONG);
    // Nothing new: nothing written.
    expect(applyDesktopList(s, [{ song: 's1', text: SONG }], at)).toBe(false);
  });

  it('skips a song whose files cannot be read now', () => {
    const s = createMemoryStorage();
    expect(applyDesktopList(s, [{ song: 's1', text: null }], at)).toBe(false);
    expect(loadIndex(s).songs).toEqual([]);
  });

  it('never moves the base under unsaved work', () => {
    const s = createMemoryStorage();
    applyDesktopList(s, [{ song: 's1', text: SONG }], at);
    saveDraftRecord(s, 's1', {
      v: 1,
      text: SONG + 'typed\n',
      baseVersion: '',
      savedAt: at.toISOString(),
    });
    const newer = SONG.replace('共有', '新しい');
    applyDesktopList(s, [{ song: 's1', text: newer }], at);
    expect(loadBase(s, 's1')?.text).toBe(SONG);
    expect(loadIndex(s).songs[0].title).toBe('共有');
  });

  it('lists unsaved work whose list entry was lost, from its draft', () => {
    const s = createMemoryStorage();
    const typed = SONG.replace('共有', '書きかけ');
    saveDraftRecord(s, 's1', {
      v: 1,
      text: typed,
      baseVersion: '',
      savedAt: at.toISOString(),
    });
    expect(applyDesktopList(s, [{ song: 's1', text: SONG }], at)).toBe(true);
    expect(loadIndex(s).songs[0]).toMatchObject({
      songId: 's1',
      title: '書きかけ',
      inFolder: true,
    });
    expect(loadBase(s, 's1')).toBeNull();
  });

  it('takes the folder mark off a song no longer in the folder', () => {
    const s = createMemoryStorage();
    applyDesktopList(s, [{ song: 's1', text: SONG }], at);
    expect(applyDesktopList(s, [], at)).toBe(true);
    expect(loadIndex(s).songs[0].inFolder).toBeUndefined();
  });

  it('leaves a Drive song with the same id alone', () => {
    const s = createMemoryStorage();
    saveIndex(s, {
      v: 1,
      songs: [
        { songId: 's1', fileId: 'f1', title: 'Drive', summary: '', parts: '' },
      ],
    });
    applyDesktopList(s, [{ song: 's1', text: SONG }], at);
    expect(loadIndex(s).songs).toHaveLength(1);
    expect(loadIndex(s).songs[0].title).toBe('Drive');
    expect(loadBase(s, 's1')).toBeNull();
  });

  it('makes a base with no Drive file', () => {
    expect(folderBase('t', 'x')).toEqual({
      fileId: '',
      version: '',
      modifiedTime: 'x',
      text: 't',
    });
  });
});
