/**
 * The PRODUCTION build under its Content-Security-Policy (src/lib/csp.ts, playwright.csp.config.ts): the whole
 * Drive flow with the fake GIS/Drive (served at the real Google URLs the policy allows), the editor's and the
 * viewer's alphaTab scores (melody + drums), the analysis Worker, the mic capture AudioWorklet and the Rust core's
 * WebAssembly Worker (harness pages) — with ZERO CSP violations.
 * Positive controls prove the collector would see one, and that the page itself may not compile WebAssembly.
 */
import { expect, test, type Page } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Harness,
  HarnessOutcome,
} from '../../src/analysis/testing/harness';
import type { MicHarness } from '../../src/audio/testing/micHarness';
import type { CoreBlock, CoreClient } from '../../src/core/coreClient';
import { parseCsp, CSP_DIRECTIVES } from '../../src/lib/csp';
import { FIXTURES } from '../support/analysisAudio';
import { installFakeDrive } from '../support/fakeDrive';

interface Violation {
  directive: string;
  blocked: string;
  source: string;
}

/** Collects `securitypolicyviolation` events (every document) and CSP console errors. */
async function watchCsp(page: Page) {
  const console: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text()))
      console.push(m.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __csp: unknown[] };
    w.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      w.__csp.push({
        directive: e.effectiveDirective,
        blocked: e.blockedURI,
        source: `${e.sourceFile}:${e.lineNumber}`,
      });
    });
  });
  return {
    console,
    events: () =>
      page.evaluate(
        () => (window as unknown as { __csp: Violation[] }).__csp ?? [],
      ),
  };
}

type Watch = Awaited<ReturnType<typeof watchCsp>>;

async function expectNoViolations(page: Page, w: Watch) {
  expect(await w.events()).toEqual([]);
  expect(w.console).toEqual([]);
}

/** The page carries exactly the policy of src/lib/csp.ts. */
async function expectPolicy(page: Page) {
  const content = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute('content');
  expect(parseCsp(content ?? '')).toEqual(CSP_DIRECTIVES);
}

// Chart A B + Vocal (melody) / Drums.
const SONG = `{title: CSPの確認}
{key: G}
{tempo: 120}
{time: 4/4}

{start_of_verse: A}
[G]あさの[Em]ひかり[C]まどを[D]あけて
{end_of_verse}

{start_of_chorus: B}
[C]うたを[D]うたおう[G]いま[Em]ここで
{end_of_chorus}

{start_of_part: Vocal}
\\section "A"
:4 B4 B4 A4 G4 | E4.2 E4.4 G4 |
\\section "B"
:4 E5 E5 D5 B4 | G4.1 |
{end_of_part}

{start_of_part: Drums}
\\instrument percussion
\\section "A"
:8 (HH BD) HH (HH SD) HH (HH BD) (HH BD) (HH SD) HH |
(HH BD) HH (HH SD) HH :16 SD SD SD SD SD SD (SD BD) (SD BD) |
\\section "B"
\\tf triplet8th
:8 (RD BD) RD (RD SD) RD (RD BD) RD (RD SD) RD |
(RD BD) RD (RD SD) RD (CR BD) r r r r r |
{end_of_part}
`;

const saveStatus = (page: Page) => page.getByTestId('save-status');
const textarea = (page: Page) => page.getByLabel('ChordPro テキスト');

