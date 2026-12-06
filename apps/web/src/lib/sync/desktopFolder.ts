/**
 * What the desktop's 「同期・端末」 settings show about the sync folder and
 * the devices (issue #156 C2). Pure: the screen gets the commands' answers.
 */

import type { SongStatus } from '../syncTypes';
import type {
  DesktopDevices,
  DesktopSong,
  DesktopSongSummary,
} from './desktopSync';

export type CloudKind = 'googleDrive' | 'dropbox' | 'oneDrive';

const CLOUD_LABEL: Record<CloudKind, string> = {
  googleDrive: 'Google ドライブ（パソコン版）のフォルダ',
  dropbox: 'Dropbox のフォルダ',
  oneDrive: 'OneDrive のフォルダ',
};

/**
 * Which sync app the folder seems to belong to, from its path only (a guess
 * for people, never used to decide anything); null when it does not tell.
 */
export function cloudOf(path: string): CloudKind | null {
  const parts = path.split(/[\\/]/).map((p) => p.toLowerCase());
  const has = (re: RegExp) => parts.some((p) => re.test(p));
  if (has(/^(my drive|マイドライブ|shared drives|共有ドライブ|google drive)$/))
    return 'googleDrive';
  if (has(/^dropbox( \(.*\))?$/)) return 'dropbox';
  if (has(/^onedrive( - .*)?$/)) return 'oneDrive';
  return null;
}

export function cloudLabel(kind: CloudKind): string {
  return CLOUD_LABEL[kind];
}

/** The mainline writer id of a device (crates/core `main_writer`). */
export function mainWriter(device: string): string {
  return `${device}.main`;
}

/** Songs of `listed` whose mainline `device` writes. */
export function mainlineSongsOf(
  listed: readonly DesktopSong[],
  device: string,
): number {
  const writer = mainWriter(device);
  return listed.filter((l) =>
    l.summary?.mainlineWriters.some((w) => w.writer === writer),
  ).length;
}

/** Songs this device may write the mainline of. */
export function myMainlineSongs(listed: readonly DesktopSong[]): number {
  return listed.filter((l) => l.summary?.isMainline).length;
}

/**
 * 「この端末はまだ本線に登録されていません」: the folder has songs this
 * device can read, and it writes the mainline of none of them.
 */
export function waitingForRegistration(
  listed: readonly DesktopSong[],
): boolean {
  const read = listed.filter((l) => l.summary);
  return read.length > 0 && read.every((l) => !l.summary!.isMainline);
}

/** Devices that announced themselves in the folder (this one included). */
export function announcedDevices(devices: DesktopDevices): number {
  return (
    1 +
    devices.own.filter((d) => d.name !== null).length +
    devices.unregistered.length
  );
}

/** A device's name for people: its card's, else its code. */
export function deviceLabel(d: { name: string | null; code: string }): string {
  return d.name?.trim() ? d.name : d.code;
}

/** A chip in the desktop list's 状態 column. */
export interface FolderChip {
  label: string;
  tone: 'warning' | 'info' | 'success' | 'muted';
}

/** One song's desktop columns (この端末の立場 / 状態 / 本線の書き手). */
export interface FolderRow {
  /** 「本線を書ける」 else 「提案だけ送れる」; null when not read. */
  standing: string | null;
  chips: FolderChip[];
  writers: string;
}

/**
 * The 状態 chips: what needs a look first (案A/案B, proposals, a newer
 * mainline), then the save state the list already knows.
 */
export function folderChips(
  summary: DesktopSongSummary | undefined,
  status: SongStatus,
): FolderChip[] {
  const chips: FolderChip[] = [];
  if (summary?.conflicts)
    chips.push({ label: `案A/案B ${summary.conflicts}`, tone: 'warning' });
  if (summary?.proposals)
    chips.push({ label: `提案 ${summary.proposals}`, tone: 'info' });
  if (summary?.hasNewerMainline)
    chips.push({ label: '新しい本線あり', tone: 'success' });
  if (status === 'dirty' || status === 'driveNewer')
    chips.push({ label: '保存待ち', tone: 'warning' });
  else if (status === 'localOnly')
    chips.push({ label: 'この端末だけ', tone: 'muted' });
  else if (chips.length === 0)
    chips.push({ label: '保存済み', tone: 'success' });
  return chips;
}

/**
 * 「MrK（2台）」: the mainline writers grouped by person, named by the
 * owner a card of theirs gives (mine: my owner name).
 */
export function writersLabel(
  summary: DesktopSongSummary | undefined,
  me: { device: string; person: string; owner: string },
  devices: DesktopDevices | null,
): string {
  if (!summary) return '—';
  const cards = devices
    ? [devices.me, ...devices.own, ...devices.unregistered]
    : [];
  const groups = new Map<string, string[]>();
  for (const w of summary.mainlineWriters) {
    const device = w.writer.replace(/\.main$/, '');
    groups.set(w.person, [...(groups.get(w.person) ?? []), device]);
  }
  return [...groups]
    .map(([person, ds]) => {
      const mine = person === me.person;
      const owner = mine
        ? me.owner.trim() || '自分'
        : ds
            .map((d) => cards.find((c) => c.device === d)?.owner?.trim())
            .find((o) => o) || 'ほかの人';
      const count =
        mine && ds.length === 1 && ds[0] === me.device
          ? 'この端末'
          : `${ds.length}台`;
      return `${owner}（${count}）`;
    })
    .join('、');
}

export function folderRow(
  summary: DesktopSongSummary | undefined,
  status: SongStatus,
  me: { device: string; person: string; owner: string },
  devices: DesktopDevices | null,
): FolderRow {
  return {
    standing: summary
      ? summary.isMainline
        ? '本線を書ける'
        : '提案だけ送れる'
      : status === 'localOnly'
        ? '本線を書ける'
        : null,
    chips: folderChips(summary, status),
    writers:
      summary || status !== 'localOnly'
        ? writersLabel(summary, me, devices)
        : `${me.owner.trim() || '自分'}（この端末）`,
  };
}
