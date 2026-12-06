import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { directCore } from '../core/testing/directCore';
import {
  fakeCode,
  fakeDesktop,
  fakeFolder,
  type FakeDesktop,
} from '../core/testing/fakeDesktop';
import type { DesktopSettings as Settings } from '../lib/sync/desktopSync';
import type { SyncCore } from '../lib/sync/syncTypes';
import { DesktopSettings } from './DesktopSettings';

let core: SyncCore;
beforeAll(async () => {
  core = await directCore();
});

async function found(d: FakeDesktop, song: string) {
  await d.open(song);
  await d.importText(song, `{title: ${song}}\n`);
  await d.adoptOwn(song);
  await d.save(song);
}

function Host({ commands, start }: { commands: FakeDesktop; start: Settings }) {
  const [settings, setSettings] = useState(start);
  return (
    <DesktopSettings
      commands={commands}
      settings={settings}
      onSettings={setSettings}
      onClose={() => {}}
    />
  );
}

async function show(commands: FakeDesktop) {
  return render(<Host commands={commands} start={await commands.settings()} />);
}

describe('DesktopSettings', () => {
  it('registers a new device of mine after the codes are compared', async () => {
    const folder = fakeFolder();
    const a = fakeDesktop(core, folder, 'da');
    await found(a, 'song-1');
    await found(a, 'song-2');
    const b = fakeDesktop(core, folder, 'db');
    await b.setProfile('仕事部屋のPC', 'MrK');

    // B: not registered yet, shows its code.
    const shown = await show(b);
    expect(await screen.findByTestId('sync-waiting')).toBeInTheDocument();
    expect(screen.getByTestId('sync-my-code')).toHaveTextContent(
      fakeCode('db'),
    );
    shown.unmount();

    // A: B is an unregistered device.
    const user = userEvent.setup();
    await show(a);
    const row = await screen.findByTestId('sync-unregistered-db');
    expect(row).toHaveTextContent('仕事部屋のPC');
    expect(row).toHaveTextContent(fakeCode('db'));
    await user.click(
      within(row).getByRole('button', { name: '確かめて登録する' }),
    );

    const dialog = screen.getByRole('dialog', {
      name: '未登録の端末を登録する',
    });
    expect(within(dialog).getByTestId('register-code')).toHaveTextContent(
      fakeCode('db'),
    );
    const go = within(dialog).getByRole('button', { name: '2曲に登録する' });
    expect(go).toBeDisabled();
    await user.click(
      within(dialog).getByRole('checkbox', {
        name: '同じコードであることを確かめた',
      }),
    );
    await user.click(go);

    expect(await screen.findByTestId('sync-settings-live')).toHaveTextContent(
      '「仕事部屋のPC」を2曲の本線の書き手に登録しました。',
    );
    expect(screen.queryByTestId('sync-unregistered-db')).toBeNull();
    expect((await a.settings()).own).toEqual(['db']);
    // B now writes the mainline of both songs.
    const listed = await b.list();
    expect(listed.every((l) => l.summary?.isMainline)).toBe(true);
  });

  it('chooses a folder, renames the device and stops syncing', async () => {
    const folder = fakeFolder();
    const a = fakeDesktop(core, folder, 'da');
    await a.setRoot(null);
    const user = userEvent.setup();
    await show(a);
    expect(screen.getByTestId('sync-folder-path')).toHaveTextContent(
      '選ばれていません',
    );

    // Cancelled picker: nothing changes.
    await user.click(screen.getByRole('button', { name: 'フォルダを選ぶ…' }));
    expect((await a.settings()).root).toBeNull();

    a.nextPick = 'G:\\マイドライブ\\ICE';
    await user.click(screen.getByRole('button', { name: 'フォルダを選ぶ…' }));
    await waitFor(() =>
      expect(screen.getByTestId('sync-folder-path')).toHaveTextContent(
        'G:\\マイドライブ\\ICE',
      ),
    );
    expect(
      await screen.findByText('Google ドライブ（パソコン版）のフォルダ'),
    ).toBeInTheDocument();

    const name = screen.getByLabelText('端末の名前');
    await user.clear(name);
    await user.type(name, '自宅のデスクトップ');
    await user.click(screen.getByRole('button', { name: '名前を保存' }));
    await waitFor(async () =>
      expect((await a.settings()).name).toBe('自宅のデスクトップ'),
    );
    expect(folder.cards.get('da')?.name).toBe('自宅のデスクトップ');

    await user.click(
      screen.getByRole('checkbox', {
        name: '新しく作る曲にも、自分の端末をすべて本線の書き手として入れる',
      }),
    );
    await waitFor(async () =>
      expect((await a.settings()).includeOwnInNew).toBe(false),
    );

    await user.click(screen.getByRole('button', { name: '同期をやめる' }));
    const confirm = screen.getByRole('dialog', { name: '同期をやめますか？' });
    await user.click(
      within(confirm).getByRole('button', { name: '同期をやめる' }),
    );
    await waitFor(async () => expect((await a.settings()).root).toBeNull());
  });

  it('says so when a command fails', async () => {
    const a = fakeDesktop(core, fakeFolder(), 'da');
    a.pickFolder = vi.fn().mockRejectedValue(new Error('boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const user = userEvent.setup();
    await show(a);
    await user.click(screen.getByRole('button', { name: 'フォルダを変える…' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '同期フォルダを変えられませんでした。',
    );
    warn.mockRestore();
  });
});
