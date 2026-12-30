/**
 * The roles of the initial balance (D7-4, docs/mix-design.md §1, §9 の 7):
 * a part's comes from its instrument; an audio track's is its `role:`
 * setting, else guessed from its name (「Vo」「歌」 → 歌, 「Gt」 → コード, …).
 */
import type { MessageKey } from '../i18n/i18n';
import { TRACK_ROLES, type TimelineTrack, type TrackRole } from '../timeline';
import type { EngineInstrument } from './songParts';

export { TRACK_ROLES, type TrackRole };

export const ROLE_LABEL: Record<TrackRole, MessageKey> = {
  drums: 'role.drums',
  bass: 'role.bass',
  chords: 'role.chords',
  lead: 'role.lead',
  vocal: 'role.vocal',
  other: 'role.other',
};

/**
 * Latin words, whole: 「Gt L」「Vo2」 match, 「Organ」 is not 「or」.
 * `sided` lets an L / R side be glued on (「GtL」「OHR」): only for the
 * roles recorded in stereo pairs, since 「Bar」 is not 「Ba」 + R and
 * 「Vol」 not 「Vo」 + L.
 */
const word = (alternatives: string, sided = false) =>
  new RegExp(`(?<![a-z])(?:${alternatives})${sided ? '[lr]?' : ''}(?![a-z])`);

/** In order: the first that matches wins (「Lead Vo」 is a vocal). */
const GUESSES: [TrackRole, RegExp[]][] = [
  [
    'vocal',
    [
      word('vo|vox|vocals?|voice|cho|chorus|choir|harmony|bv|bgv|lv|mc'),
      /歌|うた|唄|ボーカル|ヴォーカル|コーラス|ハモ|ボイス/,
    ],
  ],
  [
    'drums',
    [
      word(
        'drums?|dr|kick|kik|bd|snare|sd|hh|hats?|hi-?hat|oh|overheads?|toms?|ft|ride|crash|cymbals?|room|perc|percussion|cajon|shaker|tamb(?:ourine)?',
        true,
      ),
      /ドラム|バスドラ|キック|スネア|ハイハット|タム|シンバル|パーカッション|カホン|タンバリン|シェイカー/,
    ],
  ],
  ['bass', [word('ba|bass|bs|eb|wb|sub'), /ベース|バス/]],
  [
    'lead',
    [
      word(
        'lead|ld|solo|sax|saxophone|tp|tpt|trumpet|tb|trombone|fl|flute|vn|violin|harmonica|melody',
      ),
      /リード|ソロ|サックス|トランペット|トロンボーン|フルート|バイオリン|ヴァイオリン|ハーモニカ|メロディ/,
    ],
  ],
  [
    'chords',
    [
      word(
        'gt|gtr|guitars?|ag|eg|keys?|keyboards?|kb|kbd|piano|pf|pno|ep|rhodes|organ|org|synth|syn|pad|strings?|str|uke|ukulele',
        true,
      ),
      /ギタ|キーボード|鍵盤|ピアノ|オルガン|シンセ|パッド|ストリングス|弦|ウクレレ|アコギ|エレキ/,
    ],
  ],
];

/** The role a track's name suggests (「その他」 when none does). */
export function guessRole(name: string): TrackRole {
  const text = name.normalize('NFKC').toLowerCase();
  for (const [role, tests] of GUESSES) {
    if (tests.some((re) => re.test(text))) return role;
  }
  return 'other';
}

/**
 * A track's role and whether it was guessed: from a MIDI track's sound
 * (D11), else from its name.
 */
export function trackRole(
  track: Pick<TimelineTrack, 'name' | 'role' | 'sound'>,
): {
  role: TrackRole;
  guessed: boolean;
} {
  return track.role
    ? { role: track.role, guessed: false }
    : { role: track.sound ?? guessRole(track.name), guessed: true };
}

/** A part's role: its instrument's. */
export function partRole(instrument: EngineInstrument): TrackRole {
  return instrument;
}
