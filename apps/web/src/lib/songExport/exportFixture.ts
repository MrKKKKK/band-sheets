/** A song with everything an export asks about, for tests and stories. */
export const BLOB = `${'a'.repeat(64)}.wav`;
const VST = 'vst3:0123456789ABCDEF0123456789ABCDEF';

/** 4 bars at ♩=120 (8 s); the vocal's second clip ends at 9 s. */
export const EXPORT_SONG = `{title: 夜の坂道}
{tempo: 120}
{start_of_verse: A}
[C]--------|[G]--------|[Am]--------|[F]--------|
{end_of_verse}
{start_of_part: ドラム}
\\instrument percussion
\\section "A"
:4 BD SD BD SD | BD SD BD SD | BD SD BD SD | BD SD BD SD |
{end_of_part}
{x_track: vo | ボーカル | audio}
{x_track: gt | ギター | audio}
{x_track: rv | リバーブ | return}
{x_clip: take-1 | vo | ${BLOB} | bar: 1.1 | in: 0 | len: 96000 | rate: 48000}
{x_clip: take-2 | vo | ${'b'.repeat(64)}.wav | bar: 4.1 | in: 0 | len: 144000 | rate: 48000}
{x_clip: take-3 | gt | ${'c'.repeat(64)}.wav | bar: 2.1 | in: 0 | len: 48000 | rate: 48000}
{x_mix: track:vo | gain: -3 | send: rv -12}
{x_mix: master | gain: -2}
{x_insert: fx1 | track:vo | ${VST} | OldComp}
{x_insert: fx2 | master | ${VST} | Limiter}
`;

/** A song of 4 bars with a recording, in B♭. */
const songB = (title: string, tempo: number) => `{title: ${title}}
{key: Bb}
{tempo: ${tempo}}
{start_of_verse: A}
[Bb]--------|[F]--------|[Gm]--------|[Eb]--------|
{end_of_verse}
{x_track: gt | ギター | audio}
{x_clip: take-1 | gt | ${'d'.repeat(64)}.wav | bar: 1.1 | in: 0 | len: 96000 | rate: 48000}
`;

/** Its songs: as written, transposed, faster, not here, not to be read. */
export const EXPORT_SET = `{title: 2026冬ライブ}
{kind: setlist}
{song: s1 | 夜の坂道 | base: latest}
{song: s2 | 曲A | base: latest | transpose: 2}
{song: s2 | 曲A | base: latest | tempo: 140}
{song: gone | 新曲（仮） | base: latest}
`;

/** Stable, like Root's. */
export const exportSetSongOf = (id: string) =>
  ({
    s1: { title: '夜の坂道', text: EXPORT_SONG },
    s2: { title: '曲A', text: songB('曲A', 120) },
    gone: { title: '新曲（仮）', text: null },
  })[id] ?? null;

/** 2 bars of 3/4 with MIDI tracks: a muted clip, and a track without any. */
export const MIDI_SONG = `{title: 夜の坂道}
{tempo: 96}
{time: 3/4}
{start_of_verse: A}
[C]------|[G]------|
{end_of_verse}
{x_track: m1 | ピアノ | midi | sound: chords}
{x_track: m2 | aD5 | midi | sound: drums | kit: ad5}
{x_track: m3 | 空 | midi}
{x_clip: midi-1 | m1 | ${'e'.repeat(64)}.mid | bar: 1.1 | in: 0 | len: 2880}
{x_clip: midi-2 | m1 | ${'f'.repeat(64)}.mid | bar: 1.1 | in: 0 | len: 2880 | mute: 1}
{x_clip: midi-3 | m2 | ${'f'.repeat(64)}.mid | bar: 2.1 | in: 0 | len: 960}
`;
