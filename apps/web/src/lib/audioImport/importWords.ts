/** What the arrange view says and shows about an import (D12): pure. */
import type { MessageKey, Translate } from '../i18n/i18n';
import type { ImportDamage, ImportFile } from './audioImport';
import type {
  ImportJob,
  ImportNotice,
  ImportRow,
  ImportState,
  ImportTarget,
} from './importer';
import type { ImportLimit } from './place';

/** Why files over the window are not taken. */
export type ImportRefusal =
  | { kind: 'recording' | 'folder' | 'busy' }
  | { kind: 'limit'; limit: ImportLimit };

export function refusalWords(
  why: ImportRefusal,
  t: Translate,
): [string, string] {
  switch (why.kind) {
    case 'recording':
      return [
        t('arrange.import.refuse.recording'),
        t('arrange.import.refuse.recordingNote'),
      ];
    case 'folder':
      return [
        t('arrange.import.refuse.folder'),
        t('arrange.import.refuse.folderNote'),
      ];
    case 'busy':
      return [
        t('arrange.import.refuse.busy'),
        t('arrange.import.refuse.busyNote'),
      ];
    default:
      return limitWords(why.limit, t);
  }
}

function limitWords(limit: ImportLimit, t: Translate): [string, string] {
  const counts = { left: String(limit.left), count: String(limit.wanted) };
  return limit.kind === 'tracks'
    ? [
        t('arrange.import.refuse.tracks'),
        t('arrange.import.refuse.tracksNote', counts),
      ]
    : [
        t('arrange.import.refuse.clips'),
        t('arrange.import.refuse.clipsNote', counts),
      ];
}

/** A file that is not in the song yet, as its frame shows it. */
export interface Ghost {
  key: string;
  name: string;
  mark: 'waiting' | 'reading' | 'read' | 'recording' | 'failed' | 'asking';
  text: string;
  /** Known once read. */
  frames?: { frames: number; rate: number };
  /** Where it was dropped. */
  track: string | null;
  place: ImportTarget['place'];
  /** What its × gives up: a file being read, or one that waits for an answer. */
  giveUp: { file: number } | { row: string } | null;
}

function jobGhost(
  file: ImportFile,
  job: ImportJob,
  t: Translate,
): Omit<Ghost, 'key' | 'track' | 'place' | 'giveUp'> | null {
  const { name } = file;
  switch (file.state) {
    case 'cancelled':
      return null;
    case 'waiting':
      return { name, mark: 'waiting', text: t('arrange.import.file.waiting') };
    case 'reading':
      return {
        name,
        mark: 'reading',
        text: t('arrange.import.file.reading', {
          percent: String(Math.round(file.progress * 100)),
        }),
      };
    case 'failed':
      return { name, mark: 'failed', text: t('arrange.import.file.failed') };
    default:
      return {
        name,
        frames: file.info,
        ...(file.info.damage
          ? { mark: 'asking', text: t('arrange.import.file.damaged') }
          : job.phase === 'recording'
            ? { mark: 'recording', text: t('arrange.import.file.recording') }
            : job.phase === 'storing'
              ? { mark: 'read', text: t('arrange.import.file.storing') }
              : { mark: 'read', text: t('arrange.import.file.read') }),
      };
  }
}

/** The frames to draw, each with the track it was dropped on. */
export function importGhosts(state: ImportState, t: Translate): Ghost[] {
  const { job } = state;
  const reading = !job?.shown
    ? []
    : job.files.flatMap((file) => {
        const ghost = jobGhost(file, job, t);
        if (!ghost) return [];
        return [
          {
            ...ghost,
            key: `${job.batch}-${file.id}`,
            ...job.target,
            giveUp:
              job.phase === 'storing' || ghost.mark === 'failed'
                ? null
                : { file: file.id },
          },
        ];
      });
  const asking = state.rows.flatMap((row) =>
    row.state !== 'asking' && row.state !== 'placing'
      ? []
      : [
          {
            key: row.key,
            name: row.name,
            mark: 'asking' as const,
            text: t(
              row.state === 'asking'
                ? 'arrange.import.file.asking'
                : 'arrange.import.file.storing',
            ),
            ...(row.info ? { frames: row.info } : {}),
            ...row.target,
            giveUp: row.state === 'asking' ? { row: row.key } : null,
          },
        ],
  );
  return [...asking, ...reading];
}

