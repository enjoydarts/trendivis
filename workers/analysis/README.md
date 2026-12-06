# Offline analysis compatibility probes

This directory contains a Phase 0 probe for Trendivis. It uses synthetic OHLCV and checks the installed OpenBB V5 interface, indicator parity with the TypeScript baseline, Parquet interoperability, and Numba caching.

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

These are single-fixture measurements on local Docker. Market-scale throughput and deployment sizing require a separate benchmark.

## Offline feature engine

The separate engine target uses NumPy and pandas with the versioned Trendivis calculation rules. OpenBB and Numba are used by the compatibility probe.

```sh
docker buildx build --platform linux/arm64 --target engine --load -t trendivis-features:arm64 .
docker run --rm --network none -i trendivis-features:arm64 < normalized-batch.json
```

The JSON input contains `as_of` in UTC, `calendar` as sorted `{date, closes_at}` session records, and `bars` as normalized daily records for one instrument. An optional `benchmark_bars` series uses the same market and currency. Input contains at most one selected revision per instrument/session. The calendar covers expected trading days independently of which OHLCV observations are present.

Every output supplies a feature version, a digest of the selected input prefix, a validity mask, and reasons for unavailable features. Analyses use confirmed sessions only. A missing or unavailable scheduled bar resets price windows, and adjusted OHLCV requires the `verified_price_adjustment` quality marker from the upstream normalizer. Basic SMA-cross and Donchian/RVOL events are returned separately from feature snapshots, with the time when the inputs became available.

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
