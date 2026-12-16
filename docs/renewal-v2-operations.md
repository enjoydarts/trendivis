# リニューアル v2 の導入と運用

## 設定

| 対象               | 設定                   | 既定値 | 有効時                                                        |
| ------------------ | ---------------------- | ------ | ------------------------------------------------------------- |
| Web Worker         | `RENEWAL_HOME=enabled` | 無効   | 日米の朝刊、変化一覧、振り返り、新ナビに切り替える            |
| Market scan Worker | `RENEWAL_JOBS=enabled` | 無効   | 既存の5分間隔の履歴 cron で朝刊の生成と観察の満期確認を進める |
| Web Worker         | `RENEWAL_NEWS=enabled` | 無効   | 所有者が用意した JSON の関連記事を保存し、銘柄詳細に表示する  |

既存の `INSIGHTS_MODE`、パスキー、D1、非公開R2の設定を使う。朝刊生成にプロバイダーのリクエスト枠は不要。ニュースは [Sifto連携契約](/docs/renewal-sifto-contract.md) を参照。モデル比較は合成データで実演できる。日次まとめはアプリ内プレビューから見られる。外部配信と実モデル実験は有効化する環境変数を設けていない。

GitHub Actions の本番構成では朝刊生成と新ホームを有効にする。切り戻すときは GitHub の `production` 環境変数 `TRENDIVIS_RENEWAL_JOBS_ENABLED` と `TRENDIVIS_RENEWAL_HOME_ENABLED` に `false` を設定し、本番ワークフローを再実行する。手動ニュース取込は `TRENDIVIS_RENEWAL_NEWS_ENABLED=true` で有効になる。

## 合成データで確認

依存関係を用意し、インストール済み Chrome があれば次を実行する。E2E は使い捨ての D1・R2 を作り、ローカルの `http://127.0.0.1:4321/today` を開く。

```sh
pnpm install --frozen-lockfile
PLAYWRIGHT_CHANNEL=chrome pnpm exec playwright test --config playwright.renewal.config.ts
```

手動で使う場合は、使い捨ての Wrangler ディレクトリにマイグレーションを適用してからローカルの Web Worker を起動し、変数 `INSIGHTS_MODE=demo` と `RENEWAL_HOME=enabled` を設定する。今日の実例から「チャートで確認」「5取引日後に振り返る」を選ぶ。詳細で「合成データで期限後を試す」を押すと、5営業日待たず結果を確認できる。ホームの結果から再度開き、対象の期限だけを確認済みにする。実験の表示は `/review?tab=models`。

## 画面変更の確認

朝刊の E2E はデスクトップ、タブレット、スマートフォンで確認する。幅360pxでは、下部ナビゲーションより上に最初の操作が見えること、「データ状況」から折りたたまれていない市場内訳へ移動できること、更新日時が市場カードに重ならないことを確認する。スクリーンショットは `test-results/renewal/` に出力される。

画面内の情報は、朝刊、変化一覧、チャート、設定フォームなどのまとまりに共通の `.panel` を使う。カード内の一覧は区切り線で行を分ける。ライトとダークの両方で、カードの枠と本文が背景から判別できることを確認する。

ログイン後の市場データ、接続、AI設定、パスキーの画面は、テスト用のパスキーとデータを使って確認する。ニュース取込と、朝刊の初回生成を待っている本番相当の表示もこのテスト環境で確認する。

```sh
PLAYWRIGHT_CHANNEL=chrome pnpm test:e2e:auth
```

## 既存環境からの導入

1. 既存のD1とR2のバックアップを取り、復元できることを別環境で確認する。保存銘柄・メモ、分析履歴、費用台帳、通知設定の件数を控える。
2. 使い捨てのローカル状態または承認済み環境で migration 083〜086 を適用する。既存のマイグレーションは変更しない。083 は既存の保存時点と確認版を参照して事象の初期境界を保存する。
3. market scan Worker の `RENEWAL_JOBS` を有効にする。両市場の確定済みスナップショットが対象になる。直近32暦日の保存版から順に処理する。週末や休場で実営業日数は変わる。
4. `/market-data` の「朝刊の生成状況」で市場別の対象日、進捗、再試行待ちを確認する。完成版が得られたら `RENEWAL_HOME` を有効にする。
5. 控えた件数と旧画面のチャートを照合する。外部送信は個別に承認されるまで無効とする。

## 再処理・確認

ローカルから既存の完成版を検査し、チェックポイントから再開できる。 `--persist` は Wrangler が使うローカルの v3 状態ディレクトリを指定する。

```sh
node scripts/rebuild-renewal.mjs --persist /path/to/local/state/v3 --market JP --from 2026-11-01 --to 2026-12-16 --dry-run
node scripts/rebuild-renewal.mjs --persist /path/to/local/state/v3 --market JP --from 2026-11-01 --to 2026-12-16 --chunks 24
node scripts/rebuild-renewal.mjs --persist /path/to/local/state/v3 --market JP --verify
```

`--failed-only` はエラーで止まった処理を対象にする。公開済みの版は再実行で作り直さない。足りない日足のためにプロバイダーから再取得する処理はない。D1の件数が合わない場合は生成状態を保持し、公開済みの直近版を使う。Workerログの `Renewal recovery failed` と `renewal_editions` の待機・進捗を確認する。

D1バッチはチャンクの証拠・銘柄のカバレッジと再開点を一緒に更新する。R2の既存確定スナップショットはチェックサム検査を通したチャンク単位で読む。 [Cloudflare D1 バッチ](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch)

## 停止と切り戻し

1. `RENEWAL_NEWS` と `RENEWAL_JOBS` を無効にする。実行中のCronが終了して、生成のカーソルが止まったことを確認する。
2. `RENEWAL_HOME` を無効にする。旧ホームの表示と従来の市場データ導線を確認する。
3. データの照合を行う。追加テーブルや観察結果は保持する。バックアップからの復元は、別環境でD1とR2の参照が一致することを確認してから判断する。

## 最初の10取引日の確認項目

日別に、30秒で把握できた変化か変化のなかった範囲、実際に根拠を開いた項目、不要だった項目、読んだ満期結果、次も追いたい問いを記録する。満期がない日は満期の集計から外す。外部解析サービスは使わない。
