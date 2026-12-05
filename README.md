# band-sheets

バンドの楽譜を、パートごとの画面で書くアプリです（α版）。PC で編集し、タブレットで見ながら演奏することを想定しています。曲はテキストファイル（ChordPro と alphaTex の組み合わせ）です。このページは、アプリを試してみたい人（バンドの仲間など）と、開発に加わる人に向けた案内です。

## 試す

https://mrkkkkk.github.io/band-sheets/

- 「サンプル曲で試す」から、ログインなしですぐ使えます。
- ログインしないと、曲はこの端末のブラウザの中にだけ残ります（別の端末では開けません。ブラウザのデータを消すと消えます）。

## Google Drive に保存する

- 自分の Google Drive に保存するには、Google アカウントでのログインが必要です。PC とタブレットで同じ曲を使えます。
- マイドライブの `band-sheets` フォルダに、曲ごとの `.bandsheet`（テキスト）ファイルとして保存されます。アプリが見られるのは、アプリ自身が作ったファイルだけです（`drive.file`）。ほかのファイルは見えません。
- 公開中のアプリは Google の「テスト中」の状態です。**オーナーが登録したアカウントしかログインできません。** 使いたいときは、オーナーに Google アカウントのメールアドレスを伝えて、登録してもらってください。

## できること

- **コード譜と歌詞**: かんたん入力 / テキスト入力。`|[C]----[F]----|` のようなダッシュ記法で、コードだけの行も書けます。
- **メロディ**: 五線に音を入力し、歌詞やコードを付けられます。メロディの画面で再生できます。
- **ドラム**: 9 点のドラム譜。連符とシャッフルに対応しています。
- **タブレットで見る画面**: ページ送り / スクロール / 自動スクロール、移調。フットペダルはキー操作（PageDown・Space など）で使えます。
- **録音から新しい曲**: 音声ファイルから、テンポ・調・コードの下書きを作ります（PC のみ）。
- **鼻歌から下書き**: クリックを聞きながら歌った録音から、メロディの下書きを作ります（PC のみ）。
- 音声はサーバーに送らず、解析はブラウザの中で行います。結果は正確な書き起こしではなく、直す前提の下書きです。
- 編集中の内容は自動で Drive に保存され、同じアカウントの別の端末にも反映されます。別の端末と同じところを同時に変えたときは、「別の端末で更新されたバージョンがあります」とお知らせが出ます。

## 推奨環境

- 編集と音声の解析: PC の Chromium 系ブラウザ（Chrome など）。
- 見る画面: タブレット（Chromebook の Chrome で確認しています。iPad の Safari は未確認です）。

## 開発

```sh
npm install
cargo install wasm-bindgen-cli --version 0.2.130 --locked   # Rust のコアを WebAssembly にする（Rust は rustup で入れる。バージョンは crates/core-wasm/Cargo.toml と同じ）
cp apps/web/.env.example apps/web/.env.local   # Google Drive を使う場合は VITE_GOOGLE_CLIENT_ID を設定（docs/m7-google-setup.md）
npm run dev
```

- リポジトリはモノレポです。Web アプリは [apps/web/](apps/web/)、Windows デスクトップ版は [apps/desktop/](apps/desktop/) にあります。`npm install` と `npm run …` はリポジトリの直下で実行します。
- `npm run dev` と `npm run build` は、最初に Rust のコア（`crates/core-wasm`）を WebAssembly にビルドします。Rust（[rustup](https://rustup.rs/)）が必要です。バージョンは `rust-toolchain.toml` で決まっていて、自動で入ります。Dev Container には入っています。
- Storybook のテストと E2E（Playwright）は、Dev Container の中（または Playwright の Chromium を入れた環境）で実行します。
- 要件と設計のメモは [docs/](docs/) にあります（[docs/requirements.md](docs/requirements.md) から読むのがおすすめです）。開発の約束事は [CLAUDE.md](CLAUDE.md) と [apps/web/CLAUDE.md](apps/web/CLAUDE.md) にあります。

### Windows デスクトップ版（Tauri、試作）

同じフロントエンドを [Tauri 2](https://tauri.app/) で包んで Windows アプリとして起動できます。Windows 上で直接実行します（Rust の MSVC ツールチェーン、Visual Studio Build Tools の C++、WebView2 が必要です）。

```sh
npm run tauri dev            # Vite の開発サーバー（5173）を立ち上げ、アプリのウィンドウで開く
npm run tauri build          # apps/web/dist/ を埋め込んだ exe と NSIS インストーラーを target/release/ に作る
```

いまはフロントエンドを表示するだけで、ネイティブの機能はまだありません。Google Drive への保存はデスクトップ版では未対応です（ログインせず、この端末だけで使えます）。

## ライセンス

MIT（[LICENSE](LICENSE)）。依存ライブラリはそれぞれのライセンスに従います（alphaTab は MPL-2.0、楽譜フォント Bravura は SIL Open Font License 1.1）。

音声解析のコードには、librosa 0.11.0 の実装を移植した部分（ISC ライセンス）が含まれ、FFT には fft.js（MIT）を使っています。表示義務のある著作権表示とライセンス全文は [apps/web/src/lib/analysis/THIRD_PARTY.md](apps/web/src/lib/analysis/THIRD_PARTY.md) にあります。
