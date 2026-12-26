# band-sheets / ICE レビューガイドライン

このリポジトリ（`band-sheets`、音楽制作 ICE のサブシステム）の PR レビュー方針です。詳細な設計・決定事項の正は `docs/ice-decisions.md`、`docs/requirements.md`、`CLAUDE.md`、`apps/web/CLAUDE.md` にあります。

## 1. レビューの進め方・出力言語

- **日本語で簡潔に**レビューしてください。
- Prettier・oxlint・`cargo fmt`・`cargo clippy`・TypeScript 型チェックなどの機械的に検出される書式やスタイルの細かい指摘は省き、**設計・ロジックのバグ・データ消失リスク・仕様/ドキュメントとの不整合・セキュリティ・アクセシビリティ**に集中してください。
- 問題の重要度と「なぜ問題か」「どう直すべきか」を端的に書いてください。
- レビューコメント内で `@名前` のようなメンション表記を気軽に書かないでください（実在の GitHub ユーザーへ意図せず通知が飛ぶため。コードや例示で `@` を使う場合はバッククォートで囲む）。

## 2. プロジェクトの前提とアーキテクチャ

- **モノレポ構成**:
  - `apps/web/`: React + TypeScript + Vite の Web アプリ（`@band-sheets/web`）。Vitest（`unit` / `storybook`）、Playwright E2E。
  - `apps/desktop/`: Tauri 2 の Windows デスクトップシェル。`apps/web/dist/` を埋め込む。同期は Rust 側でコアをそのまま動かし（`Library` / `DirStore`、同期フォルダ経由。Drive の API は使わない）、ページからは `sync_*` コマンド（Tauri IPC）で呼ぶ。同期フォルダが Web 版のフォルダ（中に `sync/`）なら Web 版の置き方で読み書きし、`sync/` に新しいファイルを作らない（Web 版が作った置き場所だけ書き直す。#162）。
  - `crates/core/`: Rust コア（`.bandsheet` ブロック分割、Automerge 同期、本線＋個人レイヤー、端末ファイル `ProjectStore`）。
  - `crates/core-wasm/`: Web 版向け `wasm-bindgen` ラッパー。
- **単一の正（Single Source of Truth）**:
  - 曲データの正は `.bandsheet` テキスト（ChordPro コンテナ＋alphaTex パート）。
  - ログイン時の Web 版同期では端末ファイル（Automerge プール）が正、`.bandsheet` は本線の書き出し。
  - 同じブロックの同時編集は文字単位でマージせず **案A/案B** として残す（創作上の衝突を勝手に潰さない）。
- **純粋関数＋TDD**: ロジックは `apps/web/src/lib/`（または `crates/core/`）の純粋関数に置き、React コンポーネントは薄く保つ。
- **1 回のユーザー操作で 2 フィールド以上触る場合は 1 回の `onChange` / `setText` にまとめる**（連続呼び出しで先の更新が失われるため）。
- **レンダラー入力の厳格チェック**: alphaTab / VexFlow / 自前 SVG 譜面へ渡す音高・音価・拍子等は描画前に厳密検証する。未対応の alphaTex 構文は破壊せず読み取り専用として扱う。

## 3. 絶対に守るべき制約（違反があれば高重要度で指摘）

### セキュリティ・CSP・プライバシー

- **CSP（`apps/web/src/lib/csp.ts`）**:
  - ページの CSP に `'wasm-unsafe-eval'` や `script-src` の `blob:`、`'unsafe-eval'`、`*` を追加しない。
  - WebAssembly（`crates/core-wasm`）は専用の core Worker 内だけでコンパイル・実行し、その Worker から `fetch` や認証トークンにアクセスしない。
  - 外部オリジン・Worker 種類・`index.html`・CSP を触る変更では `docs/csp.md` と `e2e:csp` への影響を確認する。
- **Google Drive スコープ**: `drive.file` から広げない（`drive` / `drive.readonly` 不可）。
- **MCP サーバー（デスクトップ版、#218）**:
  - `127.0.0.1` だけで待ち受ける（`0.0.0.0` や外部アドレスにしない）。
  - `Host` が 127.0.0.1 / localhost 以外の要求、`Origin` 付きの要求（Web ページから）、JSON 以外の要求は断る。
  - AI からの書き込みは `<端末>.ai-<n>` の下書きレイヤーだけ。本線と本人のレイヤーを AI が直接書き換える道を作らない。
  - stdio（`band-sheets.exe mcp`）は動いているアプリへの橋渡しだけにし、曲を別プロセスで開かない（1 つの端末 ID を 2 つのプロセスで使わない）。
