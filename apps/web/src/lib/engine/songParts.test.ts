import { describe, expect, it } from 'vitest';
import { parseSong } from '../parseSong';
import { saintsSampleText } from '../saintsSample';
import { createFakeEngine } from './fakeEngine';
import {
  CHORD_BASS_PART_ID,
  CHORDS_PART_ID,
  instrumentFor,
  loadSong,
  songToEngine,
  type EnginePart,
} from './songParts';

const Q = 960;
const BAR = 4 * Q;

/** Each strike of the chord part as [tick, ticks, its lowest key]. */
const lowest = (p: EnginePart) => {
  const at = new Map<number, [number, number, number]>();
  for (const [t, d, k] of p.notes) {
    const was = at.get(t);
    if (!was || k < was[2]) at.set(t, [t, d, k]);
  }
  return [...at.values()];
};

const part = (parts: EnginePart[], id: string) => {
  const p = parts.find((x) => x.id === id);
  if (!p) throw new Error(`no part ${id}`);
  return p;
};

describe('songToEngine', () => {
  it('plays the sample song: melody, shuffled drums, chords and a bass', () => {
    const s = songToEngine(parseSong(saintsSampleText));
    expect(s.tempo).toBe(116);
    expect(s.beatsPerBar).toBe(4);
    expect(s.bars).toBe(32);
    expect(s.endTick).toBe(32 * BAR);
    expect(s.skipped).toEqual([]);
    expect(s.parts.map((p) => [p.id, p.instrument, p.source])).toEqual([
      ['Vocal', 'lead', 'part'],
      ['Drums', 'drums', 'part'],
      [CHORDS_PART_ID, 'chords', 'chords'],
      [CHORD_BASS_PART_ID, 'bass', 'chordBass'],
    ]);
    // 「Oh when the saints」: a quarter rest, then C4 E4 F4, G4 a whole bar.
    expect(part(s.parts, 'Vocal').notes.slice(0, 4)).toEqual([
      [Q, Q, 60, 90],
      [2 * Q, Q, 64, 90],
      [3 * Q, Q, 65, 90],
      [BAR, BAR, 67, 90],
    ]);
    // The chart's chords follow the lyrics: [C] on 「saints」 (bar 2).
    const chords = part(s.parts, CHORDS_PART_ID).notes;
    expect(chords[0]).toEqual([BAR, BAR, 48, 80]);
    expect(chords.slice(0, 3).map((n) => n[2])).toEqual([48, 52, 55]);
    const bass = part(s.parts, CHORD_BASS_PART_ID).notes;
    expect(bass[0]).toEqual([BAR, Q - 40, 36, 95]);
  });

  it('swings off-beat eighths in a shuffled section, every part', () => {
    const text = `{title: t}
{time: 4/4}
{start_of_part: Drums}
\\instrument percussion
\\section "A"
\\tf triplet8th
:8 HH HH HH HH HH HH HH HH |
{end_of_part}
{start_of_part: Lead}
\\section "A"
:8 C4 D4 :4 r r r |
{end_of_part}
`;
    const s = songToEngine(parseSong(text));
    const hats = part(s.parts, 'Drums').notes.map((n) => n[0]);
    expect(hats.slice(0, 4)).toEqual([0, 640, Q, Q + 640]);
    expect(part(s.parts, 'Lead').notes.map((n) => n[0])).toEqual([0, 640]);
  });

  it('reads drum velocities, tuplets and a dash chart', () => {
    const text = `{title: t}
{time: 4/4}
{start_of_verse: A}
[C]----[G]----|[Am]--------|
{end_of_verse}
{start_of_part: Drums}
\\instrument percussion
\\section "A"
:4 BD{ac} SD{g} :8 HH{tu 3} HH{tu 3} HH{tu 3} :4 r |
:1 CR |
{end_of_part}
`;
    const s = songToEngine(parseSong(text));
    expect(s.bars).toBe(2);
    expect(part(s.parts, 'Drums').notes).toEqual([
      [0, Q, 36, 115],
      [Q, Q, 38, 40],
      [2 * Q, 320, 42, 90],
      [2 * Q + 320, 320, 42, 90],
      [2 * Q + 640, 320, 42, 90],
      [BAR, BAR, 49, 90],
    ]);
    expect(lowest(part(s.parts, CHORDS_PART_ID))).toEqual([
      [0, 2 * Q, 48],
      [2 * Q, 2 * Q, 55],
      [BAR, BAR, 57],
    ]);
  });

  it('stretches chords without timing over the section, and strikes them each bar', () => {
    const text = `{title: t}
{time: 4/4}
{start_of_verse: A}
[C]la la [F]la
{end_of_verse}
{start_of_part: Bass}
\\section "A"
:1 C2 | C2 | F2 | F2 |
{end_of_part}
`;
    const s = songToEngine(parseSong(text));
    expect(s.parts.map((p) => p.id)).toEqual(['Bass', CHORDS_PART_ID]);
    expect(part(s.parts, 'Bass').instrument).toBe('bass');
    expect(lowest(part(s.parts, CHORDS_PART_ID))).toEqual([
      [0, BAR, 48],
      [BAR, BAR, 48],
      [2 * BAR, BAR, 53],
      [3 * BAR, BAR, 53],
    ]);
  });

  it('sends whole ticks for chords taken from tuplet notes', () => {
    const text = `{title: t}
{time: 4/4}
{start_of_verse: A}
la
{end_of_verse}
{start_of_part: Lead}
\\section "A"
:4 C4{tu 7 ch "C"} C4{tu 7} C4{tu 7 ch "F"} C4{tu 7} C4{tu 7} C4{tu 7} C4{tu 7 ch "G"} |
{end_of_part}
`;
    const s = songToEngine(parseSong(text));
    expect(s.skipped).toEqual([]);
    const notes = [
      ...part(s.parts, CHORDS_PART_ID).notes,
      ...part(s.parts, CHORD_BASS_PART_ID).notes,
    ];
    expect(notes.length).toBeGreaterThan(0);
    for (const [tick, ticks] of notes) {
      expect(Number.isInteger(tick), `${tick}`).toBe(true);
      expect(Number.isInteger(ticks), `${ticks}`).toBe(true);
      expect(ticks).toBeGreaterThan(0);
    }
    // F at 2 × 4/7 of a whole note, G at 6 × …: rounded, no gaps.
    expect(lowest(part(s.parts, CHORDS_PART_ID))).toEqual([
      [0, 1097, 48],
      [1097, 2194, 53],
      [3291, 549, 55],
    ]);
  });

  it('plays a chart alone, one chord a bar, and keeps unknown chords silent', () => {
    const text = `{title: t}
{tempo: 90}
{start_of_verse: A}
[C] [Xq] [G]
{end_of_verse}
`;
    const s = songToEngine(parseSong(text));
    expect(s.tempo).toBe(90);
    expect(s.bars).toBe(3);
    const starts = [
      ...new Set(part(s.parts, CHORDS_PART_ID).notes.map((n) => n[0])),
    ];
    expect(starts).toEqual([0, 2 * BAR]);
  });

  it('names what it cannot read: a section, or a whole part', () => {
    const text = `{title: t}
{start_of_part: Lead}
\\section "A"
:4 C4 D4 E4 F4 |
\\section "B"
:4 C4 D4 E4 F4 {tempo 90} |
{end_of_part}
`;
    const s = songToEngine(parseSong(text));
    expect(s.skipped).toEqual([
      expect.objectContaining({ part: 'Lead', section: 'B' }),
    ]);
    expect(part(s.parts, 'Lead').notes).toHaveLength(4);

    const broken = songToEngine(
      parseSong(`{title: t}
{start_of_part: Lead}
\\section "A"
:4 C4 D4 E4 F4{zz} |
{end_of_part}
`),
    );
    expect(broken.skipped).toEqual([
      expect.objectContaining({ part: 'Lead', section: '' }),
    ]);
  });

  it('guesses instruments from part names', () => {
    expect(instrumentFor('ベース')).toBe('bass');
    expect(instrumentFor('E.Bass')).toBe('bass');
    expect(instrumentFor('ピアノ')).toBe('chords');
    expect(instrumentFor('Gt.')).toBe('lead');
    expect(instrumentFor('ボーカル')).toBe('lead');
  });
});

