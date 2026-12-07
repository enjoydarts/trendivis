# Offline analysis worker and compatibility probes

This directory contains the local Python analysis engine and a Phase 0 compatibility probe for Trendivis. The probe uses synthetic OHLCV to check the installed OpenBB V5 interface, indicator parity with the TypeScript baseline, Parquet interoperability, and Numba caching.

## Reproduce

From this directory, build the pinned CPython 3.12.16 image. Then run the probes without networking.

```sh
docker buildx build --platform linux/arm64 --target probe --load -t trendivis-analysis:arm64 .
docker run --rm --network none trendivis-analysis:arm64 python -m unittest discover -s tests
docker run --rm --network none trendivis-analysis:arm64 python -m phase0 --benchmark
```

For Linux x86-64, substitute `linux/amd64` and `trendivis-analysis:amd64`. The JSON report records installed versions, license metadata and file hashes, API result shapes, numeric and null-mask differences, and optional measurements. Regenerate the dependency lock with uv 0.13.7.

```sh
uv pip compile --universal --python-version 3.12 --generate-hashes \
  --only-binary=:all: --extra openbb pyproject.toml -o requirements.lock
```

## Phase 0 results

Both Linux architectures ran the same locked dependencies. The x86-64 run used Docker Desktop emulation on an ARM64 host. OpenBB Core and Technical were pinned to 2.0.1, pandas-ta-openbb to 0.4.25, and Numba to 0.68.1. PyArrow 26.0.1 and DuckDB 2.0.1 read each other's Parquet files with identical dates, string instrument codes, prices and null/zero volumes.

- All nine OpenBB probe endpoints were callable. The result needs a date-keyed join to restore OHLCV. Empty result lists require a check before converting to a DataFrame.
- OpenBB's moving-average crossover omits the transition from a previous tie to a strict ordering. Its Donchian endpoint returns consecutive breaches. Trendivis uses local first-transition and relative-volume rules for signal eligibility.
- The divergence fixture became observable five sessions after the confirming swing. The feature report records the first observable date from input prefixes.
- With the locked pandas-ta version, SMA, EMA, MACD, Bollinger bands and ATR agreed with the baseline fixtures. RSI and ADX differed around warmup and degenerate price periods. Trendivis keeps its Wilder initialization and null rules explicit and versions the calculation.
- The pandas-ta wheel shipped an MIT license file. The OpenBB wheels identified Apache-2.0 in metadata, and the upstream release provides its license. Probe containers installed neither TA-Lib nor the OpenBB provider bundle.

One run of 360 synthetic closes produced these ROC20 timings. The result digest matched between runs and across architectures.

| Runtime                | Cold first call | First call with disk cache | Warm call in the initial process |
| ---------------------- | --------------: | -------------------------: | -------------------------------: |
| Linux ARM64            |          1.64 s |                     0.16 s |                          0.07 ms |
| Linux x86-64, emulated |          4.10 s |                     0.83 s |                          0.21 ms |

These are single-fixture measurements on local Docker. The batch measurements below use larger synthetic universes.

## Offline feature engine

The separate engine target uses NumPy and pandas with the versioned Trendivis calculation rules. OpenBB and Numba are used by the compatibility probe.

```sh
docker buildx build --platform linux/arm64 --target engine --load -t trendivis-features:arm64 .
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

Run the TypeScript-to-Python parity check with the engine image. It uses the existing US and JP fixtures and compares shared indicator values and null positions.

```sh
node check-parity.mjs trendivis-features:arm64 linux/arm64
```

The synthetic warmup check compares the latest values calculated from 200, 250, and 300 observations against a 750-observation reference. At 300 observations, the measured absolute errors were about 0.000093 for EMA50, `7.83e-9` for RSI14, and `6.64e-8` for ADX14. The 252-observation features were available at 300 observations.

```sh
docker run --rm --network none -i trendivis-analysis:arm64 python - <<'PY'
from math import sin
from engine import calculate_features
from phase0.fixtures import bars_from_closes

bars = bars_from_closes([100 + i / 25 + 6 * sin(i / 9) + 2 * sin(i / 29) for i in range(750)])
features = ["ema_50", "rsi_14", "adx_14"]
reference = calculate_features(bars).iloc[-1]
for size in (200, 250, 300):
    latest = calculate_features(bars.tail(size)).iloc[-1]
    print(size, (latest[features] - reference[features]).abs().to_dict(), latest["high_252"])
PY
```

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

A local Docker and Miniflare probe used five synthetic stocks and TOPIX with 301 sessions and variable prices and volumes. It produced 1,505 feature snapshots and 16 monthly partitions. The completion JSON was 4.09 MB, and the largest base64 partition was 18.45 kB. The Python calculation and partition encoding took 210 ms. These measurements cover the bounded private runner on the test machine. Hosted request timing and storage costs require measurements in the deployment environment.

## Synthetic batch benchmark

From `workers/analysis`, build the ARM64 probe image using the command under **Reproduce**. Use the following commands to rerun the measurements with networking disabled and an existing local image.

```sh
for instruments in 100 1000 4000; do
  docker run --rm --pull=never --network none --platform linux/arm64 \
    trendivis-analysis:arm64 python -m engine.batch_benchmark \
    --market JP --instruments "$instruments" --bars 340 --chunk 100
