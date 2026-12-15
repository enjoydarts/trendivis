# Self-hosting Trendivis

Trendivis runs as a single-owner SvelteKit application on Cloudflare Workers. Private pages use market data collected from configured providers and saved in private storage. Synthetic data is limited to local preview and fixture workflows. Review your provider's terms before using or sharing imported data. [Provider guide](../packages/providers/README.md)

## Local installation with passkeys

Use Node.js 24 or later, pnpm 10.34.9, and a browser with a WebAuthn authenticator. Generate a fresh setup key with `openssl rand -hex 32`. If you plan to use **Data connections**, also generate a vault key with `openssl rand -base64 32`. Save the values in `apps/web/.dev.vars`, which Git ignores.

```dotenv
AUTH_ORIGIN=http://localhost:5173
AUTH_SETUP_KEY=<your generated setup key>
MARKET_DATA_VAULT_KEY=<your generated vault key>
```

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev --port 5173 --strictPort
```

Open [http://localhost:5173](http://localhost:5173). The host and port must match `AUTH_ORIGIN` exactly. Enter the setup key on the first visit and register a passkey. In **Passkeys**, add a second credential on a separate authenticator before relying on the installation. After setup, you can remove `AUTH_SETUP_KEY` from `.dev.vars` and restart the server.

## Deploy Trendivis on a push to main

The [GitHub Actions workflow](../.github/workflows/deploy-production.yml) verifies changes on `main`, then applies migrations and deploys the web and market collection Workers to Cloudflare. It waits for `https://app.trendivis.com/login` to respond over HTTPS. Keep the GitHub `production` environment restricted to the `main` branch. The workflow renders its configuration with [the production configuration script](../scripts/cloudflare-production-config.mjs).

