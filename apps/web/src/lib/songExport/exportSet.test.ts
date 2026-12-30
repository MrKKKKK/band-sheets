import { describe, expect, it } from 'vitest';
import { parseBandset } from '../bandset';
import {
  createMemoryStorage,
  loadSetOriginals,
  saveSetOriginals,
} from '../storage';
import { BLOB, EXPORT_SET, exportSetSongOf } from './exportFixture';
import {
  playedAs,
  readSetSong,
  setNeeds,
  setRequest,
  setRows,
  setSongSeconds,
  setTroubles,
} from './exportSet';

const rows = setRows(parseBandset(EXPORT_SET), exportSetSongOf);
const reads = rows.map(readSetSong);
const none: ReadonlySet<string> = new Set();
const choice = {
  format: 'wav',
  bits: 24,
  kbps: 320,
  rate: 48000,
  align: false,
  lufs: -14,
} as const;

describe('a setlist as files (#328)', () => {
  it('names its rows apart, also a song that is in it twice', () => {
    expect(rows.map((r) => r.key)).toEqual(['s1#1', 's2#1', 's2#2', 'gone#1']);
    expect(rows.map((r) => r.number)).toEqual([1, 2, 3, 4]);
    expect(rows[3].text).toBeNull();
    expect(reads[3]).toBeNull();
  });

  it('tells which recordings another key or tempo silences', () => {
    expect(reads.map((r) => r?.loses)).toEqual([
      [],
      ['ギター'],
      ['ギター'],
      undefined,
    ]);
    expect(playedAs(rows[0], reads[0]!, none).played).toBe('same');
    const silent = playedAs(rows[2], reads[2]!, none);
    expect(silent.played).toBe('silent');
    expect(silent.from.engine.clips).toEqual([]);
    const own = playedAs(rows[2], reads[2]!, new Set(['s2#2']));
    expect(own.played).toBe('original');
    expect(own.from.engine.clips).toHaveLength(1);
    // 4 bars at ♩=140 and at ♩=120.
    expect(setSongSeconds(silent.from)).toBeCloseTo((16 * 60) / 140, 3);
    expect(setSongSeconds(own.from)).toBeCloseTo(8, 3);
  });

  it('knows what this PC lacks of what is written', () => {
    const { from } = playedAs(rows[0], reads[0]!, none);
    const needs = setNeeds([from]);
    expect(needs.blobs).toContain(BLOB);
    expect(needs.plugins).toHaveLength(1);
    const troubles = setTroubles(from, { ...needs, blobs: [BLOB] });
    expect(troubles.inserts.map((i) => [i.insert, i.state])).toEqual([
      ['fx1', 'missing'],
      ['fx2', 'missing'],
    ]);
    expect(troubles.clips.map((c) => c.id)).toEqual(['take-1']);
    // A song without its recordings lacks none.
    expect(setNeeds([playedAs(rows[1], reads[1]!, none).from]).blobs).toEqual(
      [],
    );
  });

  it('asks for every song at once, each with its own calls', async () => {
    const songs = [0, 1].map((i) => ({
      row: rows[i],
      ...playedAs(rows[i], reads[i]!, none),
    }));
    const request = await setRequest(
      { id: 'set-1', folder: '2026冬ライブ' },
      choice,
      songs,
    );
    expect(request).toMatchObject({
      song: 'set-1',
      folder: '2026冬ライブ',
      again: false,
      bits: 24,
    });
    expect(request.songs.map((s) => [s.number, s.played])).toEqual([
      [1, 'same'],
      [2, 'silent'],
    ]);
    const methods = (i: number) => request.songs[i].calls.map((c) => c.method);
    expect(methods(0)).toContain('clip.set');
    expect(methods(1)).not.toContain('clip.set');
    // Never a project the playing engine has.
    for (const { calls } of request.songs)
      for (const { params } of calls)
        if (params.project !== undefined) expect(params.project).toBe('set');
  });

  it('remembers on this device which songs keep their key', () => {
    const storage = createMemoryStorage();
    expect(loadSetOriginals(storage, 'set-1')).toEqual([]);
    saveSetOriginals(storage, 'set-1', ['s2#1']);
    expect(loadSetOriginals(storage, 'set-1')).toEqual(['s2#1']);
    expect(loadSetOriginals(storage, 'set-2')).toEqual([]);
    saveSetOriginals(storage, 'set-1', []);
    expect(loadSetOriginals(storage, 'set-1')).toEqual([]);
  });
});
