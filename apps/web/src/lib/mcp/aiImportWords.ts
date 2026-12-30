/** What the card about an AI's `import_audio` says (D12): pure. */
import { clock, damageWords, reasonWords } from '../audioImport/importWords';
import type { MessageKey, Translate } from '../i18n/i18n';
import type {
  AiImportAsk,
  AiImportCause,
  AiImportResult,
  AiImportState,
} from './aiImport';

type Asking = Extract<AiImportState, { phase: 'asking' }>;

/** Files shown before 「ほか N 個をすべて見る」. */
export const FIRST_FILES = 7;

/** 「4 つ」, 「24 個」. */
export function countWords(count: number, t: Translate): string {
  return t(count < 10 ? 'ai.import.count' : 'ai.import.countMany', {
    count: String(count),
  });
}

/** Where the files go: 「「サビ」の 1 小節目（曲の 33 小節目）」. */
export function placeWords({ ask, place }: Asking, t: Translate): string {
  const beat = (bar: number) =>
    ask.beat === 1
      ? t('ai.import.place.bar', { bar: String(bar) })
      : t('ai.import.place.beat', { bar: String(bar), beat: String(ask.beat) });
  const { section, occurrence } = ask;
  if (section === null)
    return t('ai.import.place.song', { place: beat(place.bar) });
  const params = {
    section,
    place: beat(ask.bar),
    bar: String(place.bar),
    n: String(occurrence),
  };
  return occurrence === 1
    ? t('ai.import.place.section', params)
    : t('ai.import.place.sectionNth', params);
}

export function trackWords({ ask, trackName }: Asking, t: Translate): string {
  if (trackName !== null) return t('ai.import.track.of', { name: trackName });
  return ask.files.length === 1
    ? t('ai.import.track.new')
    : t('ai.import.track.newMany', { count: String(ask.files.length) });
}

export interface FileGroup {
  folder: string;
  names: string[];
}

/** The files by folder, in the order asked; the first `most` of them. */
export function fileGroups(
  files: AiImportAsk['files'],
  most = Infinity,
): FileGroup[] {
  const groups = new Map<string, string[]>();
  for (const { folder, name } of files) {
    const names = groups.get(folder);
    if (names) names.push(name);
    else groups.set(folder, [name]);
  }
  let left = most;
  return [...groups].flatMap(([folder, names]) => {
    const shown = names.slice(0, left);
    left -= shown.length;
    return shown.length > 0 ? [{ folder, names: shown }] : [];
  });
}

/** How wide a character is in the card's monospaced line, in letters. */
const widthOf = (c: string) => (c.codePointAt(0)! < 0x2000 ? 1 : 1.7);

/** A long folder without its middle: both ends tell where it is. */
export function shortFolder(folder: string, most = 56): string {
  const all = [...folder];
  if (all.reduce((sum, c) => sum + widthOf(c), 0) <= most) return folder;
  const take = (from: string[], room: number) => {
    let used = 0;
    const end = from.findIndex((c) => (used += widthOf(c)) > room);
    return end < 0 ? from : from.slice(0, end);
  };
  const head = take(all, most * 0.35);
  const tail = take([...all].reverse(), most * 0.6).reverse();
  return `${head.join('')}…${tail.join('')}`;
}

/** ms → 「9:41」, the last second still shown. */
export function leftWords(ms: number): string {
  return clock(Math.max(0, Math.ceil(ms / 1000)));
}

/** Why a file is not in the draft. */
export function resultWords(file: AiImportResult, t: Translate): string {
  if (file.reason === null) return t('ai.import.file.in');
  const damage = damageWords(file.damage ?? {}, t);
  if (damage.length > 0)
    return t('ai.import.file.damaged', { where: damage.join('') });
  if (file.reason === 'cannotOpen') return t('ai.import.file.cannotOpen');
  return reasonWords(file.reason, file.message, t);
}

const CAUSES: Record<Exclude<AiImportCause, 'files'>, MessageKey> = {
  song: 'ai.import.failed.song',
  place: 'ai.import.failed.place',
  store: 'ai.import.failed.store',
  other: 'ai.import.failed.other',
};

/** What stood in the way when it was not the files themselves. */
export function causeWords(
  { cause, detail }: Extract<AiImportState, { phase: 'failed' }>,
  t: Translate,
): string | null {
  return cause === 'files' ? null : t(CAUSES[cause], { error: detail });
}
