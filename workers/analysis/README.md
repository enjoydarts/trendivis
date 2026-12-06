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

### Compare a Japanese watchlist

Open **Market data → Watchlist → Private watchlist analysis** and choose the trading date. The current runner accepts up to ten enabled J-Quants symbols. Preparation fixes the requested set and data cutoff, checks TOPIX first, and saves each stock or ETF's confirmed history in a separate step. Continue preparation from the same page if it is interrupted.

When preparation completes, review the exclusions and queue the eligible symbols. Run `pnpm analysis:private --run <run-id>` on the trusted machine. A run prepared from six or more symbols computes them in groups of up to five against the same TOPIX history. Successful groups are saved, so another lease can resume from the remaining work. The ranking is calculated once across all the results. A newer failed or partial calculation leaves the previous complete watchlist ranking available and marks it stale.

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

These measurements cover synthetic data generation and the ranking engine in a local Node process. The scheduled runner supports up to ten instruments with durable results for each group of five. Scaling past ten requires measuring transport, R2 and D1 operations, and end-to-end execution in the hosted environment.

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
