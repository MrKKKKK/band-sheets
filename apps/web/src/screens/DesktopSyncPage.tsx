/**
 * 設定 › 同期・端末 in the desktop app (issue #156 C2; a page of the
 * settings dialog since #216): reads the devices and the folder's songs
 * through the `sync_*` commands and runs the user's choices. The look is
 * `SyncSettingsPage`, with `RegisterDeviceDialog` over the settings.
 */

import { useCallback, useEffect, useState } from 'react';
import { RegisterDeviceDialog } from '../components/SyncSettings/RegisterDeviceDialog';
import { SyncSettingsPage } from '../components/SyncSettings/SyncSettingsPage';
import {
  deviceLabel,
  mainlineSongsOf,
  myMainlineSongs,
  waitingForRegistration,
} from '../lib/sync/desktopFolder';
import type {
  DesktopCommands,
  DesktopDevice,
  DesktopDevices,
  DesktopSettings as Settings,
  DesktopSong,
} from '../lib/sync/desktopSync';

export type DesktopSyncPageProps = {
  commands: DesktopCommands;
  settings: Settings;
  /** The settings after a command changed them. */
  onSettings: (s: Settings) => void;
  /** Open on registering this device (the list's 「確かめて登録する」). */
  register?: DesktopDevice | null;
  /**
   * The register dialog closed (registered or not): forget `register`, or
   * the page would open it again when it is shown again.
   */
  onRegisterEnd?: () => void;
  /** See `SyncSettingsPage`: a song is open, the folder stays. */
  folderLocked?: string;
};

export function DesktopSyncPage({
  commands,
  settings,
  onSettings,
  register = null,
  onRegisterEnd,
  folderLocked,
}: DesktopSyncPageProps) {
  const [devices, setDevices] = useState<DesktopDevices | null>(null);
  const [listed, setListed] = useState<DesktopSong[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [registering, setRegistering] = useState<DesktopDevice | null>(
    register,
  );
  const root = settings.root;

  const read = useCallback(
    () =>
      Promise.all([
        commands.devices(),
        root ? commands.list() : Promise.resolve([]),
      ]),
    [commands, root],
  );
  const load = async () => {
    const [d, l] = await read();
    setDevices(d);
    setListed(l);
  };

  useEffect(() => {
    let cancelled = false;
    // A read answered after the folder changed (or the dialog closed) is
    // dropped: the next read is the folder's now.
    void Promise.resolve()
      .then(async () => {
        if (cancelled) return;
        const [d, l] = await read();
        if (cancelled) return;
        setDevices(d);
        setListed(l);
      })
      .catch((e: unknown) => {
        console.warn('[device-sync]', e);
        if (!cancelled) setError('同期フォルダを読めませんでした。');
      });
    return () => {
      cancelled = true;
    };
  }, [read]);

  /** Runs one command; `failed` is said when it throws. */
  const run = async (failed: string, f: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    try {
      const done = await f();
      if (done) setMessage(done);
      return true;
    } catch (e) {
      console.warn('[device-sync]', e);
      setError(failed);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const folder = listed
    ? {
        songs: listed.length,
        mainlineOf: (device: string) => mainlineSongsOf(listed, device),
        waiting: waitingForRegistration(listed),
      }
    : null;

  return (
    <>
      <SyncSettingsPage
        settings={settings}
        devices={devices}
        folder={root ? folder : null}
        busy={busy}
        error={error}
        message={message}
        onPickFolder={() =>
          void run('同期フォルダを変えられませんでした。', async () => {
            const path = await commands.pickFolder();
            if (!path) return null;
            onSettings(await commands.setRoot(path));
            setListed(null);
            return `同期フォルダを「${path}」にしました。`;
          })
        }
        onStopSync={() =>
          void run('同期をやめられませんでした。', async () => {
            onSettings(await commands.setRoot(null));
            setListed(null);
            return '同期をやめました。';
          })
        }
        onSaveProfile={(name, owner) =>
          void run('名前を保存できませんでした。', async () => {
            onSettings(await commands.setProfile(name, owner));
            setDevices(await commands.devices());
            return '名前を保存しました。';
          })
        }
        onIncludeOwnChange={(on) =>
          void run('設定を変えられませんでした。', async () => {
            onSettings(await commands.setIncludeOwn(on));
            return null;
          })
        }
        onRegister={(d) => {
          setError(null);
          setRegistering(d);
        }}
        onUnregister={(d) =>
          void run('本線から外せませんでした。', async () => {
            const { songs } = await commands.unregisterOwn(d.device);
            onSettings(await commands.settings());
            await load();
            return `「${deviceLabel(d)}」を${songs}曲の本線の書き手から外しました。`;
          })
        }
        folderLocked={folderLocked}
      />
      {registering ? (
        <RegisterDeviceDialog
          open
          device={registering}
          owner={settings.owner}
          songs={listed ? myMainlineSongs(listed) : 0}
          includeOwnInNew={settings.includeOwnInNew}
          busy={busy}
          error={error}
          onIncludeOwnChange={(on) =>
            void run('設定を変えられませんでした。', async () => {
              onSettings(await commands.setIncludeOwn(on));
              return null;
            })
          }
          onRegister={() =>
            void run('登録できませんでした。', async () => {
              const { songs } = await commands.registerOwn(registering.device);
              onSettings(await commands.settings());
              await load();
              setRegistering(null);
              onRegisterEnd?.();
              return `「${deviceLabel(registering)}」を${songs}曲の本線の書き手に登録しました。`;
            })
          }
          onCancel={() => {
            setError(null);
            setRegistering(null);
            onRegisterEnd?.();
          }}
        />
      ) : null}
    </>
  );
}
