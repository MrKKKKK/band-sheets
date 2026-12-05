#!/usr/bin/env node
/**
 * Builds the Rust core for the browser (crates/core-wasm, issue #132) into src/core/pkg/ (gitignored):
 * `cargo build --target wasm32-unknown-unknown --profile wasm`, then `wasm-bindgen --target web`.
 * Run by `npm run build:core` (and before `dev` / `build`). Needs the pinned toolchain (rust-toolchain.toml
 * installs the wasm32 target) and the wasm-bindgen CLI of EXACTLY the version pinned in
 * crates/core-wasm/Cargo.toml: `cargo install wasm-bindgen-cli --version <that> --locked`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const WEB = path.join(import.meta.dirname, '..');
const REPO = path.join(WEB, '../..');
const OUT = path.join(WEB, 'src/core/pkg');
const WASM = path.join(
  REPO,
  'target/wasm32-unknown-unknown/wasm/band_sheets_core_wasm.wasm',
);

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: REPO, stdio: 'inherit' });
}

const manifest = readFileSync(
  path.join(REPO, 'crates/core-wasm/Cargo.toml'),
  'utf8',
);
const pinned = /^wasm-bindgen = "=([\d.]+)"/m.exec(manifest)?.[1];
if (!pinned) throw new Error('build-core: wasm-bindgen pin not found');

let cli;
try {
  cli = execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' });
} catch {
  console.error(
    `build-core: the wasm-bindgen CLI is missing. Install it with\n` +
      `  cargo install wasm-bindgen-cli --version ${pinned} --locked`,
  );
  process.exit(1);
}
if (!cli.includes(` ${pinned}`)) {
  console.error(
    `build-core: wasm-bindgen CLI is "${cli.trim()}", the crate pins ${pinned}. Install the same version:\n` +
      `  cargo install wasm-bindgen-cli --version ${pinned} --locked --force`,
  );
  process.exit(1);
}

run('cargo', [
  'build',
  '-p',
  'band-sheets-core-wasm',
  '--target',
  'wasm32-unknown-unknown',
  '--profile',
  'wasm',
]);
run('wasm-bindgen', [
  '--target',
  'web',
  '--remove-name-section',
  '--remove-producers-section',
  '--out-dir',
  OUT,
  '--out-name',
  'core',
  WASM,
]);
