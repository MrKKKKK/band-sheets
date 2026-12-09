import { describe, expect, it } from 'vitest';
import {
  announcedDevices,
  cloudOf,
  deviceLabel,
  folderChips,
  folderRow,
  writersLabel,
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
  sketch: false,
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

describe('folder rows', () => {
  const me = { device: 'da', person: 'p1', owner: 'MrK' };
  const devices = {
    me: { device: 'da', code: 'D-A', name: '自宅', owner: 'MrK' },
    own: [{ device: 'db', code: 'D-B', name: 'スタジオ', owner: 'MrK' }],
    unregistered: [
      { device: 'dg', code: 'D-G', name: 'Gt', owner: 'Gt メンバー' },
    ],
  };
  const s = (o: Partial<DesktopSongSummary>): DesktopSongSummary => ({
    ...summary(true),
    ...o,
  });
  const w = (writer: string, person: string) => ({
    writer,
    person,
    founder: false,
  });

  it('puts what needs a look first, then the save state', () => {
    expect(
      folderChips(
        s({ conflicts: 1, proposals: 2, hasNewerMainline: true }),
        'synced',
      ).map((c) => c.label),
    ).toEqual(['案A/案B 1', '提案 2', '新しい本線あり']);
    expect(folderChips(s({}), 'synced').map((c) => c.label)).toEqual([
      '保存済み',
    ]);
    expect(folderChips(s({}), 'dirty').map((c) => c.label)).toEqual([
      '保存待ち',
    ]);
    expect(folderChips(undefined, 'localOnly').map((c) => c.label)).toEqual([
      'この端末だけ',
    ]);
  });

  it('names the mainline writers by person', () => {
    expect(
      writersLabel(
        s({ mainlineWriters: [w('da.main', 'p1'), w('db.main', 'p1')] }),
        me,
        devices,
      ),
    ).toBe('MrK（2台）');
    expect(
      writersLabel(s({ mainlineWriters: [w('da.main', 'p1')] }), me, devices),
    ).toBe('MrK（この端末）');
    expect(
      writersLabel(s({ mainlineWriters: [w('dg.main', 'p9')] }), me, devices),
    ).toBe('Gt メンバー（1台）');
    expect(
      writersLabel(s({ mainlineWriters: [w('dz.main', 'p8')] }), me, null),
    ).toBe('ほかの人（1台）');
    expect(writersLabel(undefined, me, devices)).toBe('—');
  });

  it('builds a row', () => {
    expect(
      folderRow(s({ isMainline: false }), 'synced', me, devices).standing,
    ).toBe('提案だけ送れる');
    expect(folderRow(undefined, 'localOnly', me, devices)).toEqual({
      standing: '本線を書ける',
      chips: [{ label: 'この端末だけ', tone: 'muted' }],
      writers: 'MrK（この端末）',
    });
    expect(folderRow(undefined, 'synced', me, devices).standing).toBeNull();
  });
});