- **オーディオエンジン（`engine/`、#226）**:
  - エンジンは別プロセス（`ice-engine`、Tauri の sidecar）のままにし、アプリのプロセスに音声処理を入れない。
  - アプリとの通信はエンジンの標準入出力の JSON-RPC だけ。ポートを開かない。音声データは流さない（コマンドとメーターの値だけ）。
  - 音声スレッド（`mix.rs` の `Renderer::render`、`synth.rs`）でロック・メモリ確保・解放・入出力をしない。コマンドは `rtrb`、状態は atomics で渡す。置き換えたパートの音符（`Box<PartData>`）とクリップの音（`Box<ClipAudio>`）はトラッシュのリングでメインスレッドに返して、そこで解放する。
  - 録音（D6-2）: 入力のコールバックはリングに入れるだけ（ファイルに書くのは別のスレッド）。テイクは同期フォルダではなくアプリのローカルのデータフォルダに書き、blob にできたときだけ消す（失敗したら残す）。録音中はトランスポートの操作（シーク・ループ・テンポ）を受け付けない。遅れの補正値（`audio.json` の `latencyOffsets`、設定で選んだ出力・入力・バッファの組ごと）はループバックの測定だけが変え、`set_audio` は保つ。測定はエンジンの主ループを止めない（20 ms ごとに見る）。
  - 音声クリップ（D6-2）の WAV は読み込み用のスレッドで読む。読んでいるあいだ `Server` のロックを持たない（メーターが止まるとアプリはエンジンが落ちたとみなす）。エンジンが受け取るのはパスだけで、blob の名前をパスにするのはデスクトップ版（`validate_blob` を通した名前だけ）。
  - ミキサー（D7-1）: チャンネルの枠はプロジェクトごとに固定（パート 16・音声トラック 24・リターン 8）。ブロックの作業用バッファは `Renderer::new` で一度だけ取り、音声スレッドで取り直さない。音量・パン・センドの変化はブロックの中でなだらかにする（いきなり変えるとプツッと鳴る）。
  - 落ちたエンジンが再起動したときや、出力を開き直したとき（機器の変更、外れた機器）に、再生を勝手に始めない。
  - 出力機器は名前ではなく `id` で選ぶ（名前は重なる）。選んだ機器がないときは既定の出力を開き、`fallback` で知らせる。
  - 落ちたかどうかをパイプが閉じることだけで決めない（Windows エラー報告が落ちたプロセスを数秒つかむ）。1 秒の沈黙（メーターが来ない）でも落ちたとみなす。ロックを持ったまま子プロセスを待たない。
  - プラグイン（D7）: VST3 / CLAP のエフェクトはエンジンのプロセスで動かす（アプリのプロセスには入れない）。プラグインを呼ぶ前に `guard::Crumbs::mark` で印を付け、呼び終わったら消す（スレッドごとの枠）。プラグインの出力は `finite_or_silence` を通す。プラグインの画面はエンジンの窓に開き、開いたスレッドでメッセージを回す。プラグインのコードは Windows だけ（feature `plugins`）で、CI（Linux）は `guard` だけを試す。
- **音声解析は完全ローカル**: 音声データを外部サーバーへ送信しない。解析コードは初回バンドルに混ぜず Worker チャンクに分離する。
- **ライセンス**: 解析コードに GPL / LGPL / AGPL を持ち込まない。`THIRD_PARTY.md` のバナー維持。

### alphaTab・譜面描画

- **帰属表示（alphaTab 1.9.0+）**: alphaTab が描画する `♪ alphaTab.net` を消す・隠す・重ねる・切り取る設定や CSS / オーバーレイを入れない。
- `AlphaTabApi` 生成時は必ず `player.scrollMode = Off` にする。
- `PartScore` / `SectionScore` で大文字小文字だけ異なるコード名（`C#m7` / `C#M7`）の衝突回避や、打楽器の符尾上向き（描画時のみ、テキスト不変）を壊さない。
- `Viewer` は閲覧中のみマウントし、閉じたら必ずアンマウントする（`document` キーイベント漏れ防止）。閲覧画面からテキストを書き換えない。

### Rust コア・TS 整合性