done

docker run --rm --pull=never --network none --platform linux/arm64 \
  trendivis-analysis:arm64 python -m engine.batch_benchmark \
  --market US --instruments 100 --bars 340 --chunk 100
```

Each run processes every synthetic instrument and its 340 daily bars in chunks of at most 100. The driver checks complete feature snapshot counts and verifies the row count after reading every Parquet partition. Each table row came from a separate Python 3.12.16 process on Linux ARM64 under local Docker.

| Market | Instruments | Snapshots |   Elapsed |       CPU |   Peak RSS | Parquet partitions | Bytes written and bytes read, each |
| ------ | ----------: | --------: | --------: | --------: | ---------: | -----------------: | ---------------------------------: |
| JP     |         100 |    34,000 |   5.269 s |   5.267 s | 424.73 MiB |                 16 |                          2,189,052 |
| JP     |       1,000 |   340,000 |  47.262 s |  47.254 s | 429.89 MiB |                160 |                         21,926,984 |
| JP     |       4,000 | 1,360,000 | 179.446 s | 179.314 s | 430.37 MiB |                640 |                         87,724,752 |
| US     |         100 |    34,000 |   4.331 s |   4.328 s | 422.61 MiB |                 16 |                          2,164,132 |

Elapsed time covers synthetic bar generation, Python input validation, feature calculation, Parquet encoding, and full local write and readback. Peak RSS is the process high-water mark, including loaded Python dependencies. In the 4,000-instrument JP run, Python batch calculation with partition encoding took 174.947 s. Base64 decoding and local Parquet writes took 0.151 s, and full local Parquet reads took 0.476 s. The full workspace pipeline also includes JSON transport, Worker scoring and ranking, and D1/R2 requests. Those stages and cloud costs require separate measurements.

### Ranking prepared chunks

Run this separate TypeScript benchmark from the repository root. It supplies synthetic prices and feature snapshots across 301 JP trading sessions. Each group of 100 instruments is prepared and round-tripped through JSON, then the ranking and rank-dependent signals are calculated across the entire requested set.

```sh
for instruments in 100 1000 4000; do
  pnpm analysis:rank-benchmark --instruments "$instruments"
