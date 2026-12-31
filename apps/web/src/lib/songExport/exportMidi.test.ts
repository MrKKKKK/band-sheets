import { describe, expect, it } from 'vitest';
import { MIDI_SONG } from './exportFixture';
import { midiExportRequest, midiExportTracks } from './exportMidi';
import { readExportSong } from './exportSong';

const from = readExportSong(MIDI_SONG)!;

describe('the MIDI tracks for a .mid (#340)', () => {
  it('are all of them, with the clips that sound', () => {
    expect(
      midiExportTracks(from).map((t) => [t.name, t.clips.map((c) => c.id)]),
    ).toEqual([
      ['ピアノ', ['midi-1']],
      ['aD5', ['midi-3']],
      ['空', []],
    ]);
  });

  it('go with the tempo and every bar', () => {
    const request = midiExportRequest(from, 's1', '夜の坂道', null);
    expect(request).toMatchObject({ song: 's1', name: '夜の坂道', bpm: 96 });
    expect(request.bars).toEqual([
      [3, 4],
      [3, 4],
    ]);
    expect(request.tracks.map((t) => t.id)).toEqual(['m1', 'm2']);
    expect(request.tracks[1]).toMatchObject({ sound: 'drums', kit: 'ad5' });
    expect(request.tracks[1].clips[0]).toMatchObject({ tick: 2880, len: 960 });
  });

  it('or only one, whose name the file gets', () => {
    const request = midiExportRequest(from, 's1', '夜の坂道', 'm2');
    expect(request.name).toBe('夜の坂道 - aD5');
    expect(request.title).toBe('夜の坂道');
    expect(request.tracks).toHaveLength(1);
  });
});