describe('loadSong', () => {
  it('sends the tempo and the parts, and removes parts that are gone', async () => {
    const engine = createFakeEngine({ state: 'running' });
    await engine.start();
    await engine.call('project.set', { id: 'song' });
    const s = songToEngine(parseSong(saintsSampleText));
    const sent = new Map([['old part', '']]);
    await loadSong(engine, 'song', s, sent);
    const ids = [...sent.keys()];
    expect(ids).toHaveLength(4);
    expect(engine.calls[1]).toEqual({
      method: 'transport.tempo',
      params: { bpm: 116, beatsPerBar: 4 },
    });
    expect(engine.calls[2]).toEqual({
      method: 'part.remove',
      params: { project: 'song', id: 'old part' },
    });
    expect(Object.keys(engine.parts.song)).toEqual(ids);
    expect(engine.parts.song.Drums.instrument).toBe('drums');
    const mix = await engine.call('part.mix', {
      project: 'song',
      parts: { Drums: { mute: true }, ギター: { mute: true } },
    });
    expect(mix).toEqual({ missing: ['ギター'] });
    expect(engine.parts.song.Drums.mute).toBe(true);

    // Once more: only the part that reads differently goes again.
    const before = engine.calls.length;
    const parts = s.parts.map((p) =>
      p.id === 'Vocal' ? { ...p, notes: p.notes.slice(1) } : { ...p },
    );
    await loadSong(engine, 'song', { ...s, parts }, sent);
    expect(engine.calls.slice(before).map((c) => c.params?.id)).toEqual([
      undefined,
      'Vocal',
    ]);
  });
});
