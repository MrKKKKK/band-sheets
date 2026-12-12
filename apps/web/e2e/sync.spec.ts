import { expect, test, type Page } from '@playwright/test';
import { freshStart, setSongText, signIn, songTextarea } from './support/app';
import { installFakeDrive, type FakeDrive } from './support/fakeDrive';

/**
 * Device sync (issue #144): two browser contexts = two devices of one
 * account on one fake Drive. The real core runs in its Worker.
 */

const SONG =
  '{title: 同期の曲}\n\n{start_of_verse: A}\n[C]あ\n{end_of_verse}\n\n' +
  '{start_of_chorus: サビ}\n[F]い\n{end_of_chorus}\n';

const saveStatus = (page: Page) => page.getByTestId('save-status');

async function saved(page: Page) {
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved', {
    timeout: 15_000,
  });
}

/** Ctrl+S, then waits until this device's file was written. */
async function saveNow(page: Page) {
  await songTextarea(page).focus();
  await page.keyboard.press('Control+s');
  await saved(page);
}

/** What the app does on window focus: read the other devices' files. */
async function pull(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

/**
 * `autoAdopt`: 「この端末の編集を自動で本線に入れる」 on (off by default on
 * the web since #194), for two mainline devices whose edits meet.
 */
async function device(
  page: Page,
  shareWith?: FakeDrive,
  autoAdopt = false,
): Promise<FakeDrive> {
  const drive = await installFakeDrive(page, { shareWith });
  await freshStart(page);
  if (autoAdopt)
    await page.evaluate(() =>
      localStorage.setItem('band-sheets:auto-adopt', '1'),
    );
  await signIn(page);
  return drive;
}

test('two devices: an edit reaches the other open editor; 案A/案B shows a notice and is chosen in the picker', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();

  // a makes the song: device file + exported .bandsheet.
  const drive = await device(a, undefined, true);
  await expect(a.getByTestId('song-list-empty')).toBeVisible();
  await a.getByRole('button', { name: '新しい曲', exact: true }).click();
  await expect(a).toHaveURL(/#\/edit\//);
  await setSongText(a, SONG);
  await saveNow(a);
  await expect.poll(() => drive.songs().map((f) => f.text)).toEqual([SONG]);
  expect(
    drive
      .syncFiles()
      .map((f) => f.appProperties.kind)
      .sort(),
  ).toEqual(['device', 'project']);

  // b opens it from the list; a registers b (same account).
  const driveB = await device(b, drive, true);
  await b.getByRole('button', { name: '同期の曲を開く' }).click();
  await b.getByRole('button', { name: '編集' }).click();
  await b.getByRole('button', { name: 'テキスト入力' }).click();
  await expect(songTextarea(b)).toHaveValue(SONG);
  await saveNow(b);
  await expect
    .poll(
      () =>
        driveB.syncFiles().filter((f) => f.appProperties.kind === 'device')
          .length,
    )
    .toBe(2);
  await pull(a);
  await saveNow(a);
  await pull(b);

  // a edits; b's open editor gets it without reopening.
  const fromA = SONG.replace('[C]あ', '[C]あ from a');
  await songTextarea(a).fill(fromA);
  await saveNow(a);
  await pull(b);
  await expect(songTextarea(b)).toHaveValue(fromA, { timeout: 15_000 });
  await expect(b.getByRole('button', { name: 'テキスト入力' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // Both change the chorus at once: each sees the notice.
  await songTextarea(a).fill(fromA.replace('[F]い', '[F]い by a'));
  await songTextarea(b).fill(fromA.replace('[F]い', '[F]い by b'));
  await saveNow(a);
  await saveNow(b);
  await pull(a);
  await pull(b);
  for (const p of [a, b]) {
    await expect(p.getByTestId('sync-conflict-notice')).toContainText(
      '別の端末で更新されたバージョンがあります（サビ）',
      { timeout: 15_000 },
    );
  }

  // a compares them and takes b's chorus: both editors end up with it.
  const chosen = fromA.replace('[F]い', '[F]い by b');
  await expect(a.getByText('別のバージョンあり')).toBeVisible();
  await a.getByRole('button', { name: '見比べて選ぶ（1 か所）' }).click();
  const dialog = a.getByRole('dialog', {
    name: '別の端末で更新されたバージョンを見比べる',
  });
  const card = dialog.getByRole('region').filter({ hasText: 'い by b' });
  await card.getByRole('button').click();
  await expect(dialog.getByText('すべて選びました')).toBeVisible();
  await dialog.getByRole('button', { name: '閉じる' }).click();
  await expect(songTextarea(a)).toHaveValue(chosen);
  await expect(a.getByTestId('sync-conflict-notice')).toHaveCount(0);
  await saveNow(a);
  await pull(b);
  await expect(songTextarea(b)).toHaveValue(chosen, { timeout: 15_000 });
  await expect(b.getByTestId('sync-conflict-notice')).toHaveCount(0);
});
