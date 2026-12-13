// Builds the audio engine (engine/, #226) and puts it where Tauri expects a
// sidecar: apps/desktop/binaries/ice-engine-<target triple>[.exe]
// (tauri.conf.json `bundle.externalBin`). Tauri then copies it next to the
// app's exe and the installer installs it there. Always a release build: a
// debug engine is too slow for the audio thread.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(desktop, '..', '..');
const triple = /^host: (\S+)$/m.exec(
  execFileSync('rustc', ['-vV'], { encoding: 'utf8' }),
)?.[1];
if (!triple) throw new Error('rustc -vV did not name the host triple');
execFileSync('cargo', ['build', '-p', 'ice-engine', '--release'], {
  cwd: root,
  stdio: 'inherit',
});
const exe = process.platform === 'win32' ? '.exe' : '';
mkdirSync(join(desktop, 'binaries'), { recursive: true });
copyFileSync(
  join(root, 'target', 'release', `ice-engine${exe}`),
  join(desktop, 'binaries', `ice-engine-${triple}${exe}`),
);
console.log(`ice-engine → apps/desktop/binaries/ice-engine-${triple}${exe}`);