Set `CLOUDFLARE_ACCOUNT_ID` and `TRENDIVIS_D1_DATABASE_ID` as `production` environment variables. Add `CLOUDFLARE_API_TOKEN` as an environment secret. The deployment token needs Workers Scripts Write, D1 Write, Queues Write and Workers R2 Storage Read for the target account, plus Zone Read and Workers Routes Write for `trendivis.com`. The target D1 database is `trendivis-production` and the private R2 bucket is `trendivis-production-history`. The renderer uses the collection queue names from the local Wrangler config with the `-production` suffix. Create those resources before starting the workflow. [GitHub Actions on Cloudflare](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/) · [Worker permissions](https://developers.cloudflare.com/workers/authorization/workers/)

For the first release, generate and save a fresh owner setup key and vault key locally using the commands above. Add them as `AUTH_SETUP_KEY` and `MARKET_DATA_VAULT_KEY` environment secrets in GitHub. The workflow sends the owner setup key only to the web Worker and the vault key to both Workers. Visit the site, register the owner and backup passkeys, then remove `AUTH_SETUP_KEY` from GitHub and the web Worker. Keep a secure backup of the vault key. Subsequent deployments retain Cloudflare secrets when the workflow omits them. A rotated vault key requires re-entering the provider credentials.

The first release can boot with no provider data. Use the authenticated settings to enter the J-Quants and EODHD keys and request budgets. When ready to start automatic collection, set `TRENDIVIS_COLLECTION_ENABLED=true` in the GitHub `production` environment and rerun the workflow on `main`. This activates the paid Worker’s scheduled JP and US collection and the configured backfill lanes. The app does not copy local fixture data, passkeys, or provider keys into production.

## Private hosted Worker

Choose an HTTPS hostname you control in Cloudflare. In your Cloudflare account, create a D1 database and a private R2 bucket for this installation. Keep the bucket's public access disabled. Use separate resources, secrets, and passkeys for other installations.

Copy [the local Wrangler configuration](../apps/web/wrangler.jsonc) to `apps/web/wrangler.self-hosting.jsonc` and adjust the copy for your Cloudflare resources. Leave the checked-in configuration available for local fixtures.

- Set `name` to the Worker name for this installation. Keep `workers_dev` and `preview_urls` disabled when using a custom domain. Add a custom domain route such as `"routes": [{ "pattern": "trendivis.example.com", "custom_domain": true }]`.
- Keep the `ASSETS` binding, Worker entry path, compatibility date, and SvelteKit asset directory from the local configuration.
- Set `vars.AUTH_ORIGIN` to the exact HTTPS origin, such as `https://trendivis.example.com`. Omit the trailing slash and any path. Set `vars.INSIGHTS_MODE` to `private`. Leave `FIXTURE_MODE` unset or disabled in hosted installations so fixture-only endpoints remain unavailable.
- Under `d1_databases`, keep binding `DB` and `migrations_dir` set to `../../migrations`. Replace `database_name` and `database_id` with the values from your account.
- Under `r2_buckets`, keep binding `HISTORY` and set `bucket_name` to the private bucket. Remove the local-only `remote: false` entries from the D1 and R2 bindings in this copy.
- Remove the `queues` section for a deployment without daily collection replay. To enable replay, configure the producer for your installation’s daily scan queue.

[Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)

Generate a fresh `AUTH_SETUP_KEY` for the hosted installation. If you want to import from providers, generate a distinct `MARKET_DATA_VAULT_KEY`. Put the values in the ignored file `apps/web/.env.self-hosting` for the initial deployment. Use the `AUTH_SETUP_KEY` and `MARKET_DATA_VAULT_KEY` names shown above, and leave `AUTH_ORIGIN` in Wrangler's `vars`.

After signing in to Wrangler with the account that owns these resources, run the following from the repository root. The migration and deployment commands target the Cloudflare resources in `wrangler.self-hosting.jsonc`.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @trendivis/web exec wrangler d1 migrations apply DB --remote --config wrangler.self-hosting.jsonc
pnpm --filter @trendivis/web exec wrangler deploy --config wrangler.self-hosting.jsonc --secrets-file .env.self-hosting
```

Visit the exact configured origin, enter the setup key, and register the owner and a backup passkey. Remove `AUTH_SETUP_KEY` from the Worker secrets once setup is complete. A later code deployment preserves existing Worker secrets, so use the Cloudflare dashboard or Wrangler secret deletion to remove the bootstrap key. After storing the vault key securely, remove the temporary secrets file. [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/) · [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)

## Import prices from CSV

Sign in and open **Market data → Import CSV**. Use a UTF-8 file of at most 1 MiB with the columns `symbol,date,open,high,low,close`. You can add `volume` and `adjusted_close`. Give dates in `YYYY-MM-DD` and list completed trading sessions in ascending order for each symbol. The importer validates them against the bundled Japanese or US exchange calendar. Each file can contain up to 2,000 rows, 16 symbols, and 366 rows per symbol.

Select the market, exchange and asset type for the file. Declare whether all OHLC values are raw, split-adjusted, or total-return-adjusted. If you supply a separate adjusted close, use raw OHLC and declare the adjustment for that column. If you supply volumes, declare whether they are raw or split-adjusted. Leave optional cells blank when a value is unavailable.

The preview shows the date range, declared price bases, a sample, and counts for new, unchanged and corrected rows. Confirm storage within 30 minutes using the same file. Approving corrections updates the displayed history and retains previous observations. Importing unchanged values preserves the dates when they first became available. Choose **Owner CSV** in Market data to search the saved series and open a chart. CSV imports use no provider requests and are available for private charting. Scheduled analyses and provider benchmarks use provider observations.

## Exercise the scheduled scan locally

Apply local D1 migrations, sign in to the local app, and add a symbol for each market under **Market data → Watchlist**. Start the separate scheduled Worker in a second terminal:

```sh
pnpm --filter @trendivis/web exec wrangler dev --local \
  --config wrangler.market-scan.jsonc --test-scheduled --var MARKET_SCAN_MODE:fixture
curl --fail --silent http://localhost:8787/cdn-cgi/local/scheduled
```

Run the curl command in a third terminal while that Worker is running. Refresh the watchlist to see synthetic scan jobs. This mode exercises Cron, Queues, and D1 checkpoints with synthetic pages. It uses no provider credentials and writes no price records. The checked-in Worker configuration defaults to a disabled schedule handler. [Local Cron testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

For a private installation with confirmed EODHD API access, first save the EODHD limits under **Market data → Request budgets**. The separate scan Worker can then be enabled by setting `MARKET_SCAN_MODE` to `eodhd`. Give it the same private `DB` and `HISTORY` bindings and `MARKET_DATA_VAULT_KEY` as the web app, plus Queue producer and consumer bindings. The scheduled Worker uses the limits saved in D1. Each symbol uses up to two EODHD requests. Temporarily exhausted jobs wait for the relevant UTC reset and resume at their current symbol. A saved limit of zero stops provider requests.

Use `jquants` for whole-market Japanese collection or `live` for both providers. Save separate J-Quants limits and a provider key before enabling Japan. The Worker checks for an eligible Japanese trading session at 08:00 UTC (17:00 JST) and during its ten-minute recovery trigger. The existing 16:00 UTC trigger still plans the latest ready sessions. The Worker freezes the enabled US watchlist and collects Japan's dated master before its price pages. D1 checkpoints each J-Quants cursor and R2 holds the immutable pages. Charts and analysis input use the scan's prices once both phases finish and all pages are indexed. A price becomes available to point-in-time analysis when the scan completes, subject to the exchange's post-close observation window. Turn the mode back to `disabled` to pause automatic acquisition. On restart, already scheduled work can resume. Use the manual date range to backfill sessions that passed before a job was created.

Wrangler's local development Worker requires an explicit request to its scheduled test endpoint. With the market Worker running on port 8787 and `--test-scheduled` enabled, run `node scripts/poll-local-jp-daily.mjs` from the repository root to check the Japanese daily job immediately and at each ten-minute clock boundary while the process runs. Pass `--include-us` to also dispatch the US closing-price collection or `--once` for a single cycle. [Local Cron testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

In `INSIGHTS_EODHD_MODE=bulk`, the US stock and ETF job becomes eligible 30 minutes after the exchange close, using the trading calendar for early closes and daylight saving time. The same bulk feeds provide daily prices and splits for supported US stock and ETF listings. If the quote count in either asset class is below 99% of the prior quoted listings that still appear in the current roster, the early feed is retried during the first three hours after the close. The job then saves the nonempty exact-date feed and tracks any remaining missing prices. ETFs are available under **Market data → US ETFs**. Market snapshots and screeners use the common stock subset.

When production collection is enabled, a fresh US archive starts with up to one year of bulk prices and splits for the same stock and ETF roster. Self-hosted installations can opt in with `INSIGHTS_US_BULK_HISTORY_MODE=enabled` on the market scan Worker. Each trading date uses two whole-exchange requests. EODHD accounts for each as 100 calls, so about 250 trading dates use about 50,000 call units before roster checks, retries, and other scheduled work. The job checkpoints days in D1 before building the per-symbol histories used by charts in R2. Its budget checks use the provider's ordinary daily allowance and the limits saved in Trendivis. Ongoing post-close bulk collection then adds new sessions. [EODHD Bulk API](https://eodhd.com/financial-apis/bulk-api-eod-splits-dividends)

The separate EODHD daily scan requests the S&P 500 benchmark in the same post-close cycle and retries an unpublished observation the following US morning. If the stock snapshot is already public inside the private workspace, a matching benchmark observation creates a new snapshot revision for the same trading date and preserves the original revision. Stock and ETF data continue to be collected while the benchmark is pending.

### D1 and R2 layout for daily collection

For an existing installation, pause JP collection while applying migrations `079` and `080` and updating the Workers. The new schema requires the updated JP writer. Keep the web and collection Workers on the same D1 database and private R2 bucket. Back up both storage bindings because D1 stores references to objects in R2.

For new US captures, D1 holds the frozen roster, job progress, and R2 references. Recent chart rows for a completion batch are stored together in R2 and read in groups during stock snapshot publication. Per-symbol R2 checkpoints keep the overlapping histories and split events used for long-range stock and ETF charts. New checkpoints are compressed. Readers also support older uncompressed objects and historic rows with recent chart data still in D1.

For new JP captures, D1 stores each distinct dated instrument payload once and links each snapshot to the exact instrument version observed on that date. Raw source pages remain in R2. The reader includes earlier snapshots, and applying the migrations preserves their data. No provider fetch is required to apply either migration.

In the local December 14, 2026 US capture, 11,034 listing rows contained 52,945,769 bytes of recent chart JSON in D1. A SQLite replay of this date used 69.0 MB with the old representation and 7.6 MB with the new representation, including the roster, manifests and indexes. The chart payload moves to R2. A sample of 221 saved per-symbol checkpoints shrank from 5,016,076 to 892,639 bytes with gzip. The sample decoded to the same JSON, with a local p95 of 0.39 ms for decompression and parsing after the bytes were available. This measurement excludes Cloudflare network latency. The stock snapshot job now reads recent batches from R2. Individual chart history still uses per-symbol checkpoints, and browsing the published snapshot uses its existing read path.

Replaying 44,582 master rows from ten local JP sessions into the old and new SQLite schemas used 21.2 MB and 10.8 MB respectively, including their indexes. This compares storage for new rows. Historical rows remain in their original format, and the D1 roster and observation indexes still grow as new dates are retained.

### Backfill US ETF history on existing local installations

Migration `078` adds a separate resumable ETF backfill. It freezes the ETF roster for an eligible US session, fetches up to one calendar year of daily bars and split events for each ETF, and stores each verified raw response in the private `HISTORY` bucket. Completed ETFs are retained across retries. The next normal bulk daily capture merges its latest bars with that seed, so chart history continues beyond the initial year. Split events are kept alongside bars so adjusted history can be reconstructed consistently.

This uses the EODHD connection and request budget already configured for the private installation; it does not require buying additional credits. The worker checks the saved daily/monthly budget and EODHD's reported daily usage, and leaves purchased extra credits out of its automatic headroom calculation. Each backfill invocation is bounded to at most 44 EODHD requests (including the roster and usage checks), handling up to 20 ETFs on the first pass and 21 per pass afterward. If the configured limit or remaining provider quota is too small, the job waits and resumes later. Confirm that the EODHD account can return historical EOD prices and split history for the listed ETF exchanges before starting a live capture.

1. Apply migration `078` to the same D1 database used by the app and market scan Worker. The normal migration steps above apply it automatically when it is pending.
2. In the app, save the EODHD API key under **Market data → Data connections** and set its existing limits under **Market data → Request budgets**. Leave enough ordinary daily and monthly headroom for the bounded backfill as well as your other EODHD jobs.
3. For this local capture, set `INSIGHTS_MODE=private` and `INSIGHTS_EODHD_MODE=bulk` on the local app and market scan Worker. Keep their local `DB`, `HISTORY`, and `MARKET_DATA_VAULT_KEY` aligned.
4. Run the initial historical backfill locally. Start the market scan Worker with its scheduled test endpoint enabled, then run the helper from the repository root:

   ```sh
   pnpm --filter @trendivis/web exec wrangler dev --local \
     --config wrangler.market-scan.jsonc --test-scheduled \
     --var INSIGHTS_MODE:private --var INSIGHTS_EODHD_MODE:bulk
   ```

   In another terminal, run:

   ```sh
   node scripts/backfill-local-us-etfs.mjs
   ```

The helper polls the local `7 16 * * *` trigger, prints the latest job counts, and exits when the job completes or reaches a terminal failure. It makes live EODHD requests using the local app's saved key and budget, so use it only when you intend to perform the capture. It does not clear local D1/R2 state. Re-running it resumes the same incomplete anchor and skips each already completed ETF. This helper is for the initial local history capture. Hosted installations continue to use their existing daily bulk collection for ongoing ETF accumulation.

If the job pauses, first inspect its status and the per-symbol error codes. For local state, from the repository root run:

```sh
pnpm --filter @trendivis/web exec wrangler d1 execute DB --local \
  --config wrangler.market-scan.jsonc --command "SELECT j.session_date,j.status,j.expected_count,SUM(s.status='complete') AS complete,SUM(s.status='failed') AS failed FROM insights_us_etf_backfill_jobs j LEFT JOIN insights_us_etf_backfill_symbols s ON s.session_date=j.session_date GROUP BY j.session_date ORDER BY j.session_date DESC LIMIT 1; SELECT symbol,security_id,status,attempts,last_error_code,retry_after FROM insights_us_etf_backfill_symbols WHERE session_date=(SELECT MAX(session_date) FROM insights_us_etf_backfill_jobs) AND status!='complete' ORDER BY status,symbol;"
```

A `blocked` pause usually means the key, connection, account access, or saved budget needs attention. Provider-wide throttling and service errors pause queued work for 15 minutes before retry. Individual failures are retried with backoff and become terminal after four attempts. If the job is terminally failed, correct the underlying issue, then explicitly requeue its failed symbols and reopen the same local job (replace the date below with the session reported by the query):

```sh
pnpm --filter @trendivis/web exec wrangler d1 execute DB --local \
  --config wrangler.market-scan.jsonc --command "UPDATE insights_us_etf_backfill_symbols SET status='queued',attempts=0,retry_after=NULL,last_error_code=NULL,claim_token=NULL,lease_until=NULL WHERE session_date='YYYY-MM-DD' AND status='failed'; UPDATE insights_us_etf_backfill_jobs SET status='running',completed_at=NULL,updated_at=unixepoch()*1000 WHERE session_date='YYYY-MM-DD';"
```

Rerun the local helper to continue. This preserves all previously completed ETFs. Preserve the D1 database and R2 bucket: they hold the frozen roster and raw history needed to resume without repeating successful captures. [EODHD Bulk API](https://eodhd.com/financial-apis/bulk-api-eod-splits-dividends)

After upgrading an installation with previously completed scans, open **Market data** and run the index repair if prompted. Each click verifies a bounded set of original R2 pages and rebuilds their index without any provider requests. Repeat until the repair prompt clears. Older completed scans remain available by their existing symbol URLs even when a symbol has no price in the latest scan.

When stored history is spread over too many R2 objects for an analysis input, open the symbol detail and consolidate its saved bars by month. This rewrites the read index and preserves the original objects and their observation records. It uses no provider requests.

## Recover a failed daily collection

Open **Market data → Daily collection recovery** as the owner. The list shows market collection failures and messages that reached the Queue retry limit. Choose **Replay** on a ready record to continue from the saved position. Existing completed symbols and price pages are retained. A replay saved while the queue is unavailable is picked up by the next eligible ten-minute recovery tick. Provider quota waits keep their scheduled time.

Set the same `MARKET_SCAN_MODE` in the web app and the market scan Worker to allow replay. Use `fixture` to exercise recovery with synthetic work. The checked-in configuration uses `disabled`. Before enabling replay in a hosted installation, apply D1 migrations and configure matching `DAILY_SCANS` producers on both Workers. Use the same daily queue name for the market scan Worker consumer and `MARKET_SCAN_QUEUE_NAME`. Configure its `dead_letter_queue`, a separate consumer for that queue, and a matching `MARKET_SCAN_DLQ_NAME`. Keep the Queue resources in the same Cloudflare jurisdiction. Include `*/10 * * * *` in the market scan Worker's `triggers.crons` when deploying it. Local scheduled tests can use `*/10 * * * *` as the `cron` query parameter for recovery. [Cloudflare Dead Letter Queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/) · [Local Cron testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

## Backfill Japanese daily prices

Open **Market data → Historical backfill** as the signed-in owner. Choose your J-Quants plan and a date range to preview the eligible sessions and see which already have a daily scan. Provide a J-Quants trading calendar CSV when the built-in calendar does not cover the range. Use a calendar export that includes every date, including holidays. Create a paused plan and start it separately. You can pause and continue from the saved position.

A fixture plan uses synthetic page checkpoints. To exercise one locally, set `MARKET_BACKFILL_MODE=fixture` for both the web app and the market scan Worker, then start the Worker with `wrangler.market-scan.jsonc`. With the Wrangler scheduled test trigger, pass the backfill cron expression `*/5 * * * *` as the `cron` query parameter. The historical queue will only run after the latest JP daily scan is settled when fixture daily scanning is also enabled. Leave the daily scan mode disabled to test only the historical lane.

For a live installation, configure `MARKET_BACKFILL_MODE=live` on both the web app and the market scan Worker after confirming API access and saving a J-Quants daily and monthly request budget. Use a separate `JQUANTS_BACKFILL` producer and consumer queue. If you change the queue name, set `MARKET_BACKFILL_QUEUE_NAME` on the market scan Worker to match. Keep that binding configured when pausing the historical lane so the daily consumer continues to distinguish historical jobs. Free plans can backfill delayed history with the live daily J-Quants lane disabled. Both modes are disabled by default in the market scan Worker configuration.

When JP daily scanning is enabled in the same mode, the historical lane waits for the current daily scan and protects part of the shared request budget. The web app and Worker share a conservative limit of five J-Quants requests per minute when both use live historical mode. A historical job reuses any saved pages for the same exchange session. Its observations become available at the actual capture time. [J-Quants plan coverage](https://jpx-jquants.com/en/spec/data-spec) · [Wrangler scheduled testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

## Prepare TOPIX history for Japan analysis

Open **Market data → TOPIX readiness** to see the 301 trading sessions the latest Japanese watchlist analysis needs. The readiness check uses the exchange calendar, the publication buffer, and the stored raw index bars. It also checks whether the existing history reader can open the series within its storage limits.

To test the plan with synthetic progress, set `MARKET_TOPIX_MODE=fixture` on the web app and the market scan Worker. The fixture lane records simulated collection windows and keeps the native shared price series available to inspect separately. With `wrangler dev --test-scheduled`, use the `*/6 * * * *` Cron expression in the `cron` query parameter to dispatch the first window.

For a live installation, confirm access to TOPIX daily prices, save the J-Quants key and request budget, and configure `MARKET_TOPIX_MODE=live` on both the web app and the market scan Worker. The Worker uses its own `TOPIX_BACKFILL` queue. If you rename it, set `MARKET_TOPIX_QUEUE_NAME` on the Worker to match. Each execution handles a bounded monthly window, saves it under a stable import ID, and verifies it before advancing. Dates that remain missing appear in the plan. The owner can pause, resume, or retry an incomplete plan. After the bootstrap, the Worker plans the newly eligible session and any remaining gaps. Both TOPIX and stock backfill share the scheduled and manual J-Quants request budget and pace. [J-Quants TOPIX daily data](https://jpx-jquants.com/en/spec/idx-bars-daily-topix) · [Wrangler scheduled testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

## Prepare the private watchlist on a schedule

The optional watchlist analysis Worker uses its own Cron trigger and Queue. It checks every five minutes for a completed, indexed J-Quants scan for the latest ready JP trading session. The schedule waits for confirmed TOPIX already in private storage. It then fixes the watchlist and data cutoff, prepares one stored input at a time, and queues the private analysis. Its progress appears in **Market data → Watchlist → Private watchlist analysis**. The Worker uses the same private D1 and R2 bindings as the app. Its preparation uses stored data and has no provider credentials.

The checked-in `wrangler.watchlist-analysis.jsonc` sets `WATCHLIST_ANALYSIS_MODE` to `disabled`. To exercise it on local data, first run `pnpm db:migrate` and then run the following against the same local bindings. A completed indexed JP scan and confirmed TOPIX are needed to produce a run. [Local Cron testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

```sh
pnpm --filter @trendivis/web exec wrangler dev --local \
  --config wrangler.watchlist-analysis.jsonc --test-scheduled --port 8790 \
  --var WATCHLIST_ANALYSIS_MODE:enabled
curl --fail --silent http://localhost:8790/cdn-cgi/local/scheduled
```

Run the curl command in another terminal. D1 checkpoints preparation, and subsequent Cron invocations recover work after a lost Queue dispatch. Set the mode to `disabled` to pause future steps. The trusted Python host can use `pnpm analysis:private --next-watchlist` to process the queued run. [Private runner setup](../workers/analysis/README.md#run-private-analysis-on-saved-japanese-prices)

## Track private watchlist outcomes on a schedule

After applying the D1 migrations, set `WATCHLIST_OUTCOMES_MODE` to `enabled` in the watchlist analysis Worker to track outcomes for stored private JP watchlist signals. The checked-in configuration defaults to `disabled`. Each five-minute Cron tick plans outcomes for at most one signal or evaluates one due horizon from existing D1 and R2 data. Outcome tracking also runs when scheduled preparation is paused. It uses the same private bindings and makes no provider API requests.

The first eligible opening follows the signal's first publication and observation. For each horizon of 1, 5, 20, or 60 trading sessions, the evaluator waits until 48 hours after the exit close. It uses eligible prices already observed in each session's 48-hour window. If the required stored prices are unavailable at the cutoff, the result records the gap. When testing locally, use `--var WATCHLIST_OUTCOMES_MODE:enabled` with the watchlist Worker command above and invoke the same scheduled URL. [Local Cron testing](https://developers.cloudflare.com/workers/configuration/cron-triggers/#test-cron-triggers-locally)

## Schedule private watchlist alerts

Configure at least one real delivery channel in the private watchlist alert settings, then enable scheduled processing by setting `WATCHLIST_ALERTS_MODE` to `enabled` on the watchlist analysis Worker. The checked-in configuration defaults to `disabled`. The Worker needs the installation's private D1 and R2 bindings and the vault key. This schedule operates independently of watchlist preparation and outcome tracking. For local testing, use `--var WATCHLIST_ALERTS_MODE:enabled` with the watchlist Worker command above and invoke the same scheduled URL. Set the mode back to `disabled` to pause scheduled processing.

### Deliver private watchlist alerts to Discord

Open **Private watchlist analysis → Watchlist alert journal → Discord delivery settings**. Verify with your passkey and enter the Discord webhook URL. Trendivis encrypts it with the installation vault key. Review the selected signal fields, confirm your data-sharing permission, set a daily limit, and enable Discord delivery. The journal can advance delivery on a configured HTTPS installation. For scheduled delivery, give the watchlist analysis Worker the same `DB`, `HISTORY`, and `MARKET_DATA_VAULT_KEY` as the web app, set its `AUTH_ORIGIN` to the same HTTPS origin, and set `WATCHLIST_ALERTS_MODE` to `enabled`.

Only eligible first publications after activation are considered. Discord keeps its own daily limit, cooldown, quiet hours, and delivery history. Replacing or removing the webhook pauses delivery and suppresses queued sends that have yet to start. Confirmed messages link to the original protected ranking and show their Discord message IDs in the owner journal. Discord is contacted at the configured HTTPS webhook endpoint. [Discord webhook execution](https://docs.discord.com/developers/resources/webhook#execute-webhook)

Rate-limit responses defer delivery for the saved webhook. When the response cannot establish whether Discord received a message, the history shows **Delivery uncertain** and pauses automatic retries for that alert. A request already started can finish after the owner pauses delivery. [Discord rate limits](https://docs.discord.com/developers/topics/rate-limits#exceeding-a-rate-limit)

### Deliver private watchlist alerts to Telegram

In **Private watchlist analysis → Watchlist alert journal → Telegram delivery settings**, verify with your passkey and enter your bot token and the numeric ID of the intended chat. Create or manage the bot through BotFather. For a direct chat, open the bot and send `/start` first. For a group or channel, add the bot and grant it permission to post. [Telegram bot setup](https://core.telegram.org/bots#how-do-i-create-a-bot) · [Telegram chat identifiers](https://core.telegram.org/bots/api#chat)

Trendivis encrypts the token and ID together with the installation vault key. Review the signal fields and the chat's members, give sharing permission, set the daily limit, and enable delivery. Re-enter both values to change the destination and grant sharing permission for it again. Telegram delivery starts paused. Saving the destination makes no Telegram API request.

The Telegram journal and Cron require the same HTTPS installation and Worker bindings described for Discord. Telegram has independent activation, limits, cooldown, quiet hours, retries, and delivery history. Messages contain selected signal fields and a link to the original protected ranking. Telegram receives the message on its Bot API HTTPS endpoint with link previews and paid broadcasts disabled. [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage)

The journal records a confirmed Telegram message ID only when Telegram acknowledges the configured chat. Rate limits defer delivery. An uncertain result stays in the journal for review. If Telegram migrates a group to a new chat ID, update the saved destination and confirm sharing again. [Telegram response parameters](https://core.telegram.org/bots/api#responseparameters)

Keep automatic traces disabled on Workers that send Discord or Telegram notifications. Fetch spans can include the full HTTPS request URL, and both providers put credentials in its path. [Cloudflare Worker trace attributes](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/#fetch)

### Deliver private watchlist alerts by email

Set up a sender domain and verify the owner’s destination in Cloudflare Email Service. Cloudflare restricts Workers Free to verified destinations. For a self-hosted installation, add this binding with your verified addresses to the web Worker's Wrangler configuration for manual delivery and to the watchlist analysis Worker's configuration for scheduled delivery. [Cloudflare setup](https://developers.cloudflare.com/email-service/get-started/send-emails/) · [Binding restrictions](https://developers.cloudflare.com/email-service/configuration/send-bindings/)

```jsonc
"send_email": [
  {
    "name": "WATCHLIST_EMAIL",
    "destination_address": "owner@example.com",
    "allowed_sender_addresses": ["alerts@example.org"]
  }
]
```

Use the same `DB`, `HISTORY`, `MARKET_DATA_VAULT_KEY`, and HTTPS `AUTH_ORIGIN` as the web app. For scheduled delivery, set `WATCHLIST_ALERTS_MODE` to `enabled` on the watchlist analysis Worker. The checked-in configuration leaves the binding optional and scheduling disabled. With scheduled processing enabled, the Worker can still reconcile expired attempts after the email binding has been removed.

In **Private watchlist analysis → Watchlist alert journal → Email delivery settings**, verify with a passkey and save the sender and recipient configured in the binding. Trendivis encrypts the addresses together. Review the selected signal fields, grant sharing permission, set the daily limit, and enable email delivery. Replacing either address pauses delivery and clears sharing permission. Each email contains the selected fields and a link to the original protected ranking. Email has its own limit, cooldown, quiet hours, and history.

**Accepted by Cloudflare** means Email Service returned an acknowledgment. The owner journal keeps a SHA-256 reference for that acknowledgment. Check Cloudflare Email Service for mailbox delivery and bounces. Definite rate limits delay attempts. An uncertain delivery stays in the journal for review. [Cloudflare email lifecycle](https://developers.cloudflare.com/email-service/concepts/email-lifecycle/)

Localhost HTTP supports saving and reviewing settings. Trendivis requires a configured HTTPS installation and a send binding to advance email delivery. Use synthetic addresses and Wrangler's local simulation when testing an email binding. [Cloudflare local email simulation](https://developers.cloudflare.com/email-service/observability/local-development/sending/)

### Deliver private watchlist alerts by signed Webhook

Use the private receiver Worker in `apps/web/wrangler.watchlist-webhook-receiver.jsonc`. It has its own D1 receipts database and its public endpoints are disabled in the example configuration. Add the Service binding to the web Worker for manual delivery and to the watchlist analysis Worker for scheduled delivery. Use a stable receiver ID of 1–64 characters made of lowercase letters and digits, with single hyphens allowed between groups. Give a different receiver a new ID. [Cloudflare Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/)

```jsonc
"vars": {
  "WATCHLIST_WEBHOOK_TARGET": "private-signal-archive"
},
"services": [
  {
    "binding": "WATCHLIST_WEBHOOK_RECEIVER",
    "service": "trendivis-watchlist-webhook-receiver",
    "remote": false
  }
]
```

In the receiver configuration, set `WATCHLIST_WEBHOOK_TARGET` to the same ID and `WATCHLIST_WEBHOOK_ISSUER` to the app's exact HTTPS authentication origin. In the receiver's Worker secrets, set `WATCHLIST_WEBHOOK_SECRET` to 32 random bytes encoded as 43 unpadded Base64URL characters. Apply the receiver migration to its separate D1 database. For a local test installation, use synthetic keys and run the receiver migration with `pnpm --filter @trendivis/web exec wrangler d1 migrations apply DB --config wrangler.watchlist-webhook-receiver.jsonc --local`. [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)

Apply the app D1 migrations, sign in with a passkey, and open **Private watchlist analysis → Watchlist alert journal → Webhook delivery settings**. Enter the receiver ID and the same key. Trendivis encrypts them together and requires separate sharing permission. For scheduled delivery, the analysis Worker needs the app's `DB`, `HISTORY`, `MARKET_DATA_VAULT_KEY`, and HTTPS `AUTH_ORIGIN`, with `WATCHLIST_ALERTS_MODE` enabled. Localhost HTTP can save and review settings. Replacing the ID or key pauses sending and clears permission. If the installed receiver ID differs from the saved ID, delivery pauses until the owner saves the matching configuration and grants permission.

The sender POSTs selected signal fields and a protected ranking link through the configured Service binding using `/internal/signal`. It signs the exact JSON bytes with HMAC-SHA-256. At signature verification, the receiver accepts a five-minute clock window on either side of its current time. It atomically records the event and its body hash in private D1. A valid retry for the same event with the same body returns the existing receipt. A conflicting body for that event is rejected. The delivery journal records receiver acceptance and the private receipt. Preserve existing receiver receipts during key rotation. **Cloudflare Email** and the other alert channels have independent settings and history.

### Schedule daily digests

Open **Watchlist alert journal** and select **Daily digest** under **Delivery cadence** for each channel you want to group. Existing installations begin with **Immediate**. Use the channel's normal enable and sharing settings and enable scheduled alert processing as described above.

The Worker can send one digest per channel between 21:00 inclusive and 22:00 exclusive, Japan time. A signal admitted at or after 21:00 is assigned to the following day's digest. Every member must still be fresh and belong to the current publication at dispatch. The existing 24-hour freshness rule, five-session cooldown and per-channel daily admission limit apply to digest members. An expired window closes its batch. Each digest includes the total eligible signal count and up to five highlights with links to the corresponding protected rankings.

The journal associates member signals with the digest receipt. An uncertain result ends automatic retries for that digest. Destination rotation and disabling delivery can cancel work that has yet to start. The signed Webhook receiver accepts version 2 digest envelopes and version 1 single-signal envelopes. Upgrade the receiver code before selecting the digest cadence for signed Webhook delivery.

An alternative receiver can implement this wire format. The `Trendivis-Webhook-Key-Id` header is the lowercase SHA-256 of the decoded 32-byte key, `Trendivis-Webhook-Timestamp` is the canonical Unix time in seconds, and `Trendivis-Webhook-Event` is the scoped lowercase SHA-256 event ID. The signature header `Trendivis-Webhook-Signature` has the form `v1=<lowercase-hex>`. Compute HMAC over the UTF-8 string `trendivis.watchlist.webhook.v1\n<keyId>\n<timestamp>\n<eventId>\n` followed by the exact request body bytes. The reference receiver's successful response is HTTP 200 with JSON `{ "receipt": "<lowercase SHA-256 of the exact request body>" }`. Validate the expected issuer, target, event ID, and signed body before recording acceptance. The reference receiver expects the exact compact version-1 JSON emitted by `buildWatchlistWebhook`, including its property order, and a publication time before the end of the signed second. [Workers Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)

## Maintain the installation

- Open **Data connections** after signing in to add a J-Quants or EODHD key. The vault key encrypts these saved provider keys. Keep a secure backup of the vault key separate from D1. If that vault key is lost or replaced, re-enter the provider keys after configuring a new vault key.
- Keep the same D1 database and R2 bucket when updating the Worker. D1 contains passkeys and import metadata. R2 contains the underlying history. Back up both and keep the vault key separately before running a remote migration. Apply any new D1 migrations and deploy against the same configuration copy.
- Passkeys are bound to the installation's hostname. Keep the hostname stable and verify that the backup credential works before removing a credential you still depend on.
