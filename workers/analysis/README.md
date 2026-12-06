# Offline analysis compatibility probes

This directory contains a Phase 0 probe for Trendivis. It uses synthetic OHLCV and checks the installed OpenBB V5 interface, indicator parity with the TypeScript baseline, Parquet interoperability, and Numba caching.

## Reproduce

From this directory, build the pinned CPython 3.12.16 image. Then run the probes without networking.

```sh
docker buildx build --platform linux/arm64 --load -t trendivis-analysis:arm64 .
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

| Runtime | Cold first call | First call with disk cache | Warm call in the initial process |
| --- | ---: | ---: | ---: |
| Linux ARM64 | 1.64 s | 0.16 s | 0.07 ms |
| Linux x86-64, emulated | 4.10 s | 0.83 s | 0.21 ms |

These are single-fixture measurements on local Docker. Market-scale throughput and deployment sizing require a separate benchmark.
