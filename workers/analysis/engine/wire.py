"""The normalized daily-bar input and versioned feature snapshot boundary."""

import hashlib
import json
import re
from datetime import UTC, date, datetime
from math import isfinite
from typing import Any

import pandas as pd

from .events import detect_events
from .indicators import FEATURE_VERSION, calculate_features

IDENTITY_FIELDS = (
    "instrument_id",
    "market",
    "provider",
    "currency",
    "adjustment_policy",
)
VALUES = ("open", "high", "low", "close", "volume")
RAW_VALUES = tuple(f"{key}_raw" for key in VALUES)
REQUIRED_FIELDS = {
    *IDENTITY_FIELDS,
    *VALUES,
    "session",
    "revision",
    "available_at",
    "quality_flags",
}
ALLOWED_FIELDS = REQUIRED_FIELDS.union(RAW_VALUES, {"ingested_at"})
PRICE_BASES = {"raw", "split_adjusted", "total_return_adjusted"}
UTC_PATTERN = re.compile(
    r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)"
)
UNVERIFIED = "unverified_price_adjustment"


def _utc_instant(value: object) -> datetime:
    if not isinstance(value, str) or UTC_PATTERN.fullmatch(value) is None:
        raise ValueError("Timestamps must use UTC and up to six fractional digits")
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise ValueError("Invalid UTC timestamp") from exc


def _session_date(value: object) -> str:
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("Sessions must be ISO dates in strict ascending order")
    return value


def _market_calendar(value: object) -> dict[str, datetime]:
    if not isinstance(value, list):
        raise TypeError("calendar must contain scheduled daily closes")

    calendar = {}
    previous_date = ""
    previous_close = datetime.min.replace(tzinfo=UTC)
    for item in value:
        if not isinstance(item, dict) or item.keys() != {"date", "closes_at"}:
            raise ValueError("Calendar sessions require date and closes_at")
        session = _session_date(item["date"])
        close = _utc_instant(item["closes_at"])
        if session <= previous_date or close <= previous_close:
            raise ValueError("Calendar dates and closes must be strictly ascending")
        calendar[session] = close
        previous_date, previous_close = session, close
    return calendar


def _number(value: Any, field: str) -> float | None:
    if value is None:
        return None
    if (
        isinstance(value, bool)
        or not isinstance(value, (float, int))
        or not isfinite(value)
    ):
        raise ValueError(f"{field} must be a finite number or null")
    if value < 0 or (value == 0 and not field.startswith("volume")):
        raise ValueError(f"Invalid OHLCV value in {field}")
    return float(value)


def _check_ohlc(row: dict[str, Any], suffix: str = "") -> None:
    low, high = row.get(f"low{suffix}"), row.get(f"high{suffix}")
    middle = [row.get(f"{field}{suffix}") for field in ("open", "close")]
    if (
        (high is not None and low is not None and high < low)
        or any(
            low is not None and value is not None and value < low for value in middle
        )
        or any(
            high is not None and value is not None and value > high for value in middle
        )
    ):
        raise ValueError(f"Invalid OHLC bounds in session {row['session']}")


def _validate_series(
    values: object, calendar: dict[str, datetime]
) -> list[dict[str, Any]]:
    if not isinstance(values, list):
        raise TypeError("bars must be an array of normalized daily bars")

    previous_session = ""
    identity = None
    rows = []
    for record in values:
        if (
            not isinstance(record, dict)
            or not REQUIRED_FIELDS <= record.keys()
            or not record.keys() <= ALLOWED_FIELDS
        ):
            raise ValueError("The normalized bar has missing or unexpected fields")

        row = dict(record)
        for field in (*IDENTITY_FIELDS, "session", "revision"):
            if not isinstance(row[field], str) or not row[field].strip():
                raise ValueError(f"{field} must be a nonempty string")
        session = _session_date(row["session"])
        if session <= previous_session:
            raise ValueError("Sessions must be ISO dates in strict ascending order")
        previous_session = session
        if session not in calendar:
            raise ValueError("Bar session is outside the supplied calendar")
        if (
            row["market"] not in {"US", "JP"}
            or row["adjustment_policy"] not in PRICE_BASES
        ):
            raise ValueError(
                "The normalized bar has an unsupported market or price basis"
            )
        current = tuple(row[field] for field in IDENTITY_FIELDS)
        if identity is not None and current != identity:
            raise ValueError(
                "A series must have one instrument, provider, market, currency and price basis"
            )
        identity = current
        row["available_at"] = _utc_instant(row["available_at"]).isoformat()
        if "ingested_at" in row:
            row["ingested_at"] = _utc_instant(row["ingested_at"]).isoformat()

        flags = row["quality_flags"]
        if not isinstance(flags, list) or any(
            not isinstance(flag, str) or not flag for flag in flags
        ):
            raise ValueError("quality_flags must be an array of nonempty strings")
        flags = set(flags)
        if (
            row["adjustment_policy"] != "raw"
            and "verified_price_adjustment" not in flags
        ):
            flags.add(UNVERIFIED)
        row["quality_flags"] = sorted(flags)
        for field in (*VALUES, *RAW_VALUES):
            if field in row:
                row[field] = _number(row[field], field)
                if (
                    field in VALUES
                    and row[field] is None
                    and f"missing_{field}" not in flags
                ):
                    raise ValueError(f"A null {field} requires missing_{field}")
        _check_ohlc(row)
        _check_ohlc(row, "_raw")
        if row["adjustment_policy"] == "raw" and any(
            row[field] is not None and row.get(f"{field}_raw") not in (None, row[field])
            for field in VALUES
        ):
            raise ValueError(
                "The raw primary values disagree with the raw secondary values"
            )
        rows.append(row)
    return rows