test('sign in, list, new song, save, reopen, edit, save, editor scores, viewer: no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  // alphaTab 1.9.0's own Worker chunk is emitted by the build but must never be
  // loaded (core.useWorkers = false, no player; scripts/check-bundle.mjs item 6).
  const alphaTabWorkerRequests: string[] = [];
  page.on('request', (r) => {
    if (/alphaTab\.(worker|worklet)/.test(r.url()))
      alphaTabWorkerRequests.push(r.url());
  });
  const drive = await installFakeDrive(page);
  await page.goto('./');
  await expectPolicy(page);
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  // GIS (the stub at https://accounts.google.com/gsi/client) + Drive list.
  await page.getByRole('button', { name: 'Google でログイン' }).click();
  await expect(page.getByTestId('song-list-empty')).toBeVisible();
  expect(await drive.gisCalls(page)).toBe(1);

  // New song → save (create + upload).
  await page.getByRole('button', { name: '新しい曲', exact: true }).click();
  await expect(page).toHaveURL(/#\/edit\//);
  await page.getByRole('button', { name: 'テキスト入力' }).click();
  await textarea(page).fill(SONG);
  await page.keyboard.press('Control+s');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  expect(drive.songs()).toHaveLength(1);

  // Back to the list after a reload (list from Drive), open it (alt=media download).
  await page.getByRole('button', { name: '‹ 表示に戻る' }).click();
  await page.getByRole('button', { name: '‹ 曲の一覧' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'CSPの確認を開く' }).click();
  await page.getByRole('button', { name: '編集' }).click();
  await expect(textarea(page)).toHaveValue(/CSPの確認/);
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');

  // Edit → save (getMeta + update upload).
  await textarea(page).fill(SONG.replace('いま[Em]ここで', 'いま[Em]ここから'));
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'dirty');
  await page.keyboard.press('Control+s');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  expect(drive.songs()[0].text).toContain('ここから');

  // Editor previews: alphaTab (PartScore) for melody and drums.
  for (const tab of ['メロディ', 'ドラム']) {
    await page.getByRole('tab', { name: tab }).click();
    const panel = page.getByRole('tabpanel', { name: tab });
    await expect(
      panel.locator('[data-state="rendered"]').first(),
    ).toBeVisible();
    // PartScore keeps alphaTab's lazy loading: the SVG goes in once it is on screen
    await panel.locator('.at-surface').first().scrollIntoViewIfNeeded();
    await expect(
      panel.locator('[data-state="rendered"] .at-surface svg').first(),
    ).toBeAttached();
  }

  // Viewer: one alphaTab per section, melody + drums tracks.
  await page.getByRole('button', { name: '‹ 表示に戻る' }).click();
  await expect(page.getByTestId('viewer')).toHaveAttribute(
    'data-ready',
    'true',
  );
  const scores = page.getByTestId('section-score');
  await expect(scores).toHaveCount(2);
  for (const s of await scores.all()) {
    await expect(s).toHaveAttribute('data-state', 'rendered');
    await expect(s.locator('svg').first()).toBeAttached();
  }

  // Self-hosted fonts actually loaded (font-src): Bravura (alphaTab + @font-face) and Noto Sans JP.
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts]
      .filter((f) => f.status === 'loaded')
      .map((f) => f.family.replace(/["']/g, ''));
  });
  expect(fonts).toContain('Bravura');
  expect(fonts.some((f) => f.startsWith('Noto Sans JP'))).toBe(true);

  expect(alphaTabWorkerRequests).toEqual([]);
  await expectNoViolations(page, w);
});

test('analysis Worker (harness page of the build): chords run, no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  const workers: string[] = [];
  page.on('worker', (wk) => workers.push(wk.url()));
  await page.goto('e2e/harness/analysis.html');
  await expectPolicy(page);
  await page.waitForFunction(() => '__analysis' in window);
  await page.setInputFiles('#file', join(FIXTURES, 'chords.wav'));
  const out: HarnessOutcome = await page.evaluate(() =>
    (window as unknown as { __analysis: Harness }).__analysis.run('chords'),
  );
  expect(out).toMatchObject({ ok: true });
  // a same-origin chunk of the build (worker-src 'self'), not blob:/data:
  expect(workers).toHaveLength(1);
  expect(workers[0]).toMatch(
    /^http:\/\/localhost:5175\/band-sheets\/assets\/chords\.worker-[\w-]+\.js$/,
  );
  await expectNoViolations(page, w);
});

test('mic capture AudioWorklet (harness page of the build, fake mic): addModule from a same-origin chunk, blocks arrive, no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  await page.goto('e2e/harness/mic.html');
  await expectPolicy(page);
  await page.waitForFunction(() => '__mic' in window);
  await page.getByRole('button', { name: 'open' }).click();
  const opened = await page.evaluate(
    () => (window as unknown as { __mic: MicHarness }).__mic.opened,
  );
  if ('error' in opened) throw new Error(opened.error);
  const take = await page.evaluate(() =>
    (window as unknown as { __mic: MicHarness }).__mic.record(1),
  );
  expect(take.end.reason).toBe('stopped');
  expect(take.endFrame - take.firstFrame).toBeGreaterThan(
    0.5 * opened.sampleRate,
  );
  expect(take.peak).toBeGreaterThan(0.01);
  // the worklet module: one same-origin chunk of the build (script-src 'self'), not blob:/data:
  // (Playwright reports no request for a worklet module, so the harness tells which URL it loaded)
  expect(opened.workletUrl).toMatch(
    /^http:\/\/localhost:5175\/band-sheets\/assets\/capture\.worklet-[\w-]+\.js$/,
  );
  const res = await page.request.get(opened.workletUrl);
  expect(res.ok()).toBe(true);
  // one self-contained module: no import left for the AudioWorkletGlobalScope to resolve
  expect(await res.text()).not.toMatch(/\bimport\b/);
  await page.evaluate(() =>
    (window as unknown as { __mic: MicHarness }).__mic.close(),
  );
  await expectNoViolations(page, w);
});

