# SYNCROOM のブリッジのスパイクの確認（#283、D8-0）

D8 の設計（[syncroom-design.md](../syncroom-design.md) §8）の D8-0。本物の SYNCROOM のブリッジ（`syncroom_vst_bridge2.vst3`）を、確認用のプログラム（`syncroom_spike`）で ICE のエンジンの部品から動かす。アプリの画面にはまだ何も出ない。

## 分担

- Claude が確かめたこと（2026-12-27、この PC、SYNCROOM 2.1.10、出力と入力は「ライン via USB」48 kHz）:
  - ダウンロードした ZIP の `VSTPlugins` にブリッジが入っている（インストーラーは入れない）。
  - `ice-engine --scan` で読める。種類は「エフェクト」（サブカテゴリー `Fx|OnlyRT`）。走査では SYNCROOM は起動しない。
  - 読み込める。コンポーネントとコントローラーは別のクラスだが、今のつなぎで足りた。画面（エディタ）はない。報告する遅れは 0 フレーム。状態は 16 バイトで、2 つ目の実体に入れると同じ値が返る。
  - 読み込むと SYNCROOM2.exe が起動する。最初の起動のときに一度だけ、出力の機器が「もう使えない」になった（SYNCROOM が音の機器を開き直したと思われる）。2 回目は出なかった。
  - 読み込んだあとの最初の処理で 0.4〜0.5 秒止まる（2 回とも）。482 フレーム（2 のべき乗でない）のブロックでも動く。
  - 入力から耳に届くまで（WASAPI 共有、リングを通して出力へ）: 中央値 32.9 ms（32.4〜33.5 ms）、音切れなし。
- ユーザーに確かめてほしいこと: 下の手順。音（ピッという試験の音）が鳴る。SYNCROOM のルームの操作が要る。

## 準備

- ダウンロードした `SYNCROOM-JP-win-x64-2.1.10.zip` を開き、`VSTPlugins\syncroom_vst_bridge2.vst3`（フォルダごと）を `C:\Program Files\Common Files\VST3\` に写す（管理者の許可を求められる）。ICE の「設定 › プラグイン」の標準の探す場所なので、のちの D8 でもそのまま使える。
- リポジトリのフォルダで、確認用のプログラムを作る:

  ```
  cargo build -p ice-engine --release --example syncroom_spike
  ```

- ヘッドホンを使う（スピーカーだと、手順 3 でマイクの音が回り込む）。
- 相手の役に、別の PC かスマホの SYNCROOM（同じルームに入れるもの）があるとよい。なければ手順 2 の「相手に届く」は飛ばす。
- 以下のコマンドの `<bridge>` は `"C:\Program Files\Common Files\VST3\syncroom_vst_bridge2.vst3"`。

## 手順

1. SYNCROOM を起動し、ルームを作るか入る（1 人でもよい）。
2. ピッという音をブリッジに入れる（60 秒）:

   ```
   target\release\examples\syncroom_spike.exe bridge <bridge> 60
   ```

   - 最初に `loaded in … ms, latency … frames; a first block here took … ms, the next … ms` が出る。数字を書く（最初の処理の待ちを、出力に渡す前に済ませられるかを見る）。
   - 2 秒ごとに `slowest block … ms, sent … dB, back … dB` が出る。
   - SYNCROOM の画面の上に「VST」が出ているか（VST モードか）。
   - ヘッドホンに、ピッという音（自分のモニター）が返ってくるか。`back` の値が `-inf` でなくなるか。
   - 相手がいれば、相手にピッという音が届くか。相手が話すか鳴らすと、こちらのヘッドホンに聞こえ、`back` が動くか。
   - 途中で、SYNCROOM の画面で自分のモニター（入力の音量や Main Out など、自分の音を下げられるもの）を下げてみる。ヘッドホンのピッという音だけが消え、相手にはまだ届くか。下げたつまみの名前を書く。
   - `slowest block` がずっと 5 ms を超えていないか（10 ms を超えると音切れのおそれ）。

3. 自分の楽器（既定の入力の 1 チャンネル目）をブリッジに入れる（60 秒）:

   ```
   target\release\examples\syncroom_spike.exe bridge <bridge> 60 --input
   ```

   - 入力が 48 kHz（出力と同じ）でないと止まる。そのときは出た行を書く。
   - 弾くか話すと `sent` が動き、相手に届くか。ヘッドホンでの聞こえ方（遅れが気になるか）。

4. ブリッジを 2 つ同時に読み込む（10 秒）:

   ```
   target\release\examples\syncroom_spike.exe two <bridge>
   ```

   - `bridge 2:` のあとに読み込めたか（`it did not load: …` なら、その行）。
   - SYNCROOM の画面がどうなったか（そのまま / 乱れた / 落ちた）。`back … dB / … dB` の 2 つ目が動くか。

5. 続けて手順 2 をもう一度行う（エンジンを起動し直したときと同じく、ブリッジを閉じてすぐ読み込む）。SYNCROOM がまた VST モードでつながり、ルームに残っているか。
6. 最後に SYNCROOM を閉じる。
7. （任意）入力から耳に届くまでの遅れを、ヘッドホンで聞きながら測る（10 秒）:

   ```
   target\release\examples\syncroom_spike.exe passthrough 10 --hear
   ```

   - 最後の `input to heard: median … ms` を書く。自分の声や楽器の遅れが気になるか。

## うまくいかないとき

- プログラムが何も出さずに終わった、または Windows のエラーの箱が出た: ブリッジが落ちた。手順の番号と、最後に出ていた行を書く。
- 固まった: タスク マネージャーで `syncroom_spike.exe` を終わらせ、手順の番号を書く。
- SYNCROOM が「VST」にならない、ルームから出た: そのときの SYNCROOM の画面の様子を書く。

## 結果の書き方

手順の番号ごとに、出た行（数字）と、見えたこと・聞こえたことを、このファイルの末尾か PR のコメントに書く。結果は docs/ice-decisions.md §6「D8-0」にまとめ、D8-1 の作りに反映する。
