# #162 受け取りファイルの検証（Web 版が作ったファイルを、デスクトップ側から書き直す）

## 確かめたいこと

Web 版（`drive.file`）が `band-sheets/sync/` に作ったファイルを、パソコン版 Google ドライブが同期しているフォルダ（`G:\マイドライブ\band-sheets\sync\`）の側から書き直したあと、次の 4 つが保たれるか。

1. Drive のファイル ID が変わらない。
2. `appProperties`（`songId` / `kind` / `device`）が残る。
3. 中身が新しくなっている（Web 版がそのまま読める）。
4. `appProperties` で検索して見つかる。同じ名前の別のファイル（「mailbox-probe (1).bin」など）ができていない。

書き直し方は 2 通り試す。1 回目は一時ファイルに書いてから置き換える（コアのやり方）。2 回目はそのまま上書きする。

## 役割

- **Antigravity**: Chrome で検証ページを操作し、結果を報告する。
- **Claude**: Windows の手元で、同期フォルダのファイルを書き直す。

やり取りは PR のコメントで行う（[README.md](README.md) の「連絡のしかた」）。

## 前提

- ブランチ `chore/162-mailbox-probe`。開発サーバー（`npm run dev`、http://localhost:5173 ）が動いていること。動いていなければユーザーが起動する（Claude は 5173 のサーバーを起動・停止しない）。
- Google へのログインはユーザー本人が行う。トークンやメールアドレスは報告に書かない。

## 手順

1. http://localhost:5173/probe/drive-file.html を開く。「1. ログイン」で役割を「オーナー」にし、「Google でログイン（drive.file）」を押す（ユーザーがログインする）。
   - 期待: 「OK [owner] signin」が出る。
2. 「5. 受け取りファイル」の「band-sheets/sync に受け取りファイルを作る」を押す。
   - 期待: 「OK mailbox create」。受け取りファイル ID の欄に ID が入る。
3. 「受け取りファイルを読む」を押す（0 回目の記録）。
   - 期待: `mailbox meta` に `appProperties` が 3 つあり、`mailbox content` が `web 1 …` で、`mailbox found by appProperties` が OK。
4. PR に `[→Claude]` で、ファイル ID と 3 の結果（「結果をコピー」の中身）を書く。Claude が同期フォルダの側から 1 回目の書き直し（一時ファイルから置き換え）をして、`[→Antigravity]` で知らせる。
5. 知らせが来たら「受け取りファイルを読む」を押す（1 回目の記録）。
   - 期待: ID が同じ、`appProperties` が残っている、`mailbox content` が `desktop 1 …`、検索で見つかる、`files named like it in sync/` が 1 件だけ。
   - 中身がまだ `web 1` のときは、パソコン版 Google ドライブのアップロードが終わっていない。1〜2 分待ってもう一度押す。
6. PR に `[→Claude]` で 5 の結果を書く。Claude が 2 回目の書き直し（そのまま上書き）をして知らせる。
7. 「受け取りファイルを読む」を押し（2 回目の記録）、5 と同じことを確かめる（中身は `desktop 2 …`）。
8. 最後に「結果をコピー」を押し、全体を PR に `[→Claude]` で報告する（合否と、各回の `mailbox meta` / `mailbox content` / 検索の結果）。

## 結果（2026-12-06、Antigravity と Claude で実施）

全項目 OK。パソコン版 Google ドライブの同期フォルダ側から、Web 版が作ったファイルを書き直しても、Web 版はそのファイルを自分が作ったファイルとして読み続けられる。

| 確認項目                             | 0 回目（Web 版が作った） | 1 回目（一時ファイルから置き換え） | 2 回目（そのまま上書き） |
| ------------------------------------ | ------------------------ | ---------------------------------- | ------------------------ |
| Drive のファイル ID                  | （作成時の ID）          | 同じ（version 2 → 5）              | 同じ（version 7）        |
| `appProperties`（3 つ）              | あり                     | 3 つとも残った                     | 3 つとも残った           |
| 中身（Web 版で読める）               | `web 1 …`                | `desktop 1 …`                      | `desktop 2 …`            |
| `appProperties` での検索・同名の重複 | 見つかる・1 件           | 見つかる・1 件                     | 見つかる・1 件           |

- 書き直しから Web 版で新しい中身が読めるまでは、数秒〜数十秒（パソコン版 Google ドライブのアップロード待ち）。
- 検証で作った `band-sheets/sync/mailbox-probe.bin` は残っている（消してよい）。