test('録音から新しい曲 (lazy screen + analysis + <audio> on a blob: URL + new song): no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  await installFakeDrive(page);
  await page.goto('./');
  await expectPolicy(page);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page
    .getByRole('button', { name: 'サンプル曲で試す（聖者の行進）' })
    .click();
  // #190: the sample opens in the viewer, which goes back without asking.
  await page.getByRole('button', { name: '‹ 曲の一覧' }).click();
  await page.getByRole('button', { name: '録音から新しい曲' }).click();
  await page
    .getByTestId('audio-file-input')
    .setInputFiles(join(FIXTURES, 'chords.wav'));
  await expect(page.getByTestId('picked-file')).toContainText('長さ 0:07');
  await page.getByRole('button', { name: '解析を始める' }).click();
  await expect(
    page.getByRole('heading', { name: 'コード譜の下書きを確かめる' }),
  ).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: '録音を再生' }).click();
  await expect(page.locator('[data-current]')).toHaveCount(1);
  await page.getByRole('button', { name: '録音を止める' }).click();
  await page.getByRole('button', { name: 'この内容で曲を作る' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'chords（下書き）' }),
  ).toBeVisible();
  await expectNoViolations(page, w);
});

test('鼻歌から下書き (lazy screen from the editor + hum Worker + <audio> on a blob: URL + Web Audio tone): no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  await installFakeDrive(page);
  await page.goto('./');
  await expectPolicy(page);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page
    .getByRole('button', { name: 'サンプル曲で試す（聖者の行進）' })
    .click();
  await page.getByRole('button', { name: '編集' }).click();
  await page.getByRole('tab', { name: 'メロディ' }).click();
  await page.getByRole('button', { name: '鼻歌から下書き' }).click();
  await page.getByRole('combobox', { name: '歌い始めの拍' }).selectOption('2');
  await page
    .getByTestId('audio-file-input')
    .setInputFiles(join(FIXTURES, 'hum.wav'));
  await expect(page.getByTestId('picked-file')).toContainText('hum.wav');
  await page.getByRole('button', { name: '解析する' }).click();
  await expect(
    page.getByRole('heading', { name: '鼻歌の下書きを確かめる' }),
  ).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: '▶ 再生' }).click();
  await expect(page.getByRole('button', { name: '❚❚ 止める' })).toBeVisible();
  await page.getByRole('button', { name: '❚❚ 止める' }).click();
  await page
    .getByRole('button', { name: 'このセクションに下書きを入れる' })
    .click();
  await page.getByRole('button', { name: '置き換えて入れる' }).click();
  await expect(
    page.getByRole('application', { name: 'セクション A のメロディ' }),
  ).toBeFocused();
  await expectNoViolations(page, w);
});

test('positive control: an injected inline script is blocked and reported', async ({
  page,
}) => {
  const w = await watchCsp(page);
  await installFakeDrive(page);
  await page.goto('./');
  await expect(
    page.getByRole('button', { name: 'Google でログイン' }),
  ).toBeVisible();
  expect(await w.events()).toEqual([]);
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__injected = true';
    document.head.append(s);
  });
  await expect.poll(async () => (await w.events()).length).toBe(1);
  expect((await w.events())[0].directive).toBe('script-src-elem');
  expect(
    await page.evaluate(() => (window as { __injected?: boolean }).__injected),
  ).toBeUndefined();
});

declare global {
  interface Window {
    /** src/core/testing/coreHarness.ts */
    __core?: CoreClient;
  }
}