- `.bandsheet` のブロック分割は `join(split(t)) == t` をバイト単位で満たし、TS 側の `parseSong` + `partSections` の解釈と一致する（共有フィクスチャで検証）。
- 親プロジェクトの `.bandset` も同じく `join(split_parent(t)) == t` を満たし、TS 側の `parseBandset` と一致する（共有フィクスチャ `*.bandset`）。文書の種類は `project.json` の `kind` だけが持ち、曲の `project.json` には書かない。
- `SongDoc` の genesis change は固定アクター・時刻 0 の共通手順で作る。
- 提案の印・採否などの付帯情報は文書の根のキー（`sent:<ブロック>`・`verdict:<書き手>:<ブロック>`）に置く。新しい Map や genesis の変更で足さない（同時に作った Map の片方が隠れ、genesis を変えると古いアプリが以後の変更を読めない。#171）。
- `crates/core-wasm/Cargo.toml` の `wasm-bindgen` 固定バージョンを変える場合は CI・devcontainer・README の一致を確認する。
- 端末ファイル（`ProjectStore`）の読み込みは途中で切れたファイルを黙ってスキップせず、次回再読み込みできるようにする。
- タイムラインのトラック・クリップ（`{x_track:}` / `{x_clip:}`、#242）は 1 行 1 ブロックで、id の判定（`^[A-Za-z0-9_-]{1,32}$`）を TS の `timeline.ts` と Rust の `syntax.rs` でそろえる。`format` は上げず、genesis も変えない。名前の変更の判定に入れない。
- blob（`<根>/blobs/<SHA-256>.wav`）の名前は `validate_blob`（TS では `BLOB_NAME`）を通してからパスを作る。ハッシュ（`sha2`）は wasm32 のビルドに入れない。
- 曲 ID はフォルダ名になるので `validate_song`（英数字・`_`・`-` の 1〜59 文字。Windows の予約名 `CON`・`COM1` などは不可）を通してからパスを作る。同期フォルダの外に書けるパスを作らない。
- 端末 ID は 1 つのプロセスだけが使う（同じ端末 ID の 2 プロセスは互いの端末ファイルを上書きする）。
- 編集画面へ渡す状態・食い違いの JSON は `crates/core/src/report.rs` の型 1 か所で決め、`core-wasm` とデスクトップのコマンドで同じ形にする。

### テスト・ビルド・CI

- `apps/web/vite.config.ts` の `test.maxWorkers: 2` を変えない（WSL 安定性のため意図的）。テスト削除で回避しない。
- `.github/workflows/` の外部 Action はコミット SHA で固定する。
- 初回ロードチャンクに解析コードや Rust コア（`.wasm` / `coreWorker`）を混入させない。
- e2e 実行で書き換わる `docs/m6-*.png` / `docs/m7-*.png` はコミットしない（PR 差分に含まれていれば誤コミットとして指摘する）。

## 4. UI 文言・アクセシビリティ・ドキュメント

- **UI/UX プロセス**: Web の新しい編集・閲覧画面は、実装前に Claude Design で下書きしてユーザーと合意してから作る（1 画面 1 目的）。
- **UI 文言は言語ファイルで**（#219、L1）: 移した画面（まず D1 の画面）の文言は `locales/ja.json` にキーで置き、コードは `useT()` の `t('キー')` で引く。キーは部品から組み立てず、まるごと書く。キーを足したら `locales/ja.context.json` に、どの画面のどこに出るかの説明も足す。移した画面に日本語の文字列を直に書いていれば指摘する。
- **UI 文言の統一**: 曲や Drive ファイルのバージョンを指す UI 文字列には「版」ではなく **「バージョン」** を使う（`Web 版`・`デスクトップ版`・`α版` などの製品名／リリース段階は例外）。
- **アクセシビリティ**:
  - 各エディタ（メロディ・ドラム）と閲覧画面の `aria-live` 領域は 1 箇所に集約する（重複読み上げ防止）。
  - 拒否メッセージに `role="alert"` を重複させない。
  - ダイアログの `busy` 中にキャンセル / Esc で中途半端に閉じられないか確認する。
- **用語集が正**: 音楽用語とアプリの用語（本線・個人レイヤー・受信箱・提案など）の日英の対訳は `docs/glossary.md` を正とする。UI 文言の英訳（`locales/en.json`）やドキュメントの英語が用語集と違えば指摘する。
- **Gemini が書く範囲**: Gemini が作る・直すのは `docs/glossary.md` と `locales/` だけ。Claude とは別のブランチで PR を出す（同じファイルを同時に触らない。`docs/ice-decisions.md` §8、`docs/roadmap.md` §0.5）。
- **ドキュメント整合性**: 仕様や決定事項を変更する PR では、`docs/ice-decisions.md`・`CLAUDE.md`・`apps/web/CLAUDE.md`・`README.md` との食い違いや文の誤配置がないか確認する。
