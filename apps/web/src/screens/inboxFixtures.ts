import type { InboxScanState } from '../hooks/useInboxScan';
import type { InboxScan } from '../lib/sync/inboxScan';
import type { SongEntry } from '../lib/syncTypes';

const at = (s: string) => Date.parse(s);

/** Three songs as this device last scanned them (tests, stories). */
export const INBOX_SCAN: InboxScan = {
  v: 2,
  device: 'wme',
  scannedAt: at('2026-12-12T21:05:00+09:00'),
  failed: [],
  songs: [
    {
      songId: 'dawn',
      fingerprint: 'f1',
      isMainline: true,
      inbox: [
        {
          writer: 'wtablet',
          blocks: [
            {
              id: 'verse',
              kind: 'changed',
              place: 'chart',
              label: 'Verse',
              mainline:
                '{start_of_verse: Verse}\n[C]夜明けの [G]空に [Am]歌が [F]ひびく\n{end_of_verse}\n',
              proposed:
                '{start_of_verse: Verse}\n[C]夜明けの [G]空に [Am7]歌が [Fmaj7]ひびく\n{end_of_verse}\n',
            },
            {
              id: 'chorus',
              kind: 'changed',
              place: 'chart',
              label: 'Chorus',
              mainline:
                '{start_of_chorus: Chorus}\n[F]光の [G]中へ [C]走る\n{end_of_chorus}\n',
              proposed:
                '{start_of_chorus: Chorus}\n[F]光の [G]中へ [Em]走る [Am]\n{end_of_chorus}\n',
            },
          ],
        },
      ],
      waiting: [],
      results: [],
      sketch: null,
    },
    {
      songId: 'star',
      fingerprint: 'f2',
      isMainline: true,
      inbox: [
        {
          writer: 'wlaptop',
          blocks: [
            {
              id: 'bridge',
              kind: 'added',
              place: 'chart',
              label: 'Bridge',
              mainline: null,
              proposed:
                '{start_of_bridge: Bridge}\n[Am]ずっと\n{end_of_bridge}\n',
            },
          ],
        },
      ],
      waiting: [],
      results: [],
      sketch: null,
    },
    {
      songId: 'sea',
      fingerprint: 'f3',
      isMainline: false,
      inbox: [],
      waiting: [
        {
          id: 'intro',
          kind: 'changed',
          place: 'chart',
          label: 'Intro',
          mainline: '{start_of_verse: Intro}\n[C]\n{end_of_verse}\n',
          proposed: '{start_of_verse: Intro}\n[Cadd9]\n{end_of_verse}\n',
          state: 'sent',
        },
      ],
      results: [
        {
          id: 'bridge',
          decision: 'adopted',
          message: 'いい流れ。そのまま使います',
          by: 'powner',
          at: at('2026-12-11T18:02:00+09:00'),
          place: 'chart',
          label: 'Bridge',
        },
        {
          id: 'chorus',
          decision: 'declined',
          message: 'キーが高すぎるかも',
          by: 'powner',
          at: at('2026-12-10T23:40:00+09:00'),
          place: 'chart',
          label: 'サビ',
        },
      ],
      sketch: null,
    },
    {
      songId: 'riff',
      fingerprint: 'f4',
      isMainline: true,
      inbox: [],
      waiting: [],
      results: [],
      sketch:
        '{title: 海辺のリフ}\n\n{start_of_verse: リフ}\n[Em]波の [C]音 [D]から\n{end_of_verse}\n',
    },
  ],
};

const song = (songId: string, title: string): SongEntry => ({
  songId,
  title,
  summary: '',
  parts: '',
  fileId: `file-${songId}`,
});

export const INBOX_SONGS: SongEntry[] = [
  song('dawn', '夜明けの歌'),
  song('star', 'きらきら星'),
  song('sea', '海辺のテーマ'),
  { ...song('riff', '海辺のリフ'), sketch: true },
];

/** A state over `scan` (nothing runs; `run` resolves at once). */
export function inboxState(
  over: Partial<InboxScanState> = {},
  seen: Record<string, string[]> = {},
): InboxScanState {
  return {
    available: true,
    scan: INBOX_SCAN,
    progress: null,
    failed: false,
    run: () => Promise.resolve(),
    seen: (id) => seen[id] ?? [],
    markSeen: () => undefined,
    ...over,
  };
}
