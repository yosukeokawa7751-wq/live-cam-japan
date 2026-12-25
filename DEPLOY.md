# 無料で公開する（GitHub Pages ＋ ビルド時生成）

クライアントにAPIキーを置かず、**GitHub Actions がビルド時にカメラ一覧（静的JSON）を生成 → GitHub Pages で配信**します。
これにより **キー露出なし・訪問者ごとのAPIクォータ消費ゼロ**で、完全無料で公開できます。

## 仕組み
- 訪問者は `data/catalog.json`（YouTube/Windy・ビルド時生成）と `data/cameras.json`（河川カメラ等）・`data/public.json`（道路・灯台・火山など）を読むだけ。APIキー不要。
- ライブ映像（YouTube/Windy埋め込み）は訪問者のブラウザで再生。
- APIキーは **GitHub の Secret** にのみ保存（CIのビルド時だけ使用、クライアントに出ない）。
- カメラ一覧は **8時間ごと**に自動再生成（`/.github/workflows/deploy.yml` の cron）。
  - 全国の河川カメラ（川の防災情報・鍵不要）も同じビルドで `tools/fetch-river.mjs` が取り直し、停止中（提供元の代替画像）を判定する。失敗時はリポジトリの取得済み `data/cameras.json` をそのまま配信。画像の全件確認（約1.1万回）は約1日に1回だけで、間のビルドは公開中のデータの判定を引き継ぎ、停止中だった分（約700件）だけを確認する。
  - 道路・灯台・火山・国立公園などの公共カメラ（鍵不要・約700件）も `tools/fetch-public.mjs` が毎回確認する（1分弱）。確認できなかったカメラは前回の判定を引き継ぎ、半分以上が確認できなければ取得済みの `data/public.json` をそのまま配信。

## 定期実行の自動停止に注意（重要）
- GitHub は **公開リポジトリに60日間動きが無いと定期実行（cron）を自動停止**します（2026-10-16 に実際に停止し、13日間「ライブ中」情報が古いままになった）。
- 対策としてワークフローの `keepalive` ジョブが、最終コミットから30日を超えたら空コミットを1つ積みます（このコミットで追加のビルドは走らない）。
- 動作確認: Actions → Run workflow で `keepalive` にチェックを入れて実行すると、空コミットだけを即時に作る（ビルドはしない）。
- それでも止まった場合: Actions タブで当該ワークフローを **Enable workflow**（または `gh workflow enable "Build catalog & Deploy to Pages"`）→ 手動実行。
- 画面側にも保険があり、YouTubeのライブ確認が24時間以上古いと警告バナーを出し、バッジを「要確認」に下げます。

## 手順

### 1. リポジトリを作る
- GitHub で **新しいリポジトリ**を作成（**Public** 推奨：Actions/Pages が無料・無制限）。
- この `live-cam-japan/` フォルダの中身を、そのリポジトリの**ルート**として push する。
  - `config.local.js` は `.gitignore` 済み → **鍵はリポジトリに上がりません**（確認推奨）。

### 2. APIキーを Secret に登録
リポジトリ **Settings → Secrets and variables → Actions → New repository secret** で2つ登録:
| Name | 値 |
|---|---|
| `YOUTUBE_API_KEY` | あなたの YouTube Data API v3 キー |
| `WINDY_API_KEY` | あなたの Windy Webcams キー |

### 3. Pages を有効化
リポジトリ **Settings → Pages → Build and deployment → Source: `GitHub Actions`** を選択。

### 4. 公開（ビルド実行）
- **Actions** タブ → 「Build catalog & Deploy to Pages」→ **Run workflow**（手動実行）。
- もしくは main に push すると自動実行。
- 完了後の公開URL: `https://<ユーザー名>.github.io/<リポジトリ名>/`
- 以後 **8時間ごと**に自動更新。

## クォータ調整
- 既定: 再生リスト571本（2ページ目を見るのは1日1回）＋未登録チャンネル100件＋検索16語 ≈ 2,800〜3,300ユニット/回 × 8時間ごと(3回/日) ≈ **1日8,900ユニット**の見積もり（YouTube無料枠1万/日内・余裕は小さい）。実際の使用量はビルドのログの「使用 約◯ユニット」で確認できる。
- 検索語は80語（種類別＋都道府県別）を16語ずつ順番に使い、約2日で一巡する。見つけた配信は次から毎回確認するので、検索の番が来なくても消えない。
- 発掘作業（新規チャンネル探し）も同じ鍵の枠を使うため、デプロイと同じ日に大量に行うと枠が尽きる（2026-08に実例）。枯渇時は前回の公開カタログで欠けを補って配信を続ける（Windyが落ちたときも同様）。
- 前回公開していた配信のIDも毎回確認の候補に入れる（約28ユニット）。新着100件から押し出された長時間配信を取りこぼさないため。
- 更新を**速く**したい → `deploy.yml` の cron を短く＋`tools/build-catalog.mjs` の `SEARCH_QUERIES` を減らす。
- カメラを**増やしたい** → `SEARCH_QUERIES` / `PLAYLISTS` を追加（その分クォータ消費増）。
- Windy はプレイリスト/検索と別枠。無料枠の上限に注意（必要なら cron を延ばす）。

## セキュリティ / 法務
- **キーはCIのSecretのみ**＝公開サイトのHTML/JSには一切含まれません（クライアント露出なし）。
- そのためキーのリファラ/IP制限は必須ではありませんが、YouTubeキーは「YouTube Data API v3」限定のままを推奨。
- 帰属表示（Windy / YouTube / OpenStreetMap）は地図クレジットに表示済み。各カメラの利用規約は提供元に従ってください。

## ローカル開発との関係
- ローカル（`config.local.js` に鍵あり）では従来どおり**ライブAPI**で動作（`catalog.json` は使わない）。鍵なしのローカルでは公開中の `catalog.json` を読む。
- 公開サイト（鍵なし）では**自動的に `catalog.json`** を読む。コードは同じ、鍵の有無で切り替わります。
