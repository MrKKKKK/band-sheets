#!/usr/bin/env node
/**
 * Build output check for the audio analysis code (docs/audio-integration-plan.md sections 2.2 and 6.1).
 * Run after `vite build` (CI: `npm run check-bundle`).
 *
 * 1. The first load (dist/index.html's module script + modulepreloads) holds NO analysis code: neither analyzer
 *    markers nor the analysis client (it must be loaded lazily, and the tablet viewer never loads it).
 * 2. Every analysis Worker chunk keeps the third-party notices: each ```text block of
 *    src/lib/analysis/THIRD_PARTY.md (librosa ISC, fft.js MIT) verbatim (vite.config.ts analysisLicenseBanner).
 * 3. Size budget: the Worker chunks together <= 60 KB gzip (tables included).
 * 4. The microphone code (src/audio/micSession.ts, the capture AudioWorklet) is not in the first load either, and the
 *    worklet chunk carries NO analysis license banner (it holds no analysis code; vite.config.ts adds the banner
 *    only to chunks with src/lib/analysis/ modules).
 * 5. dist/index.html carries the Content-Security-Policy meta of src/lib/csp.ts (vite.config.ts cspMeta), before
 *    every script / stylesheet, and nothing inline that the policy would block.
 * 6. alphaTab's own Worker chunk (`alphaTab.worker-*.js`): since alphaTab 1.9.0 its entry module creates the Worker
 *    with a literal `new Worker(new URL('./alphaTab.worker.mjs', import.meta.url))`, which Vite emits as a chunk.
 *    The app never starts it (`core.useWorkers = false`, no player), so it is no analysis Worker: it is left out of
 *    2 and 3, reported on its own line, and must hold no analysis code.
 * 7. The Rust core (src/core/, issue #132): its client, Worker and WebAssembly are not in the first load; the probe
 *    emits exactly one `coreWorker-*.js` chunk (no analysis banner: it is no analysis Worker) and one
 *    `core_bg-*.wasm` asset within CORE_WASM_BUDGET_GZIP, and nothing of it references `wasm-unsafe-eval`.
 *
 * The Worker chunks are checked in a separate build of src/analysis/analysisClient.ts, src/audio/micSession.ts and
 * src/core/coreClient.ts (into
 * node_modules/.tmp/analysis-probe, same vite.config.ts), so 2 and 3 are checked even while the app does not
 * import the client yet; Worker chunks found in dist/ (once the app imports it) are checked too.
 * The probe is also the positive control: every marker used in 1 must appear in it, so a marker that no longer
 * matches anything fails here instead of passing silently.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { CSP_DIRECTIVES, CSP_META_RE, parseCsp } from '../src/lib/csp.ts';

const ROOT = path.join(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PROBE = path.join(ROOT, 'node_modules/.tmp/analysis-probe');
const THIRD_PARTY = path.join(ROOT, 'src/lib/analysis/THIRD_PARTY.md');
const BUDGET_GZIP = 60_000;
/**
 * The core's .wasm (Automerge + regex, loaded only by the core Worker, never in the first load): about 460 KB gzip
 * at 0.1.0; about 720 KB since the web app links the sync project (#142: Automerge save / load / merge).
 */
const CORE_WASM_BUDGET_GZIP = 800_000;

/** Strings that survive minification and only occur in analysis code. */
const WORKER_MARKERS = [
  'FFT size must be a power of two', // fft.js
  'librosa development team', // the license banner
  'dsp-v1', // chords analyzer config name
];
const HUM_MARKERS = ['hum-v3']; // hum analyzer config name
const CLIENT_MARKERS = ['band-sheets-analysis-']; // Worker names (src/analysis/kinds.ts)
const MIC_MARKERS = ['band-sheets-mic-capture']; // the worklet's processor name (src/audio/captureCore.ts)
const CORE_MARKERS = ['band-sheets-core']; // the core Worker's name (src/core/coreClient.ts)
const CORE_WORKER_RE = /^coreWorker-[\w-]+\.js$/;
const CORE_WASM_RE = /^core_bg-[\w-]+\.wasm$/;

const failures = [];
const fail = (msg) => failures.push(msg);
const kb = (n) => `${(n / 1000).toFixed(1)} KB`;

function licenseTexts() {
  const md = readFileSync(THIRD_PARTY, 'utf8');
  const texts = [...md.matchAll(/```text\n([\s\S]*?)```/g)].map((m) =>
    m[1].trimEnd(),
  );
  if (texts.length < 2)
    fail(`THIRD_PARTY.md: expected >= 2 license texts, found ${texts.length}`);
  return texts;
}

/** alphaTab's own Worker chunk (6): emitted, never started by the app. */
const ALPHATAB_WORKER_RE = /^alphaTab\.worker-[\w-]+\.js$/;

