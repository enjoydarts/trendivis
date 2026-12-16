# Trendivis D1 読み書き監査と適用手順

2026-12-16 調査。対象は trendivis-production。調査で本番に実行したのはスキーマ・計画の照会、比較用 SELECT と Analytics の参照のみ。Worker の更新、DDL、PRAGMA optimize は未実施。

## 本番の観測

依頼時の24時間は合計 27,990,477,863 読取行。提示された5種類以外にも 562,079,977 行があり、この5種類だけから DB 全体の99%削減は結論できない。

再照会した別の直近24時間の Cloudflare Analytics は同じ DB、成功した SQL に限定し、133,777 実行、27,089,500,894 読取行、2,768,250 書込行。以下は同じ窓の内訳。Analytics の集計にはサンプリングがあり得る。

| 処理        |   実行 |         読取行 | 書込行 | 平均 ms |
| ----------- | -----: | -------------: | -----: | ------: |
| 株価履歴    |  9,509 | 24,563,277,949 |      0 | 366.642 |
| 完了 UPDATE | 20,793 |  2,065,074,079 | 93,096 |  67.199 |
| claim       | 20,595 |    332,868,406 | 41,190 |   5.991 |
| 進捗        |  6,516 |     71,756,496 |      0 |   3.470 |
| 状態更新    |  2,477 |     28,962,133 |  4,954 |   1.061 |
| 分割履歴    |  9,732 |      9,761,196 |      0 |   0.329 |
| バッチ登録  |  2,707 |      5,109,629 |  5,414 |   1.777 |

7種類で読取の99.953%。残り12,691,006行には調査用 SELECT 2,583,161行も含む。

### P0 本番での同一データ比較

081_us_bulk_history.sql は 2026-12-15 09:07:30 UTC 適用済み。sqlite_schema 上でも prices と splits は WITHOUT ROWID、主キーは (anchor,session_date,symbol)。それぞれ insights_us_bulk_history_prices_symbol と insights_us_bulk_history_splits_symbol が (anchor,symbol,session_date) で既に存在。統計テーブル sqlite_stat1 は確認されなかった。重複索引の追加なし。

同じ anchor 2026-12-14 で旧 SELECT と INDEXED BY を指定した SELECT を比較。全列と順序が一致した。時間は各1回の D1 SQL 時間で、平均や SLA ではない。

| 対象      | 返却行 |  読取行 旧 → 新 | 書込行 旧 → 新 |        ms 旧 → 新 |
| --------- | -----: | --------------: | -------------: | ----------------: |
| AAPL 株価 |    251 | 2,583,161 → 252 |          0 → 0 | 831.9818 → 4.6175 |
| AAPL 分割 |      0 |       1,003 → 0 |          0 → 0 |   0.7487 → 0.4140 |
| AAOG 分割 |      1 |       1,003 → 2 |          0 → 0 |   1.5481 → 0.2415 |

両テーブルの EXPLAIN QUERY PLAN は `SEARCH ... USING PRIMARY KEY (anchor=?)` から `SEARCH ... USING INDEX ..._symbol (anchor=? AND symbol=?)` に変化。日付順も索引順で返る。株価は99.9902%削減。日次保存は書込トークン付き D1.batch で先着分だけを確定する。保存後に結果を使わないトークン再取得を削除した。

## 再現ベンチマーク

Node 24 以上（計測時 v26.12.1）、ロックファイルの依存関係、旧版コミット 34d0cb2 のある作業コピーで実行する。

```sh
node scripts/benchmark-d1-us-collection.mjs > /tmp/trendivis-benchmark.json
node scripts/audit-d1-sql.mjs > /tmp/trendivis-d1-audit.json
pnpm test:unit
node --test --test-concurrency=3 --test-timeout=30000 'tests/integration/*.test.ts'
```