done
```

One run per size on Node 26.12.1 on arm64 macOS produced these results.

| Instruments | Candidates | Prepare and round-trip | Finalize | CPU time | Peak RSS | Total prepared JSON |
| ----------: | ---------: | ---------------------: | -------: | -------: | -------: | ------------------: |
|         100 |         43 |                  32 ms |     1 ms |    57 ms |  169 MiB |           178,002 B |
|       1,000 |        414 |                 244 ms |     5 ms |   373 ms |  324 MiB |         1,781,340 B |
|       4,000 |      1,654 |                 871 ms |    14 ms | 1,338 ms |  352 MiB |         7,131,784 B |

These measurements cover synthetic data generation and the ranking engine in a local Node process. The scheduled runner supports up to 100 instruments with durable results for each group of five. Use the full watchlist benchmark below to measure storage, transport, and retry behavior.

### Watchlist end-to-end benchmark

From the repository root, build the application Worker and use the existing local `trendivis-analysis-local` image from `pnpm analysis:build`.

```sh
pnpm build
pnpm analysis:watchlist-benchmark
```

Use `pnpm analysis:watchlist-benchmark --symbols 1000` or `--symbols 4000` for a larger isolated run. The benchmark's size applies to its temporary preparation store. The owner's standard watchlist limit is 100.

The benchmark creates a separate local Wrangler installation with temporary D1 and R2 storage. It seeds 100 fabricated JP symbols and TOPIX over 301 sessions, publishes a five-symbol baseline, and then queues all 100 symbols. The actual runner processes five symbols at a time in the offline Docker image. The test records a simulated failure for one group, verifies that the prior ranking is still visible, and retries the same run. Its read-only audit verifies the Parquet checksums and compares the entire published analysis with a single calculation over the same prices and saved features.

A local macOS ARM64 run with Wrangler 4.164.0 produced these results with D1 ranking and incremental finalization into R2.

| Step                                             |      Result |
| ------------------------------------------------ | ----------: |
| Total, including local Worker startup            |    40.833 s |
| Seed bars and observations                       |     1.416 s |
| Prepare the 100-symbol watchlist                 |     3.972 s |
| First CLI lease, including the simulated failure |    18.793 s |
| Replacement CLI lease, one group                 |     1.189 s |
| Finalization requests returning progress         |           5 |
| Finalized groups in R2                           |          20 |
| Compressed finalized groups                      |   126,517 B |
| Compact published descriptor                     |       229 B |
| Durable feature snapshots                        |      30,100 |
| Compressed feature history                       | 9,642,404 B |
| Verified Parquet files                           |         320 |
| Parquet bytes                                    | 3,053,719 B |
| Largest worker input                             |   882,615 B |
| Largest submitted group                          | 3,965,939 B |

The partial run recorded 95 successes and kept the baseline ranking. The retry processed the five failed symbols and reused the other 19 successful groups. The five progress requests each stored four ranked groups and took 18–23 ms each locally. The final request sealed the indexes and published a compact descriptor in 12 ms. The final 79 rankings and 141 events exactly matched the single calculation. The ingest ledger recorded zero provider requests. The CLI measurements include network-disabled Docker launches and local HTTP transfer, with Worker startup measured separately. Peak RSS of the local Wrangler and workerd process tree was 718,688 KiB in the first lease. Container peak RSS was measured separately in the synthetic Python batch benchmark above. Hosted usage and cost require separate measurements.

The larger runs used the same isolated Worker and offline Docker path, including one simulated failed group and a retry of only that group. The audit prepared a reference analysis from saved history in groups and computed the final ranking across the full roster. Every ranking and event matched exactly, and the audit verified every Parquet file.

| JP symbols | Total local wall time | Prepare inputs | First CLI lease | Retry CLI lease | Final rankings | Events | Verified Parquet files | Peak local Worker tree RSS |
| ---------: | --------------------: | -------------: | --------------: | --------------: | -------------: | -----: | ---------------------: | -------------------------: |
|      1,000 |             271.558 s |       40.352 s |       187.736 s |         2.403 s |            734 |  1,203 |                  3,200 |                841,424 KiB |
|      4,000 |           1,021.554 s |      159.351 s |       741.083 s |         8.275 s |          2,905 |  4,648 |                 12,800 |                892,080 KiB |

The 1,000-symbol run initially recorded 995 successes, and the 4,000-symbol run recorded 3,995. Both kept the baseline publication through partial completion. The 4,000-symbol audit read 1,204,000 Parquet rows and 121,421,803 Parquet bytes. The compact partial request took 20 ms and the final publication request took 84 ms in that run. The ingest ledger recorded zero provider requests at both sizes.

### Staged watchlist benchmark

Run the larger synthetic ranking and storage workload with local D1 and R2.

```sh
pnpm analysis:watchlist-benchmark --staged-results --symbols 1000
pnpm analysis:watchlist-benchmark --staged-results --symbols 4000
```

This mode seeds compact synthetic receipts without outcome summaries, including one part with a mix of successful symbols and one failure. It verifies summary recovery in four-part waves, partial completion with the previous publication still visible, and replacement of only the failed part on the next lease. The audit verifies the D1 ranking index in bounded pages across all directions and checks that rankings, initial signal records, publication links, and outcome entries match the reference calculation. Measurements include the staged workflow and its audit. This mode omits price ingest, full feature history, Parquet generation, Docker, and Worker HTTP transport.

| Symbols | Recovery waves | Ranked groups | Rankings | Events | Total local wall time | Partial completion | Final publication | Node peak RSS |
| ------: | -------------: | ------------: | -------: | -----: | --------------------: | -----------------: | ----------------: | ------------: |
|   1,000 |             50 |           200 |      483 |    618 |              16.763 s |              18 ms |             43 ms |   483,696 KiB |
|   4,000 |            200 |           800 |    1,931 |  2,467 |              44.827 s |              31 ms |             73 ms |   517,984 KiB |

At both sizes, a summary recovery wave used at most nine D1 binding calls and five R2 reads with at most four R2 operations in flight. A ranking progress wave used at most 13 D1 binding calls. Partial completion used six D1 calls and wrote a 242-byte descriptor. Final publication used 10 D1 calls and wrote a 230-byte descriptor. Each terminal request read the input manifest once and wrote its descriptor once in R2. The report contains per-wave wall time, Node CPU and RSS, D1 calls and available row metadata, and R2 operation and byte counts. These measurements describe local resources.

### OpenBB wrapper timings

Run a single local instrument and the OpenBB compatibility suite separately.

```sh
docker run --rm --pull=never --network none --platform linux/arm64 \
  trendivis-analysis:arm64 python -m engine.batch_benchmark \
  --market JP --instruments 1 --bars 340 --chunk 1

docker run --rm --pull=never --network none --platform linux/arm64 \
  trendivis-analysis:arm64 python -m engine.batch_benchmark --openbb
```

The local 340-bar instrument took 0.079 s elapsed and 0.072 s CPU, with 125.27 MiB peak RSS. The OpenBB suite took 2.705 s elapsed and 2.694 s CPU on the first pass, with 326.80 MiB peak RSS. The repeat in the same process took 0.635 s elapsed and 0.640 s CPU, with a process high-water mark of 327.30 MiB. The OpenBB suite exercises multiple synthetic fixtures and checks observation timing by replaying prefixes, so the figures describe different workloads.
