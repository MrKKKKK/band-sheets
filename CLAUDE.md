# band-sheets (repository)

Successor to `../sheet-for-player`: per-instrument sheet editor (chords+lyrics / melody / drums), stored as plain-text `.bandsheet` files in the user's own Google Drive. It is becoming one subsystem of the ICE music-production suite (design memo 「音楽制作ICE構想」, decisions 2026-12-05). Scope, principles and milestones live in `docs/requirements.md` — read it first.

This file covers the repository as a whole. The web app's conventions and gotchas are in `apps/web/CLAUDE.md`.

## Layout (monorepo, issue #119)

- `apps/web/` — the React + Vite web app (`@band-sheets/web`): `src/`, `e2e/`, `.storybook/`, `public/`, `scripts/`, its configs. Most work happens here.
- `apps/desktop/` — the Tauri 2 shell (`@band-sheets/desktop`, Cargo package `band-sheets`) that wraps `apps/web` as a Windows app (ICE migration step 1).
- `crates/core` (`band-sheets-core`) — the Rust core shared by desktop, web (as WASM, `crates/core-wasm`, planned) and later Android; `engine/` later. See "Rust core" below.
- `docs/`, `spikes/` stay at the root. Paths like `docs/...` in `apps/web/CLAUDE.md` mean this root `docs/`.
- npm workspaces (`apps/web`, `apps/desktop`): ONE `package-lock.json` and `node_modules/` at the root; run `npm install` at the root only. Root scripts delegate (`npm run dev|build|test|test:storybook|e2e|e2e:csp|check-bundle|storybook` → `-w apps/web`, `npm run tauri` → `-w apps/desktop`); `npm run lint` (oxlint) and `npm run format` / `npx prettier --check .` run at the root over everything.
- Cargo workspace: root `Cargo.toml` (members `apps/desktop`), root `Cargo.lock`, build output in the root `target/` (gitignored, grows to GBs).
- Root `tsconfig.json` only references `apps/web`, so `npx tsc -b` works from the root.
- Only the root `.gitignore` / `.prettierignore` exist (Prettier reads only the root `.gitignore`); paths in them are root-relative.

## Rust core (`crates/core/`)

- Step 1 (#127): `split` cuts a `.bandsheet` text into blocks (meta field / chart section / part preamble / part × section / part end / trivia), the unit the sync layer (Automerge, step 2) will version; `join(split(t)) == t` byte for byte. The web app's TS reader stays the editor-side parser: the core must cut a file exactly as `parseSong` + `partSections` read it.
- That agreement is tested from both sides: `apps/web/src/lib/bandsheetFixtures.test.ts` writes what the TS reader sees in each `crates/core/tests/fixtures/*.bandsheet` to `<name>.summary.json` (file snapshot), and `crates/core/tests/fixtures.rs` rebuilds the same summary from the blocks. Changing the TS reader → `npx vitest run --project unit -u src/lib/bandsheetFixtures.test.ts` (in `apps/web`), then make the Rust side pass. Add a fixture for every new edge case. Fixtures are byte-exact (`.gitattributes` `-text`, ignored by Prettier).
- Step 2 (#130): `SongDoc` = one Automerge document per song (`order` list of block ids + `blocks` map id → `"<kind key>\0<text>"`). A block's text is ONE scalar, never a text CRDT: concurrent edits of a block surface as `conflicts()` (案A/案B, resolved by `resolve` or by importing a new text for it); removed-vs-edited blocks as `orphans()`. `import_text` aligns the editor's whole text with the blocks (LCS by kind key, then moves, then renames = same category + same body); new ids are deterministic (`<kind key>#n`) so concurrent adds of one section meet on one key. Every replica builds the same genesis change (fixed actor, time 0) — never create the root objects any other way. `Replica` + `ChangeStore` (`DirStore` = local folder): each writer only creates `changes/<writer>/NNNNNN.bin` files with its own changes; pull merges all folders in any order (missing dependencies wait inside Automerge). Writer id = per device for now; never open one writer id in two processes. Scenarios: `crates/core/tests/sync.rs`.
- Regexes mirror JavaScript semantics (`\s` incl. U+FEFF without U+0085, ASCII `\w`/`\d`): see `syntax.rs`.
- Toolchain pinned in `rust-toolchain.toml`; CI runs `cargo fmt --all --check`, `clippy -p band-sheets-core -D warnings` and `cargo test -p band-sheets-core` (not the desktop crate, which needs WebKitGTK on Linux).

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