旧版と作業ツリーの実際の Store を別々の Miniflare D1/R2 で実行。065・067・077・079・081 を共通にし、新版に088を適用した。各ケース1万銘柄のうち80銘柄を1件ずつ claim、8件ずつ10回バッチ完了し毎回進捗を読む。通常は開始直後と5,000件完了時点、履歴補充は9,920件完了時点から20日分の株価20万件と分割2千件を準備して読み出す。初期化、事前投入、計画照会は処理合計から除外。取得順、履歴、各回の全進捗フィールドを比較し一致を検証する。全銘柄処理、外部API、公開処理を含む実運用全体の再現範囲とは異なる。

| 処理                | SQL回数 旧 → 新 |      読取行 旧 → 新 |  削減率 |  書込行 旧 → 新 | 累計 SQL ms 旧 → 新 |
| ------------------- | --------------: | ------------------: | ------: | --------------: | ------------------: |
| 通常・開始          |       190 → 120 |   8,899,180 → 1,750 | 99.980% |       520 → 500 |          1,484 → 23 |
| 通常・中盤          |       190 → 120 |  8,599,010 → 52,140 | 99.394% |       520 → 500 |          1,470 → 14 |
| 履歴補充・終盤      |       350 → 280 | 24,463,977 → 14,502 | 99.941% |       520 → 502 |          2,084 → 47 |
| 処理合計            |       730 → 520 | 41,962,167 → 68,392 | 99.837% |   1,560 → 1,502 |          5,038 → 84 |
| 別計測・1万件初期化 |         24 → 24 |     40,023 → 30,024 |  24.98% | 30,003 → 40,003 |             25 → 26 |

時間はローカルの応答メタデータの合計で、個々の値にはミリ秒の丸めを含む。JSON には別途 R2 やローカル通信を含む wallMs と SQL ごとの実行計画も出力する。初期化1回を合算すると読取 42,002,190 → 98,416、書込 31,563 → 41,505。新しい部分索引は待機中の銘柄につき初期書込が1行増える。少数の claim だけでジョブを放棄する場合はこの費用を回収できないことがある。

### P1・P2 の内訳と整合性

通常・中盤で計測した内訳。実行計画は上記 JSON の midpoint.plans で追跡できる。

| 処理     |   読取行 旧 → 新 | 書込行 旧 → 新 | SQL ms 旧 → 新 | 旧計画 → 新計画                                                                                                                          |
| -------- | ---------------: | -------------: | -------------: | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 完了     |  7,200,240 → 640 |      320 → 320 |      1,409 → 2 | 各 UPDATE で session 範囲と json_each を再照合 → JSON 起点で (session_date,symbol) の主キー検索、照合済み集合を一度実体化して rowid 更新 |
| 登録     |         730 → 10 |        20 → 20 |          1 → 1 | active と全トークンの件数検証 → 079 の recent_batch_lookup で存在確認                                                                    |
| claim    |  1,197,080 → 560 |      160 → 160 |         49 → 9 | session 全体の探索とソート → 待機部分索引の先頭候補と、既存 claim 索引の期限切れ候補を比較                                               |
| 進捗     | 100,010 → 50,860 |          0 → 0 |          8 → 2 | session LEFT JOIN 集計 → 状態別カバリング索引と完了件数の先頭128件の確認                                                                 |
| 状態更新 |     100,950 → 70 |         20 → 0 |          3 → 0 | 繰り返し件数集計と更新 → 未完了 EXISTS、状態変化時のみ更新                                                                               |