def _visible_by_session(
    rows: list[dict[str, Any]], calendar: dict[str, datetime], cutoff: datetime
) -> dict[str, dict[str, Any]]:
    return {
        row["session"]: row
        for row in rows
        if max(calendar[row["session"]], _utc_instant(row["available_at"])) <= cutoff
    }


def _eligible_values(bar: dict[str, Any] | None) -> dict[str, Any]:
    if bar is None or UNVERIFIED in bar["quality_flags"]:
        return {}
    return bar


def _unavailable_reason(
    key: str,
    bar: dict[str, Any],
    comparison: dict[str, Any],
    prior_volume_is_zero: bool,
) -> str:
    if UNVERIFIED in bar["quality_flags"]:
        return UNVERIFIED
    if any(bar[field] is None for field in VALUES[:4]):
        return "missing_ohlc"
    if key.startswith("relative_strength_") and comparison.get("close") is None:
        return "benchmark_unavailable"
    if key in {"obv", "mfi_14", "rvol_20"} and bar["volume"] is None:
        return "missing_volume"
    if key == "rvol_20" and prior_volume_is_zero:
        return "zero_prior_volume"
    return "window_unavailable"


def analyze(
    bars: object, *, as_of: str, calendar: object, benchmark_bars: object = None
) -> dict[str, Any]:
    """Compute features and primitive events from selected daily bars at a UTC cutoff."""
    cutoff = _utc_instant(as_of)
    closes = _market_calendar(calendar)
    rows = _validate_series(bars, closes)
    benchmark = (
        [] if benchmark_bars is None else _validate_series(benchmark_bars, closes)
    )
    if rows and rows[0]["adjustment_policy"] == "total_return_adjusted":
        raise ValueError("Technical prices require a raw or split-adjusted price basis")
    if (
        rows
        and benchmark
        and any(
            rows[0][field] != benchmark[0][field] for field in ("market", "currency")
        )
    ):
        raise ValueError("The benchmark must use the same market and currency")

    visible = _visible_by_session(rows, closes, cutoff)
    if not visible:
        return {"feature_version": FEATURE_VERSION, "snapshots": [], "events": []}
    comparisons = _visible_by_session(benchmark, closes, cutoff)
    first, last = next(iter(visible)), next(reversed(visible))
    sessions = [day for day in closes if first <= day <= last]
    index = pd.Index(sessions, name="session")
    frame = pd.DataFrame(
        [
            {
                "date": day,
                **{
                    field: _eligible_values(visible.get(day)).get(field)
                    for field in VALUES
                },
            }
            for day in sessions
        ],
        index=index,
    )
    benchmark_close = None
    if benchmark:
        benchmark_close = pd.Series(
            [_eligible_values(comparisons.get(day)).get("close") for day in sessions],
            index=index,
            dtype="float64",
        )
    features = calculate_features(frame, benchmark_close)
    zero_prior_volume = frame.volume.shift().rolling(20).sum().eq(0)

    digest = hashlib.sha256()
    snapshots = []
    price_available_at = datetime.min.replace(tzinfo=UTC)
    benchmark_available_at = price_available_at
    event_times = {}
    for session in sessions:
        bar = visible.get(session)
        comparison = comparisons.get(session)
        close = closes[session]
        payload = json.dumps(
            [session, close.isoformat(), bar, comparison],
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
        digest.update(payload.encode())
        digest.update(b"\n")
        price_available_at = max(price_available_at, close)
        if comparison is not None:
            benchmark_available_at = max(
                benchmark_available_at, _utc_instant(comparison["available_at"])
            )
        if bar is None:
            continue
        price_available_at = max(price_available_at, _utc_instant(bar["available_at"]))
        event_times[session] = price_available_at.isoformat().replace("+00:00", "Z")
        available_at = max(price_available_at, benchmark_available_at)
        values = {
            key: float(value) if pd.notna(value) and isfinite(value) else None
            for key, value in features.loc[session].items()
        }
        snapshots.append(
            {
                "instrument_id": bar["instrument_id"],
                "market": bar["market"],
                "session": session,
                "available_at": available_at.isoformat().replace("+00:00", "Z"),
                "feature_version": FEATURE_VERSION,
                "input_revision": f"sha256:{digest.hexdigest()}",
                "price_basis": bar["adjustment_policy"],
                "features": values,
                "validity": {key: value is not None for key, value in values.items()},
                "unavailable_reasons": {
                    key: _unavailable_reason(
                        key,
                        bar,
                        _eligible_values(comparison),
                        bool(zero_prior_volume.loc[session]),
                    )
                    for key, value in values.items()
                    if value is None
                },
                "quality_flags": bar["quality_flags"],
            }
        )
    events = [
        {**event, "observed_at": event_times[event["session"]]}
        for event in detect_events(frame, features, rows[0]["market"])
    ]
    return {
        "feature_version": FEATURE_VERSION,
        "snapshots": snapshots,
        "events": events,
    }
