# Offline analysis worker

This directory contains the Python feature engine and local runner used for private analyses. The engine runs inside Docker without network access; the trusted runner sends results only to the configured Trendivis installation.

## Test the Python engine

From the repository root, build the pinned CPython 3.12.16 probe image and run its test suite without networking.

```sh
pnpm analysis:build
docker run --rm --network none trendivis-analysis-local python -m unittest discover -s tests
```

Regenerate the dependency lock with uv 0.13.7 from the `workers/analysis` directory.

```sh
uv pip compile --universal --python-version 3.12 --generate-hashes \
  --only-binary=:all: --extra openbb pyproject.toml -o requirements.lock
```

## Offline feature engine

The separate engine target uses NumPy and pandas with the versioned Trendivis calculation rules. OpenBB and Numba are used by the compatibility probe. Build the engine from the repository root.

```sh
docker buildx build --platform linux/arm64 --target engine --load -t trendivis-features:arm64 workers/analysis
docker run --rm --network none -i trendivis-features:arm64 < normalized-batch.json
```

The JSON input contains `as_of` in UTC, `calendar` as sorted `{date, closes_at}` session records, and `bars` as normalized daily records for one instrument. An optional `benchmark_bars` series uses the same market and currency. Input contains at most one selected revision per instrument/session. The calendar covers expected trading days independently of which OHLCV observations are present.

Every output supplies a feature version, a digest of the selected input prefix, a validity mask, and reasons for unavailable features. Analyses use confirmed sessions only. A missing or unavailable scheduled bar resets price windows, and adjusted OHLCV requires the `verified_price_adjustment` quality marker from the upstream normalizer. Basic SMA-cross and Donchian/RVOL events are returned separately from feature snapshots, with the time when the inputs became available.

An owner can save an eligible analysis input from the **Market data** symbol detail. The download uses the batch runner format with an `instruments` array. From the repository root, use the local probe image built by `pnpm analysis:build` to process it offline:

```sh
docker run --rm --pull=never --network none -i trendivis-analysis-local \
  python -m engine.batch_runner < trendivis-analysis-input-YYYY-MM-DD.json > features.json
```

An index download provides `benchmark_bars` and can be paired with instruments from the same market, currency, and session window. Keep any downloads and derived files private. This command computes features locally. The published fixture workspace has its own run history.

Regenerate `requirements-engine.lock` using the lock command above with `--extra openbb` removed and the output path changed to `requirements-engine.lock`.

## Run the local v0.3 fixture workspace

Use Node.js 24 or later, pnpm 10.34.9, and Docker with Buildx. From the repository root, install the locked dependencies, build the local analysis image, apply the local D1 migrations, and start the application.

```sh
pnpm install --frozen-lockfile
pnpm analysis:build
pnpm db:migrate
pnpm dev
```

Keep the development server running. In a second terminal at the repository root, run the fixture batch for both markets.

```sh
pnpm analysis:fixture
```

The command connects to `http://127.0.0.1:5173` and processes JP and US in order. The default fixture sessions are 2026-04-28 for JP and 2026-04-14 for US. Specify the market and session to run a single fixture.

```sh
pnpm analysis:fixture --market JP --session 2026-04-28
```

A requested date must have at least 300 scheduled fixture sessions, including that date. Use `--url http://127.0.0.1:PORT` if the application is running on a different port, or `--image NAME` to select an existing local probe image. Repeating a completed run reuses its published result.