/** Bytes as 「1.6」 (GB). */
export function gb(bytes: number): string {
  return Math.max(0.1, bytes / 2 ** 30).toFixed(1);
}

export function noticeWords(notice: ImportNotice, t: Translate): string {
  switch (notice.kind) {
    case 'memory':
      return t('arrange.import.memory.band', { over: gb(notice.over) });
    case 'folder':
      return refusalWords({ kind: 'folder' }, t).join('。');
    case 'noRoot':
      return t('arrange.import.noRoot');
    case 'failed':
      return t('arrange.import.failed', { error: notice.error });
    case 'left':
      return t('arrange.import.left', {
        title: notice.title,
        count: String(notice.count),
      });
    default:
      return limitWords(notice.limit, t).join('。');
  }
}

export function importCounts(rows: readonly ImportRow[]) {
  const of = (...states: ImportRow['state'][]) =>
    rows.filter((r) => states.includes(r.state)).length;
  return {
    placed: of('placed'),
    asking: of('asking', 'placing'),
    failed: of('failed'),
  };
}

export function resultWords(rows: readonly ImportRow[], t: Translate): string {
  const { placed, asking, failed } = importCounts(rows);
  return [
    ...(placed > 0
      ? [t('arrange.import.done', { count: String(placed) })]
      : []),
    ...(asking > 0
      ? [t('arrange.import.waitingAnswer', { count: String(asking) })]
      : []),
    ...(failed > 0
      ? [t('arrange.import.notPlaced', { count: String(failed) })]
      : []),
  ].join(' · ');
}

/** What the band says now; null = nothing to say. */
export function importWords(state: ImportState, t: Translate): string | null {
  const { job, rows, notice } = state;
  if (job?.shown) {
    const files = job.files.filter((f) => f.state !== 'cancelled');
    const read = files.filter(
      (f) => f.state === 'read' || f.state === 'stored',
    );
    if (job.phase === 'recording')
      return read.length === 1
        ? t('arrange.import.recordingOne', { name: read[0].name })
        : t('arrange.import.recording', { count: String(read.length) });
    const reading = t('arrange.import.reading', {
      count: String(files.length),
    });
    return read.length > 0
      ? `${reading} · ${t('arrange.import.read', { count: String(read.length) })}`
      : reading;
  }
  if (notice) return noticeWords(notice, t);
  return resultWords(rows, t) || null;
}

const REASONS: Record<string, MessageKey> = {
  unsupported: 'arrange.import.reason.unsupported',
  damaged: 'arrange.import.reason.damaged',
  cannotOpen: 'arrange.import.reason.cannotOpen',
  empty: 'arrange.import.reason.empty',
  tooLong: 'arrange.import.reason.tooLong',
  noSpace: 'arrange.import.reason.noSpace',
  folder: 'arrange.import.refuse.folder',
  notWritten: 'arrange.import.reason.notWritten',
};

/** Why a file could not be used. */
export function reasonWords(
  reason: string,
  message: string,
  t: Translate,
): string {
  const key = REASONS[reason];
  return key
    ? t(key)
    : t('arrange.import.failed', { error: message || reason });
}

/** Seconds → 「2:13」. */
export function clock(seconds: number): string {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Where a file is damaged, a line for each kind. */
export function damageWords(damage: ImportDamage, t: Translate): string[] {
  const lines: [number | undefined, MessageKey][] = [
    [damage.shiftedAt, 'arrange.import.damage.shifted'],
    [damage.holeAt, 'arrange.import.damage.hole'],
    [damage.cutAt, 'arrange.import.damage.cut'],
  ];
  return lines.flatMap(([at, key]) =>
    at === undefined || at === null ? [] : [t(key, { time: clock(at) })],
  );
}