- 065 の主キー、(session_date,status,lease_until,symbol)、067 の履歴、077 の ETF、079 のバッチ索引を確認。088 は queued に限定した (session_date,attempts,symbol,retry_after)。待機中の再試行不可行や期限切れ active が極端に多い場合には追加探索やソートが残る。
- claim は attempts、symbol 順と retry_after 以下、lease_until 未満の条件を維持し、単一 UPDATE RETURNING 内で再確認する。完了は active と token の全件一致が条件。期限後の所有権は従来どおり再 claim で移る。重複銘柄は拒否。失効トークン混入時に一部だけ完了しない。完了・バッチ登録・状態判定は同一トランザクション。先に保存する内容ハッシュ付き R2 オブジェクトは拒否時に未参照で残る可能性がある。
- 凍結名簿の件数が変化しない前提で、完了済みは集計を省略。初期は完了が128件未満なら残数を算出し、以後は待機件数を数える。最終遷移時には完了件数と期待件数を照合する。終盤の状態判定はこのため合計10,072行を読む。中盤の進捗取得にはまだ待機件数に比例する費用がある。可変カウンターの追加入力と再同期は見送った。
- 収集開始時の取得結果を再利用し、Cron は最古の未完了日のみ取得。日米表示では対象市場と必要な進捗に限定し、日本の見出し用に3つの相関集計を省略した。テストは同時完了、再送、混在トークン、期限境界、再試行順、日付の再保存、価格と分割の少量読取を含む。

## P3 全体監査

監査スクリプトは apps/web/src、packages、workers、scripts の本体を対象とし、テスト、ベンチマーク、生成物を除外する。88マイグレーションをメモリ SQLite に適用。375ファイル、619の prepare 呼出箇所のうち527で計画取得。SCAN を含む148、ORDER BY の一時ソート54、相関副問合せ91、書込252、ON CONFLICT DO UPDATE 25、直接ループ内42箇所。重複あり。SCAN には json_each や小さな中間結果、索引走査が含まれる。呼出元のループからの N+1 はこの数に含まれないことがある。

残り92箇所は動的な条件・テーブル名・プレースホルダー生成、計測ラッパー、別スキーマの webhook など。ファイル・行・断片を unresolved に残した。用途別にソースをレビューしたが全バリエーションの実行計画は未取得。静的な件数を本番の実行回数と混同しない。

| 領域                    | 観測と対応                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| J-Quants                | master_entry_refs は1,506,814書込、price_entries は946,630書込。market-jquants-page-store.ts では symbols_indexed とカタログハッシュで再利用。日別参照が必要なので重複とみなして消さない。通常と補充別に1ページ当たりの書込を監視。run の相関集計は1,265,153行と573,441行の読取。見出しの軽量化を適用。TOPIX の同種の集計は監視対象。 |
| 予算、履歴、更新処理    | 予算照会1,184,580行、renewal の中央値1,041,342行。予算の予約判定はキャッシュしない。確定 snapshot のみ事前集計の候補。renewal-observations の期間探索、snapshot-store の一覧、us-free-publish の銘柄走査を確認。履歴の銘柄単位 SELECT は出力行数に限定し、データを二重保存する索引は増やさない。                                      |
| 動的 SQL とバックフィル | historical-jp-replay のリース、market-daily-scans の claim、market-import-store の一括保存、capture witness の条件合成、workbench の ID 列を確認。直近窓で新規索引の効果を裏付ける上位項目なし。再構築スクリプトの snapshot 別集計と日別走査は通常運用から分ける。                                                                    |
| 非公開分析と通知        | v03/batch の part 別相関 COUNT、private-research の日・月集計、private-watchlist-availability の7日分照合、live-alerts の1件ずつの送信権取得が増幅候補。前者は run/part に限定。通知は送信重複を防ぐ条件を維持。定期実行の空振り回数と処理別費用で判断する。                                                                          |

### DB 全体の目標を判定する方法

再照会窓の残り12,691,006行と進捗・状態更新をそのままにし、履歴2種を実返却行数＋実行回数、完了を旧1銘柄当たり8行、claim を7行、登録を1行と仮定すると、読取は115,990,370行相当（99.57%減）。これは同じ件数を処理した場合の試算。異なる期間や未観測の負荷に対する保証ではない。