/** The fixtures shared with the Rust core (crates/core/tests/fixtures). */
const CORE_FIXTURES = join(
  import.meta.dirname,
  '../../../../crates/core/tests/fixtures',
);

test('Rust core (harness page of the build): WebAssembly compiles in its Worker, split matches the native build, no CSP violation', async ({
  page,
}) => {
  const w = await watchCsp(page);
  const workers: string[] = [];
  const wasm: string[] = [];
  page.on('worker', (wk) => workers.push(wk.url()));
  page.on('request', (r) => {
    if (r.url().endsWith('.wasm')) wasm.push(r.url());
  });
  await page.goto('e2e/harness/core.html');
  await expectPolicy(page);
  await page.waitForFunction(() => '__core' in window);
  expect(await page.evaluate(() => window.__core!.version())).toBe('0.1.0');

  // splitBlocks (WASM) = crates/core-wasm/tests/blocks.rs (native) on every shared fixture.
  const names = readdirSync(CORE_FIXTURES).filter((f) =>
    f.endsWith('.bandsheet'),
  );
  expect(names.length).toBeGreaterThanOrEqual(6);
  for (const name of names) {
    const text = readFileSync(join(CORE_FIXTURES, name), 'utf8');
    const expected = JSON.parse(
      readFileSync(
        join(CORE_FIXTURES, name.replace(/\.bandsheet$/, '.blocks.json')),
        'utf8',
      ),
    ) as CoreBlock[];
    const blocks = await page.evaluate(
      (t) => window.__core!.splitBlocks(t),
      text,
    );
    expect(blocks, name).toEqual(expected);
    expect(blocks.map((b) => b.text).join(''), name).toBe(text);
  }

  // Automerge runs in the browser build (JS clock / randomness).
  const song = readFileSync(join(CORE_FIXTURES, 'kirakira.bandsheet'), 'utf8');
  const back = await page.evaluate(async (t) => {
    const s = await window.__core!.createSong('e2e-writer');
    await s.importText(t);
    await s.importText(t.replace('きらきら星', 'きらきら星 2'));
    const out = { text: await s.text(), conflicts: await s.conflicts() };
    await s.dispose();
    return out;
  }, song);
  expect(back).toEqual({
    text: song.replace('きらきら星', 'きらきら星 2'),
    conflicts: [],
  });

  // A sync project's files cross the Worker boundary as bytes (issue #142):
  // a second device opens the first one's project.json + device file.
  const synced = await page.evaluate(async (t) => {
    const core = window.__core!;
    const a = await core.createProject('wa', 'acct', 'song-1');
    const projectJson = (await a.takeCreatedProject())!;
    await a.importText(t);
    await a.adoptOwn();
    const fileA = (await a.save())!;
    const b = await core.openProject('wb', projectJson);
    await b.putFile('wa', fileA);
    const pulled = await b.pull();
    const out = {
      bytes: fileA instanceof Uint8Array && fileA.byteLength > 0,
      pulled,
      text: await b.viewText(),
      again: await a.save(),
    };
    await a.dispose();
    await b.dispose();
    return out;
  }, song);
  expect(synced).toEqual({
    bytes: true,
    pulled: { read: 1, unreadable: [] },
    text: song,
    again: undefined,
  });

  // one same-origin Worker chunk and one same-origin .wasm asset
  expect(workers).toHaveLength(1);
  expect(workers[0]).toMatch(
    /^http:\/\/localhost:5175\/band-sheets\/assets\/coreWorker-[\w-]+\.js$/,
  );
  expect(wasm).toHaveLength(1);
  expect(wasm[0]).toMatch(
    /^http:\/\/localhost:5175\/band-sheets\/assets\/core_bg-[\w-]+\.wasm$/,
  );
  await expectNoViolations(page, w);
});

test('positive control: the page itself may not compile WebAssembly (no wasm-unsafe-eval)', async ({
  page,
}) => {
  const w = await watchCsp(page);
  await page.goto('e2e/harness/core.html');
  await expectPolicy(page);
  const result = await page.evaluate(async () => {
    try {
      // the smallest valid module: magic + version
      await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
      return 'compiled';
    } catch (e) {
      return String(e);
    }
  });
  expect(result).not.toBe('compiled');
  await expect.poll(async () => (await w.events()).length).toBe(1);
  expect((await w.events())[0].directive).toBe('script-src');
});
