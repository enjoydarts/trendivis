"""Offline synthetic scale benchmark for the normalized-bar batch engine."""

import argparse
import base64
import itertools
import json
import math
import platform
import resource
import time
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow.parquet as pq

from .batch_runner import calculate
from .indicators import FEATURE_VERSION


def _calendar(count: int, market: str) -> list[dict]:
    first = date(2024, 1, 2)
    dates = (
        first + timedelta(days=offset)
        for offset in itertools.count()
        if (first.weekday() + offset) % 7 < 5
    )
    close_hour = "06" if market == "JP" else "21"
    return [
        {"date": day.isoformat(), "closes_at": f"{day}T{close_hour}:00:00Z"}
        for day in itertools.islice(dates, count)
    ]


def _synthetic_bars(instrument: int, calendar: list[dict], market: str) -> list[dict]:
    currency = "JPY" if market == "JP" else "USD"
    identity = {
        "instrument_id": f"{market}-SYNTH-{instrument:05d}",
        "market": market,
        "provider": "offline-synthetic",
        "revision": "benchmark-v1",
        "currency": currency,
        "adjustment_policy": "raw",
    }
    scale = (420 + instrument % 80) if market == "JP" else (25 + instrument % 80)
    seed = instrument * 0.173
    rows = []
    for index, entry in enumerate(calendar):
        close = round(
            scale * (1 + index / 1700 + 0.05 * math.sin(seed + index / 13)), 4
        )
        open_ = round(close * (1 + 0.009 * math.cos(seed + index * 0.31)), 4)
        high = round(max(open_, close) * 1.014, 4)
        low = round(min(open_, close) * 0.984, 4)
        volume = 160_000 + (index * 2_417 + instrument * 13_517) % 81_111
        rows.append(
            {
                **identity,
                "session": entry["date"],
                "available_at": entry["closes_at"],
                "open": open_,
                "high": high,
                "low": low,
                "close": close,
                "volume": volume,
                "open_raw": open_,
                "high_raw": high,
                "low_raw": low,
                "close_raw": close,
                "volume_raw": volume,
                "quality_flags": [],
            }
        )
    return rows


def _rss_mib() -> float:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return round(rss / (1024**2 if platform.system() == "Darwin" else 1024), 2)


def _parquet_roundtrip(
    partitions: list[dict], directory: Path
) -> tuple[int, int, float, float]:
    written = read = 0
    write_seconds = read_seconds = 0.0
    for partition in partitions:
        started = time.perf_counter()
        data = base64.b64decode(partition["data"], validate=True)
        path = directory / f"{partition['month']}.parquet"
        written += path.write_bytes(data)
        write_seconds += time.perf_counter() - started
        started = time.perf_counter()
        with pq.ParquetFile(path) as parquet:
            table = parquet.read(use_threads=False)
        read += path.stat().st_size
        if table.num_rows != partition["rows"]:
            raise RuntimeError("Parquet row count changed after readback")
        read_seconds += time.perf_counter() - started
    return written, read, write_seconds, read_seconds


def measure_batch(instruments: int, bars: int, chunk: int, market: str) -> dict:
    started = time.perf_counter()
    cpu_started = time.process_time()
    calendar = _calendar(bars, market)
    benchmark = _synthetic_bars(0, calendar, market)
    as_of = calendar[-1]["closes_at"]
    features_seconds = parquet_write_seconds = parquet_read_seconds = 0.0
    written_bytes = read_bytes = snapshot_rows = files = 0
    with TemporaryDirectory(prefix="trendivis-synthetic-") as directory:
        for begin in range(1, instruments + 1, chunk):
            series = [
                _synthetic_bars(symbol, calendar, market)
                for symbol in range(begin, min(begin + chunk, instruments + 1))
            ]
            output = calculate(
                {
                    "as_of": as_of,
                    "calendar": calendar,
                    "benchmark_bars": benchmark,
                    "instruments": [
                        {"id": rows[0]["instrument_id"], "bars": rows}
                        for rows in series
                    ],
                }
            )
            if output["failures"] or len(output["snapshots"]) != len(series):
                raise RuntimeError(
                    "Benchmark requires a successful scan of every synthetic instrument"
                )
            features_seconds += output["elapsedMs"] / 1000
            snapshot_rows += sum(len(rows) for rows in output["snapshots"].values())
            parts = output["partitions"]
            files += len(parts)
            written, read, write_elapsed, read_elapsed = _parquet_roundtrip(
                parts, Path(directory)
            )
            written_bytes += written
            read_bytes += read
            parquet_write_seconds += write_elapsed
            parquet_read_seconds += read_elapsed
            del output, parts, series
    if snapshot_rows != instruments * bars:
        raise RuntimeError("Benchmark did not publish every expected feature snapshot")
    return {
        "scenario": "local_batch",
        "engine": FEATURE_VERSION,
        "python": platform.python_version(),
        "platform": f"{platform.system()}-{platform.machine()}",
        "market": market,
        "instruments": instruments,
        "bars_per_instrument": bars,
        "chunk_instruments": chunk,
        "snapshot_rows": snapshot_rows,
        "elapsed_seconds": round(time.perf_counter() - started, 3),
        "cpu_seconds": round(time.process_time() - cpu_started, 3),
        "peak_rss_mib": _rss_mib(),
        "batch_calculate_seconds_including_parquet_encoding": round(
            features_seconds, 3
        ),
        "parquet_parts_written": files,
        "parquet_bytes_written": written_bytes,
        "parquet_bytes_read": read_bytes,
        "local_parquet_write_seconds": round(parquet_write_seconds, 3),
        "local_parquet_read_seconds": round(parquet_read_seconds, 3),
    }


def measure_openbb() -> dict:
    from phase0.openbb_probe import run_openbb_checks

    timings = []
    for phase in ("first", "repeated"):
        started = time.perf_counter()
        cpu_started = time.process_time()
        run_openbb_checks()
        timings.append(
            {
                "pass": phase,
                "elapsed_seconds": round(time.perf_counter() - started, 3),
                "cpu_seconds": round(time.process_time() - cpu_started, 3),
                "peak_rss_mib": _rss_mib(),
            }
        )
    return {
        "scenario": "openbb_wrapper_probe",
        "python": platform.python_version(),
        "platform": f"{platform.system()}-{platform.machine()}",
        "timings": timings,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--instruments", type=int, default=100)
    parser.add_argument("--bars", type=int, default=340)
    parser.add_argument("--chunk", type=int, default=100)
    parser.add_argument("--market", choices=("JP", "US"), default="JP")
    parser.add_argument("--openbb", action="store_true")
    args = parser.parse_args()
    if args.instruments < 1 or args.bars < 340 or not 1 <= args.chunk <= 100:
        parser.error(
            "use a positive instrument count, at least 340 bars and a chunk between 1 and 100"
        )
    result = (
        measure_openbb()
        if args.openbb
        else measure_batch(args.instruments, args.bars, args.chunk, args.market)
    )
    print(json.dumps(result, allow_nan=False, sort_keys=True))


if __name__ == "__main__":
    main()