適用後は [D1 Insights](https://developers.cloudflare.com/d1/observability/find-expensive-queries/) と下記レポートで、同じ時間幅・名簿数・処理銘柄数・補充日数・再試行率の窓を比較する。新旧 SQL が別集計される点に注意。DB 合計、成功・失敗、1銘柄当たり行数、分割/価格の返却行数、書込、所要時間を記録する。P0 99%以上、全体99%以上を判定し、補充終了に起因する自然減を除外する。同条件がない場合は全体の実績を未確定とする。

## P4 計測とアラート

本番構成生成時に Web と market-scan へ Analytics Engine の D1_USAGE（trendivis_d1_usage）を設定する。別運用の watchlist Worker は同じ binding がある場合に計測。未設定時は元の DB を使用する。SQL 文字列や引数を送らず、呼出単位に workload と処理名で集約。追加 D1 書込はゼロ。日次処理 daily.us / daily.scan、履歴補充 backfill.us / backfill.jp、Cron、web を区別する。米国履歴の日付・株価処理を含む呼出全体を補充扱いにするため、混在する呼出の分類は概算。手動 SQL や別のクライアントは Insights で補完する。

- doubles の順は読取行、書込行、SQL ms、実行数、メタデータ欠落数、無料枠控除前 USD。first は同じ SQL の all から先頭を返す。raw / exec / 失敗は取得できないメタデータを欠落扱いとし、失敗 batch は1件として記録する。waitUntil の遅延分は別送する。[送信数上限](https://developers.cloudflare.com/analytics/analytics-engine/limits/) の250ポイント以降や送信障害で欠測し得る。
- 呼出内で同一処理が100万読取または10万書込に達すると d1_usage_alert を Worker ログへ出力。レポートは UTC 日次10億読取・500万書込・連続日で読取2倍のいずれか、または異常な標本重みで終了コード2。閾値は --read-alert / --write-alert / --growth-alert で調整。メール通知は下記の設定を行うと有効になる。
- CLOUDFLARE_ACCOUNT_ID と Analytics 読取可能な CLOUDFLARE_API_TOKEN を環境変数で指定。期間は UTC で開始日を含み終了日を含まない。データ入着後に検証する。未設定・空の期間をゼロ実績として扱わない。

```sh
node scripts/report-d1-usage.mjs --from 2026-12-01 --until 2027-01-01
node scripts/report-d1-usage.mjs --from 2026-12-01 --workload backfill.us
```

[Analytics Engine SQL](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/aggregate-functions/) で標本重みを乗じ、日次と対象期間内の暦月別に集計。[D1 Paid の料金](https://developers.cloudflare.com/d1/platform/pricing/) で100万読取あたり $0.001、100万書込あたり $1。月250億読取・5千万書込の含有枠はアカウント全体で共有する。既定は控除前。--read-allowance と --write-allowance は各月にこの集計へ割り当てる行数。課金サイクル、ほかの DB、ストレージ、Analytics Engine 等の費用を含む請求額とは異なる。

### Resend での管理者メール

Mac ではリポジトリのルートから `./scripts/register-d1-email-secrets.command` を実行できる。対象は enjoydarts/trendivis の production 環境。4件をそろえてから開始し、値は [GitHub CLI](https://cli.github.com/manual/gh_secret_set) の入力欄にのみ貼り付ける。登録は1件ずつ進み、中断後に再実行すると既存の名前はスキップする。最後に名前の存在を検証する。値の正しさや配信可否は別途確認する。

GitHub Actions の production 環境に以下の4件を設定する。API キーとトークンは Secrets に登録する。送信元と通知先は Variables または Secrets に登録でき、両方にある場合は Secrets を優先する。デプロイ時には各 Worker の Secret に渡す。値はリポジトリ、生成される Wrangler 設定、ログに記載しない。

| Secret             | 指定する値                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RESEND_API_KEY     | [Resend](https://resend.com/docs/api-reference/emails/send-email) の送信用 API キー。可能なら送信専用でドメインを限定                                                           |
| D1_ALERT_FROM      | Resend で確認済みの送信ドメインのアドレス。表示名を含めない                                                                                                                     |
| D1_ALERT_TO        | 通知を受ける管理者のメールアドレス1件                                                                                                                                           |
| D1_ANALYTICS_TOKEN | [Cloudflare Account Analytics Read](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/) の専用トークン。market-scan のみに配布。デプロイ用トークンと分離する |

D1_ACCOUNT_ID は設定生成時に既存アカウントから取得する。4件すべて未設定の初回導入では送信しない。部分設定ならデプロイ前にエラーとする。設定済みの通知を停止する場合は、GitHub の値の削除だけでは既存 Worker に設定が残る可能性がある。承認後、両 Worker の通知用 Secret も解除する。

- Web、market-scan で処理別閾値を超えた場合は即時通知。同じ処理・区分・超過種別は正時ごとに1回。SQL 本文やパラメーターはメールに含めず、実測値は d1_usage_alert ログで確認できる。
- 収集有効時の market-scan の既存15分 Cron で Analytics Engine を照会。当日の累計を前日全体と比較し、超過種別ごとに1日1回通知。UTC 00:00（日本時間9時）の回は直前の UTC 日の読取行、書込行、SQL 回数、実行時間、概算料金、上位5処理を送る。データがなければ欠測として通知。取得エラーは別件で1日1回まで通知する。
- 重複は Worker 内の成功記録と [Resend の Idempotency-Key](https://resend.com/docs/dashboard/emails/idempotency-keys) で抑える。通知用の D1 書込はない。失敗時は d1_email_failed を記録し、本体の処理は継続する。再検知時に再送可能だが、永続キューや不達・バウンス検知はない。配信結果は Resend 側でも確認する。
- 反映後は送信先の承認を得てテストし、Resend の配信結果、D1_USAGE の受信、UTC 集計日と実測の整合性を確認する。ローカルテストはモックのみを使う。

## 本番適用と切り戻し

1. **事前承認が必要。** 既存の deploy-production.yml は保留中の全マイグレーションを適用する。Wrangler d1 migrations list で対象を確認する。同梱の087は別件のドル円用。未適用なら承認範囲に含めるか、P0 のみを独立したリリースに分離する。未承認の変更があれば一括適用しない。
2. 先に build と両 Worker の wrangler deploy --dry-run を行う。Analytics Engine の利用可否、過去の Worker バージョン、D1 Time Travel 復旧点、DB 空き容量を確認。sqlite_schema で081の2索引、065の claim、079の recent_batch_lookup、同等の queued 索引が未作成であることを照合する。INDEXED BY は索引がないと失敗する。
3. 収集の少ない時間に088を先行適用。銘柄テーブル全体の一度の走査と queued 分の索引作成があり、他のクエリ待ちが生じ得る。局所計測は1万行中80件待機で10,082読取、81書込、1 ms。本番の件数・時間は異なる。価格履歴の索引構築やデータ再投入は不要。承認後の通常手順は生成済み構成に対して `pnpm --filter @trendivis/web exec wrangler d1 migrations apply DB --remote --config .production/wrangler.production.json`。失敗時は新 Worker を公開しない。
4. [Cloudflare の索引ガイド](https://developers.cloudflare.com/d1/best-practices/use-indexes/) に従い、088後の PRAGMA optimize は統計更新の負荷と他 SQL の計画変化を考慮し、別途承認された低負荷時間に実行する。前後の EXPLAIN QUERY PLAN を比較。P0自体は統計更新に依存しない。
5. 索引・計画確認後、market-scan、Web の順に承認済みバージョンを反映。進捗・完了数、再送、キュー滞留、エラー、メタデータの欠落、Analytics Engine 入着と上記比較を確認する。
6. 異常時は先に両 Worker を旧バージョンに戻す。088は後方互換で残せる。削除が必要なら旧版だけが稼働していることを確認し、別承認の新規マイグレーションで `DROP INDEX IF EXISTS insights_us_universe_queued_claim` を適用する。既存081の索引や履歴は削除しない。適用履歴を手で消さない。再リリース時は索引再作成を先行する。