function allWorkerChunks(dir) {
  const assets = path.join(dir, 'assets');
  if (!existsSync(assets)) return [];
  return readdirSync(assets)
    .filter((f) => /\.worker-[\w-]+\.js$/.test(f))
    .map((f) => path.join(assets, f));
}

/** The analysis Worker chunks (2, 3): every Worker chunk but alphaTab's. */
function workerChunks(dir) {
  return allWorkerChunks(dir).filter(
    (f) => !ALPHATAB_WORKER_RE.test(path.basename(f)),
  );
}

/** Checks notices and size of one build's Worker chunks; returns rows for the report. */
function checkWorkers(label, files, texts) {
  const rows = [];
  let total = 0;
  for (const f of files) {
    const code = readFileSync(f, 'utf8');
    const gz = gzipSync(code, { level: 9 }).length;
    total += gz;
    rows.push({
      build: label,
      file: path.basename(f),
      raw: code.length,
      gzip: gz,
    });
    texts.forEach((t, i) => {
      if (!code.includes(t))
        fail(
          `${label} ${path.basename(f)}: license text #${i + 1} of THIRD_PARTY.md missing`,
        );
    });
    if (!code.startsWith('/*!'))
      fail(`${label} ${path.basename(f)}: does not start with a /*! notice */`);
  }
  if (total > BUDGET_GZIP)
    fail(
      `${label}: Worker chunks ${kb(total)} gzip > budget ${kb(BUDGET_GZIP)}`,
    );
  rows.push({ build: label, file: '(Workers total)', raw: NaN, gzip: total });
  return rows;
}

/** The JS files of the first load: dist/index.html's module scripts and modulepreloads. */
function initialChunks() {
  const html = readFileSync(path.join(DIST, 'index.html'), 'utf8');
  const refs = [
    ...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g),
    ...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g),
  ].map((m) => m[1]);
  // refs carry the base path (`/`, `./` or `/<repo>/`): keep the part from `assets/`
  return [...new Set(refs)].map((r) =>
    path.join(DIST, r.includes('assets/') ? r.slice(r.indexOf('assets/')) : r),
  );
}

async function probeBuild() {
  await build({
    root: ROOT,
    configFile: path.join(ROOT, 'vite.config.ts'),
    logLevel: 'warn',
    publicDir: false,
    build: {
      outDir: PROBE,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          analysisClient: path.join(ROOT, 'src/analysis/analysisClient.ts'),
          micSession: path.join(ROOT, 'src/audio/micSession.ts'),
          coreClient: path.join(ROOT, 'src/core/coreClient.ts'),
        },
        preserveEntrySignatures: 'exports-only',
      },
    },
  });
}

if (!existsSync(path.join(DIST, 'index.html'))) {
  console.error(
    'check-bundle: dist/index.html not found; run `npm run build` first',
  );
  process.exit(1);
}
const texts = licenseTexts();
const rows = [];

// --- probe build: Worker notices + size, and positive control for the markers
await probeBuild();
const probeWorkers = workerChunks(PROBE);
if (probeWorkers.length < 2)
  fail(
    `probe: expected the chords and hum Worker chunks, found ${probeWorkers.length}`,
  );
