# Trendivis

Trendivis is a market research workspace for reviewing technical signals, their inputs, and their historical outcomes. The offline demo includes reproducible synthetic stock and index data for the US and Japan. It provides a dashboard, a filterable signal list, and a detail view with daily charts, complete weekly and monthly bars, scoring evidence, notification previews, and forward outcomes. The interface supports Japanese and English and light and dark themes.

## Run locally

Use Node.js 24 or later and pnpm 10.34.9.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The first visit seeds fixture runs in local D1 and R2. The dashboard's scan control replays the selected market or both markets. Replaying the same fixture, revision, and ruleset preserves run and signal IDs.

This demo uses loopback access with an explicit fixture flag. External market data, AI requests, and notification delivery are disabled. The chart is bounded by the signal's as-of time. Forward outcomes use the next scheduled session's open and distinguish completed, pending, missing, and censored cases. All displayed prices are synthetic.

## v0.3 analysis

The [analysis workspace](http://127.0.0.1:5173/analysis) adds daily JP and US rankings, saved screens, mock research, and configurable backtests over the synthetic data. Build the local analysis image with `pnpm analysis:build`, then run `pnpm analysis:fixture` while the development server is running. The [analysis worker guide](workers/analysis/README.md) includes the worker setup and reproducible benchmark.

Terminal fixture runs can be previewed and deleted in the operations panel. The deletion workflow requires the run-specific confirmation shown in the preview. It removes that run's private analysis artifacts and restores the prior complete publication when available. Shared raw manifests and normalized Parquet partitions are retained.

## Owner sign-in with passkeys

Trendivis supports a single owner. The default loopback demo opens directly. To exercise the same sign-in used for a private installation, set these values in `apps/web/.dev.vars` before starting the development server:

```dotenv
AUTH_ORIGIN=http://localhost:5173
AUTH_SETUP_KEY=<set a fresh value from openssl rand -hex 32>
```

Apply the local migrations with `pnpm db:migrate`, start `pnpm dev`, and open [http://localhost:5173](http://localhost:5173). The first visit prompts for the setup key and a passkey. Keep the setup key in local or hosting secrets. Once the owner is registered, the setup key can be removed.

After sign-in, open **Passkeys** to add or remove credentials. A platform passkey and a FIDO2 security key such as a YubiKey can both be registered. Credential changes require passkey sign-in within the last five minutes. Register a second credential on a separate authenticator so you can sign in if you lose the first one.

For a hosted installation, configure the exact HTTPS origin and use a Worker secret for the setup key. Credentials are bound to that origin's hostname. Use separate credentials for localhost and the hosted installation. This repository currently runs the workbench with synthetic data.

## Save market data credentials

After signing in, open **Data connections** to register the J-Quants and EODHD API keys. This works on local and hosted installations with passkey sign-in enabled. You can replace, remove, or check a saved key. Adding, replacing, and removing a key require a recent passkey sign-in.

Generate a 32-byte encryption key once per installation with `openssl rand -base64 32`. Set that generated value as the Worker secret `MARKET_DATA_VAULT_KEY`. For local development, put this secret in the ignored file `apps/web/.dev.vars` and restart the server. Keep it separately from the D1 database. The provider API keys are entered in the settings page.

Apply the D1 migrations before first use. Trendivis encrypts provider API keys with AES-256-GCM before writing to D1 and uses a fresh nonce per write. The settings page displays only whether a key is saved. Keep a secure backup of the encryption secret. If it is lost, re-enter the provider keys using a new encryption secret.

## Import daily market prices

After signing in, open **Market data**, select a provider with a saved key, and enter one symbol and up to 31 calendar days covered by your plan. Use a Japanese trading day as the starting date for J-Quants. The result shows how many bars were received, saved, and already known, and how many provider requests were made. Open the symbol to view its daily candles and volume.

For EODHD, enter a US-listed stock or ETF such as `AAPL.US`, or an index such as `SOX.INDX` or `GSPC.INDX`. Index levels are displayed in points. The import form shows remaining call allowances for the selected provider in UTC.

Open **Market data → Historical backfill** to preview and queue an initial range of Japan-wide J-Quants daily history. The plan records progress by trading date and can be paused and continued. [Historical backfill setup](docs/self-hosting.md#backfill-japanese-daily-prices)

Open **Market data → Daily collection recovery** to inspect a collection failure and replay the affected daily job from its saved position. [Daily collection recovery setup](docs/self-hosting.md#recover-a-failed-daily-collection)

Open **Market data → TOPIX readiness** to check the 301 index sessions required for the latest Japanese watchlist analysis. An owner-enabled Worker can fill the missing history and keep it current. [TOPIX history setup](docs/self-hosting.md#prepare-topix-history-for-japan-analysis)

Open **Market data → Import CSV** to import prices from your own file. Select the market, exchange, asset and OHLC adjustment basis, then preview the rows before confirming storage. Browse the saved charts by choosing **Owner CSV** as the source in Market data. [CSV format and limits](docs/self-hosting.md#import-prices-from-csv)

Open **Watchlist** from **Market data** to add symbols in bulk and pause or remove entries. For an imported EODHD stock or ETF, the symbol detail also lets you fetch and save split history with one provider request.

Manual imports run when the owner submits the form. The separate scheduled Worker can import the US watchlist or collect Japan's dated market pages after the operator enables the provider. **Market data** lists manually imported symbols and symbols with prices in the latest successfully completed Japanese market scan. Search by code or name to open a chart. Each symbol's chart and offline analysis input combine its manually imported bars and completed scheduled history. Prices stay in a private R2 bucket, and D1 records observations and revisions. The analysis and signals workspace uses synthetic data. See the [provider guide](packages/providers/README.md) for request limits and data semantics.

The symbol detail can queue a private run for a Japanese or US stock or ETF with 301 confirmed trading sessions. US price analysis requires confirmation of the saved split coverage. It supports an optional `SOX.INDX` or `GSPC.INDX` benchmark. A trusted local process computes the result with the offline Python engine. [Japanese prices and worker setup](workers/analysis/README.md#run-private-analysis-on-saved-japanese-prices) · [US prices and split coverage](workers/analysis/README.md#analyze-a-saved-us-stock-or-etf) · [Private analysis API](docs/private-analysis-api.md)

Open the private analysis from **Market data → Watchlist** to rank up to 100 enabled Japanese symbols against TOPIX. Preparation fixes the symbols, trading date, and data cutoff. Runs prepared from six to 100 symbols compute groups of up to five and resume from saved results. The completed run stores one ranking and its coverage, including the symbols excluded for missing or unverified data.

The private ranking also offers an optional offline mock review of eligible S and A candidates. Enable it from the ranking page, select a candidate, and open the saved report to inspect its evidence alongside the technical score. Reports use the selected publication and are available in Japanese and English. The workspace allows five new reviews per UTC day and defaults to a configurable 50 per UTC month. The mock uses local templates and makes no model or market data requests.

For newly published Japanese watchlist signals, **Hypothetical outcomes** tracks 1, 5, 20, and 60 trading sessions from the first scheduled open strictly after publication. The section reports whether stored, confirmed prices support evaluation and displays directional returns and TOPIX excess when available. The separate change from the observed signal-day close is a descriptive measure. Evaluation uses price observations received within 48 hours of each session's close. Advance a due evaluation from the owner page or enable scheduled evaluation in the self-hosting guide.

The owner-only **Mock alert journal** records which newly published, non-conflicting S/A signals qualified for a Discord-style preview and how each mock delivery progressed. Mock alerts are off by default. The journal shows suppressions, retries, and local receipts. Configure the daily limit in the journal and optionally enable scheduled processing. [Mock alert setup](docs/self-hosting.md#process-private-watchlist-mock-alerts-on-a-schedule)

The same journal provides opt-in Discord, Telegram, Cloudflare email, and signed Webhook delivery on an HTTPS installation. Verify with a passkey to save the destination in the encrypted vault, then confirm sharing and enable the channel. Each channel records confirmed, deferred, and uncertain attempts. [Discord setup](docs/self-hosting.md#deliver-private-watchlist-alerts-to-discord) · [Telegram setup](docs/self-hosting.md#deliver-private-watchlist-alerts-to-telegram) · [Email setup](docs/self-hosting.md#deliver-private-watchlist-alerts-by-email) · [Signed Webhook setup](docs/self-hosting.md#deliver-private-watchlist-alerts-by-signed-webhook)

Each channel can send eligible signals immediately or collect them into a daily digest. The digest counts its signals and includes up to five highlights with links to the original protected rankings. Review grouped messages and receipts in **Daily digest history**. [Daily digest setup](docs/self-hosting.md#schedule-daily-digests)

An optional Cloudflare Worker prepares and queues the watchlist after a completed, indexed Japan scan and confirmed TOPIX history are available. The trusted Python runner can pick up the queued run. [Scheduled watchlist setup](docs/self-hosting.md#prepare-the-private-watchlist-on-a-schedule)

## Self-hosting and contributions

See the [self-hosting guide](docs/self-hosting.md), [contribution guide](CONTRIBUTING.md), and [security policy](SECURITY.md).

## Development checks

```sh
pnpm check
pnpm lint
pnpm test
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:e2e:auth
pnpm build
```

Set `PLAYWRIGHT_CHANNEL=chrome` to use an existing Google Chrome installation. The integration and browser tests start local processes and require loopback networking. The passkey browser test uses a fresh local Worker and virtual authenticators.

## Repository layout

- `apps/web` contains the SvelteKit interface and same-origin API for Cloudflare Workers.
- `packages/core` calculates indicators, scores, and outcomes without I/O.
- `packages/providers` contains the CSV parser, synthetic adapters, and J-Quants and EODHD adapters.
- `packages/contracts` defines the shared data types.
- `migrations` contains the metadata, authentication, credentials, and market import schemas. Historical bars are stored through the R2 interface.
- `workers/analysis` contains the offline Python feature engine, fixture batch runner, and benchmarks.

## License

Trendivis source is released under the [MIT License](LICENSE). Dependencies retain their own licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md).
