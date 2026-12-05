# band-sheets (repository)

Successor to `../sheet-for-player`: per-instrument sheet editor (chords+lyrics / melody / drums), stored as plain-text `.bandsheet` files in the user's own Google Drive. It is becoming one subsystem of the ICE music-production suite (design memo 「音楽制作ICE構想」, decisions 2026-12-05). Scope, principles and milestones live in `docs/requirements.md` — read it first.

This file covers the repository as a whole. The web app's conventions and gotchas are in `apps/web/CLAUDE.md`.

## Layout (monorepo, issue #119)

- `apps/web/` — the React + Vite web app (`@band-sheets/web`): `src/`, `e2e/`, `.storybook/`, `public/`, `scripts/`, its configs. Most work happens here.
- `apps/desktop/` — the Tauri 2 shell (`@band-sheets/desktop`, Cargo package `band-sheets`) that wraps `apps/web` as a Windows app (ICE migration step 1).
- `crates/core`, `crates/core-wasm` (planned) — the Rust core shared by desktop, web (as WASM) and later Android; `engine/` later.
- `docs/`, `spikes/` stay at the root. Paths like `docs/...` in `apps/web/CLAUDE.md` mean this root `docs/`.
- npm workspaces (`apps/web`, `apps/desktop`): ONE `package-lock.json` and `node_modules/` at the root; run `npm install` at the root only. Root scripts delegate (`npm run dev|build|test|test:storybook|e2e|e2e:csp|check-bundle|storybook` → `-w apps/web`, `npm run tauri` → `-w apps/desktop`); `npm run lint` (oxlint) and `npm run format` / `npx prettier --check .` run at the root over everything.
- Cargo workspace: root `Cargo.toml` (members `apps/desktop`), root `Cargo.lock`, build output in the root `target/` (gitignored, grows to GBs).
- Root `tsconfig.json` only references `apps/web`, so `npx tsc -b` works from the root.
- Only the root `.gitignore` / `.prettierignore` exist (Prettier reads only the root `.gitignore`); paths in them are root-relative.

## Tauri desktop shell (`apps/desktop/`)

- Run on Windows directly, not in the devcontainer. `npm run tauri dev` (starts `npm run dev` in `apps/web`, devUrl = the 5173 dev server) / `npm run tauri build` (runs `npm run build` in `apps/web`, embeds `apps/web/dist/`, NSIS only; exe and installer under `target/release/`).
- The release app is served from `http://tauri.localhost`, so the build's meta CSP `'self'` covers it as-is; `app.security.csp` stays `null` so `apps/web/src/lib/csp.ts` remains the only policy — once the frontend uses Tauri IPC, `connect-src` needs `ipc:` / `http://ipc.localhost`.
- GIS/Drive is not supported in the shell (origin not registered; build without `VITE_GOOGLE_CLIENT_ID` = local-only).
- To drive the WebView with Playwright: set `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>` and `chromium.connectOverCDP`; a force-killed app leaves its `msedgewebview2` alive and the next launch joins it (env args ignored, the port shows the dead `about:blank` page) — use a new port or wait for it to exit.

## Git workflow (GitHub Flow, decided 2026-10-10)

- `main` is what's deployed: every push to `main` publishes `apps/web` to GitHub Pages (`deploy-pages.yml`). It is protected — no direct pushes; changes land through a PR whose `CI` check (`ci.yml`: lint, prettier, `tsc -b`, unit tests, build) passes. Solo project: no review approval required.
- Work on a short-lived branch per task, named `<type>/<issue#>-<slug>` (issue number when there is one): `feature/…`, `fix/…`, `docs/…`, `chore/…`. Open the PR with `gh pr create`, put `Closes #N` in the body, merge with a squash merge once CI is green, then delete the branch.
- **Delete branches you no longer need** (decided 2026-10-11): the repo setting "Automatically delete head branches" is on, so merged PR branches go away on GitHub; also delete the local branch and any worktree. When finishing a task, check `git branch -a` / `git worktree list` for leftovers (merged or abandoned) and delete them — for an abandoned branch with unmerged work, ask the user first. Long-lived branches (`main`, `research/…`) are never deleted.
- **Research branch `research/audio-analysis`** (decided 2026-10-11): long-lived, never merged into `main`. Scope: audio analysis, accuracy evaluation of the analysis data, and feasibility of running it in the browser (TS). Out of scope: converting analysis data into app data and the input-assist feature — those are system design and go to `main` through normal `feature/…` branches once the integration is decided. Spike work branches off it as `spike/<n>-<slug>`, PRs target `research/audio-analysis` (squash merge). It is protected like `main` (required checks: `check`, `spike-analysis-py`). Merge `main` into it only when needed (since #119 the app lives in `apps/web/`, so that merge needs path fixups); checking that app changes still work with the spike is a task inside the research branch. Spike code lives only on the research branch.
- Storybook and e2e tests are not in CI (they need a local Playwright Chromium): run the affected ones locally before opening the PR.
- Dependabot covers npm (root, all workspaces), GitHub Actions and Cargo (root workspace).

## Verification

From the repository root, inside the devcontainer (container name `band-sheets`: `docker exec -u node -w /workspaces/band-sheets band-sheets <cmd>`) or on Windows with Playwright's Chromium installed: `npm test`, `npx tsc -b`, `npm run lint`, `npm run build`, `npm run test:storybook`, `npm run e2e`, `npm run e2e:csp` (when touching the CSP, external resources, Workers or index.html), `npx prettier --check .`. Layout/rendering checks need a real browser (Playwright screenshot), not jsdom. e2e runs rewrite `docs/m6-*.png` / `docs/m7-*.png`: restore them with git, don't commit them. Desktop changes: `npm run tauri build` on Windows and launch `target/release/band-sheets.exe`.
