/**
 * What the desktop's 「同期・端末」 settings show about the sync folder and
 * the devices (issue #156 C2). Pure: the screen gets the commands' answers.
 */

import type { DesktopDevices, DesktopSong } from './desktopSync';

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