Open the [local analysis workspace](http://127.0.0.1:5173/analysis) to inspect rankings, run history, and saved screens. To process a run queued from the workspace, pass its market and session to the fixture command. The CLI claims the local run, supplies normalized bars and an aligned synthetic benchmark to Python in a network-disabled container, and submits feature snapshots and monthly Parquet partitions. The application computes market rankings, publishes complete runs, and makes the published snapshots available to the screener. D1 and R2 use local emulator bindings. The request gate checks loopback access and the enabled fixture mode. Research uses a local mock, and outcomes and backtests use the synthetic dataset.

## Run private analysis on saved Japanese prices

Build the local probe image with `pnpm analysis:build`. Configure a separate `ANALYSIS_WORKER_KEY` for the web Worker and the trusted runner. Use a randomly generated URL-safe secret of at least 32 characters. For local development, save the web Worker's value in its ignored `.dev.vars` and restart the server. Load the matching value into the runner's `ANALYSIS_WORKER_KEY` environment variable from your secret manager. The runner sends this value only to the configured installation's private worker API and excludes it from the Docker process environment.

Sign in with a passkey and open **Market data**. Choose a Japanese stock or ETF whose selected session has 301 confirmed daily bars and verified split adjustments, then open its private analysis and queue the run. Copy the run ID and use it on the machine with the probe image.

```sh
pnpm analysis:private --run <run-id>
```

The default target is `http://localhost:5173`. Add `--url https://your-installation.example` for a deployment whose configured installation origin matches. The runner claims the single run, reads its frozen inputs, maintains the lease, computes in an offline Docker container, and returns the result to the same installation. Refresh the owner page to see completion and the signal summary.

Import `TOPIX` with J-Quants under **Market data** to use it for relative-strength scores. Select TOPIX on the private analysis form once the same 301 trading sessions are confirmed in both the stock and index histories. Individual imports cover up to 31 calendar days. Use monthly history consolidation if the analysis form reports a history read limit.

The runner uses no market-data provider requests. Completed private runs, normalized partitions, and feature history belong to the passkey-protected installation. The synthetic workspace retains its own publication history.

To replay consecutive Japanese trading sessions from saved owner exports, use `pnpm analysis:historical` with the local probe image. Add `--decision-from`, `--decision-through`, and `--label-as-of` to evaluate next-open outcomes against prices from the archived frames. Keep the exports and output private. [Replay saved inputs locally](../../docs/private-analysis-api.md#replay-saved-inputs-locally) · [Evaluate archived signals locally](../../docs/private-analysis-api.md#evaluate-archived-signals-locally)

### Analyze a saved US stock or ETF

Save 301 regular US trading sessions for the stock or ETF. The **Private offline analysis** form shows the required split history window for the chosen trading date. Use **Split history** on the symbol detail to save a covering report through the existing provider budget. After checking that your data source covers the entire saved range, confirm the exact saved observation on the analysis page. A later overlapping report can require a new covering confirmation. The run uses the confirmation time when selecting the data available to the analysis.

Optionally import `SOX.INDX` (PHLX Semiconductor) or `GSPC.INDX` (S&P 500) for the same trading sessions. Some index observations become available the next morning. Queue the run and use the same `pnpm analysis:private --run <run-id>` command. The worker computes indicators from split-adjusted prices, including relative strength if you select an available benchmark. [EODHD end-of-day data](https://eodhd.com/financial-apis/api-for-historical-data-and-volumes) · [EODHD split history](https://eodhd.com/financial-apis/api-splits-dividends)

EODHD supplies volume in split-adjusted units. The prepared input keeps volume unavailable until the share units of the saved observations and raw turnover can be established. The result shows available price indicators and the reason for exclusion from scoring. [EODHD data methodology](https://eodhd.com/help/methodology)

### Compare a Japanese watchlist

Open **Market data → Watchlist → Private watchlist analysis** and choose the trading date. The current runner accepts up to 100 enabled J-Quants symbols. Preparation fixes the requested set and data cutoff, checks TOPIX first, and saves each stock or ETF's confirmed history in a separate step. Continue preparation from the same page if it is interrupted.

When preparation completes, review the exclusions and queue the eligible symbols. Run `pnpm analysis:private --run <run-id>` on the trusted machine. A run prepared from six or more symbols computes them in groups of up to five against the same TOPIX history. Successful groups are saved, so another lease can resume from the remaining work. The runner keeps the lease active and sends incremental V2 finish requests until the server returns the terminal run. The server calculates the ranking across all results and persists progress in groups of up to four. If the lease expires, a replacement runner can resume saved calculation and finalization work. A newer failed or partial calculation leaves the previous complete watchlist ranking available and marks it stale.

To pick up queued watchlist work from a trusted machine without copying a run ID, use `pnpm analysis:private --next-watchlist`. Each invocation claims and processes at most one ready watchlist run. It exits successfully without starting Docker when the queue is idle.

The optional scheduled preparation Worker can queue that work once the indexed JP scan and confirmed TOPIX are stored. The preparation Worker handles Cron and Queue messages. The trusted runner continues to execute the offline Python calculation. [Scheduled watchlist setup](../../docs/self-hosting.md#prepare-the-private-watchlist-on-a-schedule)

## Development and verification

The Python test suite above covers feature behavior, missing data, adjustment validation, and output formats. Run application checks from the repository root with `pnpm check`, `pnpm lint`, and `pnpm test`. Browser tests require loopback access and a Playwright browser installation. See the [contribution guide](../../CONTRIBUTING.md) for the complete set of checks.

## Data handling

Treat downloaded analysis inputs, generated features, and exported histories as private financial data. Do not commit them, include them in issue reports, or upload them to public services. The container calculation runs with networking disabled; the runner communicates only with the configured Trendivis installation. Synthetic fixtures are for local development and do not represent investment recommendations.
