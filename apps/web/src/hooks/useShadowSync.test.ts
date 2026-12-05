import { renderHook, waitFor } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { directCore } from '../core/testing/directCore';
import { createFakeAuth } from '../lib/auth/fakeAuth';
import { createFakeDriveClient } from '../lib/drive/fakeDriveClient';
import {
  SHADOW_SYNC_KEY,
  SYNC_DEVICE_KEY,
  createMemoryStorage,
} from '../lib/storage';
import type { SyncCore } from '../lib/sync/syncTypes';
import { useDriveSession } from './useDriveSession';
import { useShadowSync } from './useShadowSync';

const SONG = '{title: t}\n\n{start_of_verse: A}\n[C]a\n{end_of_verse}\n';

let core: SyncCore;
const loadCore = () => Promise.resolve(core);
beforeAll(async () => {
  core = await directCore();
});

function setup(init: Record<string, string>) {
  const drive = createFakeDriveClient();
  const storage = createMemoryStorage(init);
  const hook = renderHook(
    ({ text }: { text: string | null }) => {
      const session = useDriveSession({
        auth: createFakeAuth('signedIn'),
        storage,
        client: drive,
        detectDevice: () => 'Windows PC',
      });
      useShadowSync(session, 'song-1', text, { loadCore });
    },
    { initialProps: { text: SONG as string | null } },
  );
  return { drive, storage, hook };
}

const deviceFiles = (drive: ReturnType<typeof createFakeDriveClient>) =>
  drive.files().filter((f) => f.meta.appProperties?.kind === 'device');

describe('useShadowSync', () => {
  it('does nothing unless enabled', async () => {
    const { drive, hook } = setup({});
    await new Promise((r) => setTimeout(r, 20));
    hook.unmount();
    expect(drive.calls).toEqual([]);
  });

  it('founds the project and writes the device file when leaving', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const { drive, storage, hook } = setup({ [SHADOW_SYNC_KEY]: '1' });
    await waitFor(() =>
      expect(
        drive.files().some((f) => f.meta.appProperties?.kind === 'project'),
      ).toBe(true),
    );
    const device = storage.getItem(SYNC_DEVICE_KEY);
    expect(device).toMatch(/^w[a-z0-9]{12}$/);
    hook.rerender({ text: SONG.replace('[C]a', '[C]a2') });
    hook.unmount();
    await waitFor(() => expect(deviceFiles(drive)).toHaveLength(1));
    expect(deviceFiles(drive)[0].meta.appProperties?.device).toBe(device);
    // The song file itself is untouched: only sync files were made.
    expect(drive.files().every((f) => f.meta.appProperties?.kind)).toBe(true);
  });
});
