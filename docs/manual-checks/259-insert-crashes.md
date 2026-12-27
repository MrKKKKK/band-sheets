# 実機確認: 落ちるプラグイン・固まるプラグイン（D7-3b, #259）

デスクトップ版で、インサートのプラグインがエンジンを落としたときや音声スレッドで固まったときの仕組み（docs/mix-design.md §3 「D7-3b の落ちたときの仕組みで作ったもの」）を確かめる手順です。落ちる・固まるプラグインは、リポジトリのテスト用プラグイン（ICE Test Gain）を使います。

## 準備

- `npm run tauri build` で作った `target/release/band-sheets.exe` を起動する（ほかに band-sheets.exe が動いていないこと）。
- 同期フォルダの本物の曲を直すので、試し用の曲で行う。音声トラックが 1 本以上ある曲を用意する。
- テスト用プラグインを入れる（PowerShell、リポジトリのフォルダで）:

  ```powershell
  cargo build -p ice-test-clap --release
  $dir = "$env:LOCALAPPDATA\Programs\Common\CLAP"
  New-Item -ItemType Directory -Force $dir | Out-Null
  Copy-Item target\release\ice_test_clap.dll "$dir\ICE Test Gain.clap"
  ```

- 設定 › プラグインで「もう一度探す」を押し、「ICE Test Gain」が「使える」になること。
- 落ちる状態・固まる状態の blob を作る（`<同期フォルダ>` は設定 › 同期・端末のフォルダ。`fault` は 1 = 処理中に落ちる、2 = 処理中に固まる）:

  ```powershell
  function New-FaultState($root, $fault) {
    $b = [byte[]](0x49,0x43,0x45,0x54,1) + [BitConverter]::GetBytes([single]1.0) + [byte[]]($fault)
    $h = (Get-FileHash -InputStream ([IO.MemoryStream]::new($b)) -Algorithm SHA256).Hash.ToLower()
    New-Item -ItemType Directory -Force "$root\blobs" | Out-Null
    [IO.File]::WriteAllBytes("$root\blobs\$h.state", $b)
    "$h.state"
  }
  New-FaultState "<同期フォルダ>" 1   # 落ちる状態の名前が出る
  New-FaultState "<同期フォルダ>" 2   # 固まる状態の名前が出る
  ```

## 手順

1. 落ちるプラグイン:
   - 曲を開いて「MIX」を押し、音声トラックの「＋」から ICE Test Gain を挿す。▶ を押して止める（エンジンを動かす）。
   - テキスト入力で、その `{x_insert: …}` 行の id を新しいもの（例: `fx1` → `fx9`）に変え、終わりに ` | state: <落ちる状態の名前>` を足す（id とプラグインが同じままだと、動いているプラグインはそのまま使われ、state は読み直されない）。
   - 1 秒ほどで状態の行に「ICE Test Gain でエンジンが落ちました」が出て、エンジンが起き直す。続けてもう一度落ち、「ICE Test Gain を止めました（続けてエンジンを落としたため）。「エンジンを再起動」で戻します」が出る（2 回目が起こし直しの途中なら「プラグインなしで起動しました…」）。
   - MIX のチップが ⚠ になり、右の欄の状態が「止めました（エンジンが落ちたため）」。ほかのトラックと譜面のパートはそのまま鳴る。
   - 落ちてから音が戻るまでの時間を見る。D4 で見た「約 2.5 秒つかまれる」より短くなっていれば、`SetErrorMode` が効いている（結果に書く）。
2. 再起動で戻す:
   - 行から `state: …` を消す。設定 › オーディオの「エンジンを再起動」を押す。状態の行の知らせが消え、チップが「動作中」に戻る。
3. 固まるプラグイン:
   - 同じ行の id をまた新しいもの（例: `fx10`）に変え、` | state: <固まる状態の名前>` を足す。
   - 音が止まり、1 秒ほどで状態の行に「ICE Test Gain でエンジンが落ちました」が出て、エンジンが起き直す（デスクトップが止めた。理由は `engine_status` の `lastExit` に「音の処理が止まったため止めました」）。2 回目で、1 と同じく止める知らせが出る。
   - アプリの画面はその間も固まらない。
4. 片付け:
   - 行から `state: …` を消して「エンジンを再起動」を押す。
   - 要らなければ `%LOCALAPPDATA%\Programs\Common\CLAP\ICE Test Gain.clap` を消し、設定 › プラグインで「もう一度探す」を押す。`blobs/` に作った 2 つの `.state` も消してよい。

## 結果

- 確認日: 2026-12-27
- 落ちてから音が戻るまで: 1〜2 秒程度で即座に復帰（以前 D4 の約 2.5 秒より短い）
- 気づいたこと: 手順 1（落ちるプラグインで自動再起動→2 回目で安全停止）、手順 2（`state:` 削除＋再起動で「動作中」に復帰）、手順 3（固まるプラグインで音声停止→自動再起動→2 回目で `ICE Test Gain` のみ停止し他トラックのプラグインは動作中のまま・UI 固まらず）すべて OK。なお、id 変更と `state:` 追記を 1 秒以上あけて行うと先に `state:` なしで読み込まれてしまう点だけ手順実施時に注意が必要だった。
