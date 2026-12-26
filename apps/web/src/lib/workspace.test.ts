import { describe, expect, it } from 'vitest';
import { createTranslate } from './i18n/i18n';
import {
  ACTIVITIES,
  activityNote,
  lastSongOffer,
  transportInfo,
} from './workspace';
import {
  createMemoryStorage,
  loadLastSong,
  saveLastSong,
  LAST_SONG_KEY,
} from './storage';
import type { SongEntry } from './syncTypes';

const entry = (songId: string, title = songId): SongEntry => ({
  songId,
  title,
  summary: '',
  parts: '',
  modifiedTime: '2026-12-13T00:00:00Z',
});

describe('ACTIVITIES', () => {
  it('lists the five views, アレンジ / 譜面 / MIX / 受信箱 usable since D7-1', () => {
    expect(ACTIVITIES.map((a) => a.view)).toEqual([
      'arrange',
      'score',
      'mix',
      'inbox',
      'browser',
    ]);
    expect(ACTIVITIES.filter((a) => !a.stage).map((a) => a.view)).toEqual([
      'arrange',
      'score',
      'mix',
      'inbox',
    ]);
  });

  it('says which stage builds a view not there yet', () => {
    const t = createTranslate('ja');
    expect(activityNote(ACTIVITIES[4], t)).toBe(
      'ブラウザは D6 以降 で作ります',
    );
    expect(activityNote(ACTIVITIES[1], t)).toBeUndefined();
  });
});

describe('transportInfo', () => {
  it('reads tempo, time signature and key', () => {
    expect(
      transportInfo('{title: A}\n{key: G}\n{tempo: 120}\n{time: 3/4}\n'),
    ).toEqual({ tempo: 120, timeSig: '3/4', key: 'G' });
  });

  it('leaves out what is missing or unreadable', () => {
    expect(transportInfo('{title: A}\n{time: 3/}\n')).toEqual({});
    expect(transportInfo('')).toEqual({});
    expect(transportInfo(null)).toEqual({});
  });
});

describe('last song', () => {
  it('round-trips through storage and ignores broken values', () => {
    const storage = createMemoryStorage();
    expect(loadLastSong(storage)).toBeNull();
    saveLastSong(storage, { songId: 's1', at: '2026-12-13T01:00:00Z' });
    expect(loadLastSong(storage)).toEqual({
      songId: 's1',
      at: '2026-12-13T01:00:00Z',
    });
    storage.setItem(LAST_SONG_KEY, '{"songId": 3}');
    expect(loadLastSong(storage)).toBeNull();
    storage.setItem(LAST_SONG_KEY, 'not json');
    expect(loadLastSong(storage)).toBeNull();
  });

  it('is offered only while the song is still listed', () => {
    const last = { songId: 's2', at: '2026-12-13T01:00:00Z' };
    expect(lastSongOffer(last, [entry('s1'), entry('s2', '曲B')])).toEqual(
      entry('s2', '曲B'),
    );
    expect(lastSongOffer(last, [entry('s1')])).toBeNull();
    expect(lastSongOffer(null, [entry('s1')])).toBeNull();
  });
});