rows.push(...checkWorkers('probe', probeWorkers, texts));
const probeAll = readdirSync(path.join(PROBE, 'assets'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => readFileSync(path.join(PROBE, 'assets', f), 'utf8'))
  .join('\n');
const workersCode = probeWorkers.map((f) => readFileSync(f, 'utf8')).join('\n');
for (const m of [...WORKER_MARKERS, ...HUM_MARKERS])
  if (!workersCode.includes(m))
    fail(`marker "${m}" not found in the probe Workers (stale marker)`);
for (const m of [...CLIENT_MARKERS, ...MIC_MARKERS, ...CORE_MARKERS])
  if (!probeAll.includes(m))
    fail(`marker "${m}" not found in the probe build (stale marker)`);
{
  const worklets = readdirSync(path.join(PROBE, 'assets')).filter((f) =>
    /^capture\.worklet-[\w-]+\.js$/.test(f),
  );
  if (worklets.length !== 1)
    fail(`probe: expected one capture.worklet chunk, found ${worklets.length}`);
  for (const f of worklets) {
    const code = readFileSync(path.join(PROBE, 'assets', f), 'utf8');
    if (code.startsWith('/*!') || code.includes('librosa'))
      fail(`probe ${f}: the mic worklet carries the analysis license banner`);
    if (!MIC_MARKERS.every((m) => code.includes(m)))
      fail(`probe ${f}: processor name not found`);
  }
}

{
  // 7. the Rust core: one Worker chunk + one .wasm asset, size budget
  const assets = readdirSync(path.join(PROBE, 'assets'));
  const workers = assets.filter((f) => CORE_WORKER_RE.test(f));
  const wasms = assets.filter((f) => CORE_WASM_RE.test(f));
  if (workers.length !== 1)
    fail(`probe: expected one coreWorker chunk, found ${workers.length}`);
  if (wasms.length !== 1)
    fail(`probe: expected one core_bg .wasm asset, found ${wasms.length}`);
  for (const f of workers) {
    const code = readFileSync(path.join(PROBE, 'assets', f), 'utf8');
    if (code.startsWith('/*!') || code.includes('librosa'))
      fail(`probe ${f}: the core Worker carries the analysis license banner`);
    if (code.includes('wasm-unsafe-eval'))
      fail(`probe ${f}: mentions wasm-unsafe-eval`);
    rows.push({
      build: 'probe (core)',
      file: f,
      raw: code.length,
      gzip: gzipSync(code, { level: 9 }).length,
    });
  }
  for (const f of wasms) {
    const bytes = readFileSync(path.join(PROBE, 'assets', f));
    const gz = gzipSync(bytes, { level: 9 }).length;
    rows.push({ build: 'probe (core)', file: f, raw: bytes.length, gzip: gz });
    if (gz > CORE_WASM_BUDGET_GZIP)
      fail(`probe ${f}: ${kb(gz)} gzip > budget ${kb(CORE_WASM_BUDGET_GZIP)}`);
  }
}

// --- the app's first load
const initial = initialChunks();
if (initial.length === 0) fail('dist/index.html: no module script found');
for (const f of initial) {
  if (!existsSync(f)) {
    fail(`initial chunk ${path.relative(DIST, f)} not found`);
    continue;
  }
  const code = readFileSync(f, 'utf8');
  rows.push({
    build: 'dist (first load)',
    file: path.basename(f),
    raw: code.length,
    gzip: gzipSync(code, { level: 9 }).length,
  });
  for (const m of [...WORKER_MARKERS, ...HUM_MARKERS, ...CLIENT_MARKERS])
    if (code.includes(m))
      fail(
        `first-load chunk ${path.basename(f)} contains analysis marker "${m}"`,
      );
  for (const m of MIC_MARKERS)
    if (code.includes(m))
      fail(`first-load chunk ${path.basename(f)} contains mic marker "${m}"`);
  for (const m of CORE_MARKERS)
    if (code.includes(m))
      fail(`first-load chunk ${path.basename(f)} contains core marker "${m}"`);
  if (/\.wasm\b/.test(code))
    fail(`first-load chunk ${path.basename(f)} references a .wasm file`);
}

// --- the CSP meta (src/lib/csp.ts)
{
  const html = readFileSync(path.join(DIST, 'index.html'), 'utf8');
  const meta = CSP_META_RE.exec(html);
  if (!meta) fail('dist/index.html: no Content-Security-Policy meta');
  else {
    const got = JSON.stringify(parseCsp(meta[1]));
    if (got !== JSON.stringify(CSP_DIRECTIVES))
      fail(`dist/index.html: CSP differs from src/lib/csp.ts: ${meta[1]}`);
    const first = html.search(/<script|<link|<style/);
    if (first !== -1 && first < meta.index)
      fail('dist/index.html: a script/link/style comes before the CSP meta');
    if (/<script(?![^>]*\ssrc=)[^>]*>/.test(html))
      fail('dist/index.html: inline <script> (blocked by script-src)');
  }
}

// --- Worker chunks of the app itself (once the import screen uses the client)
const distWorkers = workerChunks(DIST);
if (distWorkers.length > 0)
  rows.push(...checkWorkers('dist', distWorkers, texts));

// --- alphaTab's own Worker chunk (6): no analysis code in it, size reported apart
for (const f of allWorkerChunks(DIST).filter((f) =>
  ALPHATAB_WORKER_RE.test(path.basename(f)),
)) {
  const code = readFileSync(f, 'utf8');
  rows.push({
    build: 'dist (alphaTab)',
    file: path.basename(f),
    raw: code.length,
    gzip: gzipSync(code, { level: 9 }).length,
  });
  for (const m of [...WORKER_MARKERS, ...HUM_MARKERS, ...CLIENT_MARKERS])
    if (code.includes(m))
      fail(`${path.basename(f)} contains analysis marker "${m}"`);
}

console.log('check-bundle: sizes (bytes)');
for (const r of rows)
  console.log(
    `  ${r.build.padEnd(18)} ${r.file.padEnd(36)} ${Number.isNaN(r.raw) ? ''.padStart(8) : String(r.raw).padStart(8)}  gzip ${String(r.gzip).padStart(7)}`,
  );
console.log(`  Worker budget: ${kb(BUDGET_GZIP)} gzip (chords + hum)`);
console.log(`  core .wasm budget: ${kb(CORE_WASM_BUDGET_GZIP)} gzip`);
if (distWorkers.length === 0)
  console.log(
    '  dist/ has no analysis Worker chunk yet (the app does not import src/analysis/)',
  );
if (failures.length > 0) {
  console.error(`check-bundle: ${failures.length} problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('check-bundle: OK');
