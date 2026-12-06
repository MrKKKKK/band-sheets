import { describe, expect, it } from 'vitest';
import {
  announcedDevices,
  cloudOf,
  deviceLabel,
  mainlineSongsOf,
  myMainlineSongs,
  waitingForRegistration,
} from './desktopFolder';
import type { DesktopSong, DesktopSongSummary } from './desktopSync';

const summary = (
  isMainline: boolean,
  writers: string[] = [],
): DesktopSongSummary => ({
  isMainline,
  conflicts: 0,
  proposals: 0,
  hasNewerMainline: false,
  mainlineWriters: writers.map((writer, i) => ({
    writer,
    person: 'p',
    founder: i === 0,
  })),
});

const song = (s: DesktopSongSummary | null): DesktopSong => ({
  song: 's',
  text: s ? 't' : null,
  summary: s,
});

describe('cloudOf', () => {
  it('guesses the sync app from the path', () => {
    expect(cloudOf('G:\\マイドライブ\\ICE')).toBe('googleDrive');
    expect(cloudOf('G:\\My Drive\\ICE')).toBe('googleDrive');
    expect(cloudOf('C:\\Users\\me\\Dropbox\\ICE')).toBe('dropbox');
    expect(cloudOf('C:\\Users\\me\\Dropbox (Personal)\\ICE')).toBe('dropbox');
    expect(cloudOf('C:\\Users\\me\\OneDrive - Contoso\\ICE')).toBe('oneDrive');
    expect(cloudOf('C:/Users/me/OneDrive/ICE')).toBe('oneDrive');
  });

  it('says nothing when the path does not tell', () => {
    expect(cloudOf('D:\\music\\ICE')).toBeNull();
    expect(cloudOf('C:\\Users\\me\\my drive notes')).toBeNull();
  });
});

describe('songs and devices', () => {
  const listed = [
    song(summary(true, ['da.main', 'db.main'])),
    song(summary(true, ['da.main'])),
    song(summary(false, ['dc.main'])),
    song(null),
  ];

  it('counts the songs a device writes the mainline of', () => {
    expect(mainlineSongsOf(listed, 'da')).toBe(2);
    expect(mainlineSongsOf(listed, 'db')).toBe(1);
    expect(mainlineSongsOf(listed, 'dz')).toBe(0);
    expect(myMainlineSongs(listed)).toBe(2);
  });

  it('tells a device no song lists yet', () => {
    expect(waitingForRegistration(listed)).toBe(false);
    expect(waitingForRegistration([song(summary(false)), song(null)])).toBe(
      true,
    );
    expect(waitingForRegistration([])).toBe(false);
    expect(waitingForRegistration([song(null)])).toBe(false);
  });

  it('counts the devices with a card', () => {
    const d = (name: string | null) => ({
      device: 'd',
      code: 'D-AAAA-AA',
      name,
      owner: null,
    });
    expect(
      announcedDevices({
        me: d('me'),
        own: [d('a'), d(null)],
        unregistered: [d('b')],
      }),
    ).toBe(3);
  });

  it('names a device by its card, else its code', () => {
    expect(deviceLabel({ name: '自宅', code: 'D-AAAA-AA' })).toBe('自宅');
    expect(deviceLabel({ name: null, code: 'D-AAAA-AA' })).toBe('D-AAAA-AA');
    expect(deviceLabel({ name: ' ', code: 'D-AAAA-AA' })).toBe('D-AAAA-AA');
  });
});
