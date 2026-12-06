"""Analyze isolated instruments and emit monthly normalized fixture partitions."""

import base64
import io
import json
import sys
import time
from datetime import date, datetime

import pyarrow as pa
import pyarrow.parquet as pq

from .wire import analyze

BAR_FIELDS = pa.schema(
    [
        ("instrument_id", pa.string()),
        ("market", pa.string()),
        ("session", pa.date32()),
        ("provider", pa.string()),
        ("revision", pa.string()),
        ("available_at", pa.timestamp("us", tz="UTC")),
        ("ingested_at", pa.timestamp("us", tz="UTC")),
        ("currency", pa.string()),
        ("adjustment_policy", pa.string()),
        *(
            (column, pa.float64())
            for column in (
                "open",
                "high",
                "low",
                "close",
                "volume",
                "open_raw",
                "high_raw",
                "low_raw",
                "close_raw",
                "volume_raw",
            )
        ),
        ("quality_flags", pa.list_(pa.string())),
    ]
)


def partition_bars(rows: list[dict]) -> list[dict]:
    months: dict[str, list[dict]] = {}
    for row in rows:
        month = row["session"][:7]
        values = {
            **row,
            "session": date.fromisoformat(row["session"]),
            "available_at": datetime.fromisoformat(row["available_at"]),
            "ingested_at": datetime.fromisoformat(row["ingested_at"])
            if row.get("ingested_at")
            else None,
        }
        months.setdefault(month, []).append(values)

    partitions = []
    for month, values in sorted(months.items()):
        stream = io.BytesIO()
        values.sort(key=lambda row: (row["session"], row["instrument_id"]))
        pq.write_table(
            pa.Table.from_pylist(values, schema=BAR_FIELDS), stream, compression="zstd"
        )
        partitions.append(
            {
                "month": month,
                "rows": len(values),
                "data": base64.b64encode(stream.getvalue()).decode("ascii"),
            }
        )
    return partitions


def calculate(request: dict) -> dict:
    cutoff = datetime.fromisoformat(request["as_of"])
    calendar = request["calendar"]
    closed = {
        session["date"]
        for session in calendar
        if datetime.fromisoformat(session["closes_at"]) <= cutoff
    }
    snapshots = {}
    failures = {}
    confirmed_bars = []
    started = time.perf_counter()
    for instrument in request["instruments"]:
        identity = instrument["id"]
        try:
            history = analyze(
                instrument["bars"],
                as_of=request["as_of"],
                calendar=calendar,
                benchmark_bars=request.get("benchmark_bars"),
            )
            snapshots[identity] = history["snapshots"]
        except (KeyError, TypeError, ValueError, OverflowError):
            failures[identity] = "feature_input_invalid"
            continue
        confirmed_bars.extend(
            bar
            for bar in instrument["bars"]
            if bar["session"] in closed
            and datetime.fromisoformat(bar["available_at"]) <= cutoff
        )
    return {
        "snapshots": snapshots,
        "failures": failures,
        "partitions": partition_bars(confirmed_bars),
        "elapsedMs": round((time.perf_counter() - started) * 1000),
    }


if __name__ == "__main__":
    print(
        json.dumps(
            calculate(json.load(sys.stdin)), allow_nan=False, separators=(",", ":")
        )
    )
