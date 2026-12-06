"""Exercise the OpenBB V5 wrapper with synthetic bars and no data provider."""

from collections.abc import Callable
from datetime import date
from inspect import signature
from math import isfinite
from typing import Any

import pandas as pd

from .fixtures import bars_from_closes, divergence_bars, ohlcv
from .parity import _crossovers

OHLCV_COLUMNS = ["date", "open", "high", "low", "close", "volume"]
DIVERGENCE_COLUMNS = {
    "confirmation_date",
    "prior_swing_date",
    "kind",
    "price_at_prior",
    "price_at_confirmation",
    "indicator_at_prior",
    "indicator_at_confirmation",
    "strength",
}
DIVERGENCE_KINDS = {
    "regular_bullish",
    "regular_bearish",
    "hidden_bullish",
    "hidden_bearish",
}
CROSSING_FLAGS = {
    "crossed_into_overbought",
    "crossed_into_oversold",
    "crossed_out_of_overbought",
    "crossed_out_of_oversold",
}


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _records(result: Any) -> list[dict[str, Any]]:
    values = result.results
    if isinstance(values, list):
        return [value.model_dump(mode="json") for value in values]
    return [values.model_dump(mode="json")]


def _warnings(result: Any) -> list[dict[str, Any]]:
    return [item.model_dump(mode="json") for item in result.warnings or []]


def _date_string(value: Any) -> str:
    return pd.Timestamp(value).date().isoformat()


def _summarize(
    command: Callable[..., Any],
    result: Any,
    columns: set[str],
    *,
    date_columns: tuple[str, ...] = (),
    allowed_dates: set[str] | None = None,
    enums: dict[str, set[str]] | None = None,
    boolean_columns: set[str] | None = None,
) -> dict[str, Any]:
    records = _records(result)
    _require(bool(records), f"{command.__name__}: positive fixture returned no rows")
    for record in records:
        _require(
            columns <= record.keys(),
            f"{command.__name__}: missing {columns - record.keys()}",
        )
        for column in date_columns:
            value = _date_string(record[column])
            _require(
                allowed_dates is None or value in allowed_dates,
                f"{command.__name__}: unexpected {column} {value}",
            )
        for column, choices in (enums or {}).items():
            _require(
                record[column] in choices,
                f"{command.__name__}: unexpected {column} {record[column]!r}",
            )
        for column in boolean_columns or ():
            _require(
                isinstance(record[column], bool),
                f"{command.__name__}: {column} is not boolean",
            )
    return {
        "signature": str(signature(command)),
        "rows": len(records),
        "columns": sorted(records[0]),
        "sample": records[:2],
        "enums": {
            column: sorted({record[column] for record in records})
            for column in enums or {}
        },
        "warnings": _warnings(result),
    }


def _flat_bars(bars: pd.DataFrame) -> pd.DataFrame:
    return bars.assign(open=100.0, high=100.0, low=100.0, close=100.0)


def _events_on_flat_data(result: Any) -> dict[str, Any]:
    from openbb_core.app.model.abstract.error import OpenBBError

    records = _records(result)
    _require(not records, "flat OHLC fixture produced an event")
    observation: dict[str, Any] = {"rows": len(records), "warnings": _warnings(result)}
    try:
        frame = result.to_df()
    except OpenBBError as exc:
        if str(exc) != "Results not found.":
            raise
        observation["to_df_error"] = {"type": type(exc).__name__, "message": str(exc)}
    else:
        _require(frame.empty, "empty event result converted to a nonempty DataFrame")
        observation["to_df_columns"] = list(frame.columns)
        observation["to_df_index"] = frame.index.name
    return observation


def _divergence_observations(
    command: Callable[..., Any],
    bars: pd.DataFrame,
    params: dict[str, Any],
) -> list[dict[str, Any]]:
    seen = {}
    # The oscillator requires its full window before the signal is eligible.
    for count in range(params["indicator_length"] + 1, len(bars) + 1):
        prefix = bars.iloc[:count]
        as_of = _date_string(prefix["date"].iloc[-1])
        for event in _records(command(data=prefix.copy(), **params)):
            confirm = _date_string(event["confirmation_date"])
            prior = _date_string(event["prior_swing_date"])
            _require(
                prior < confirm <= as_of,
                f"invalid divergence dates: {prior}, {confirm}, {as_of}",
            )
            strength = event["strength"]
            _require(
                isfinite(strength) and 0 <= strength <= 1,
                f"invalid divergence strength {strength!r}",
            )
            key = (prior, confirm, event["kind"])
            seen.setdefault(
                key,
                {
                    "prior_swing_date": prior,
                    "confirmation_date": confirm,
                    "kind": event["kind"],
                    "first_observed_as_of": as_of,
                    "observed_after_swing": as_of > confirm,
                },
            )
    _require(bool(seen), "divergence fixture produced no events across input prefixes")
    return list(seen.values())


def _indicator_join(technical: Any, bars: pd.DataFrame) -> dict[str, Any]:
    input_bars = bars.assign(probe_unused_feature=-999.0)
    result = technical.rsi(data=input_bars, length=14)
    frame = result.to_df()
    index_name = frame.index.name
    frame = frame.reset_index() if index_name == "date" else frame
    _require(
        set(frame.columns) == {"date", "rsi"},
        f"unexpected RSI columns {list(frame.columns)}",
    )
    frame = frame.assign(date=frame["date"].map(_date_string))
    normalized = input_bars.assign(date=input_bars["date"].map(_date_string))
    _require(
        set(frame["date"]) <= set(normalized["date"]),
        "RSI returned an unknown input date",
    )
    joined = normalized.merge(frame, on="date", how="left", validate="one_to_one")
    _require(bool(joined["rsi"].notna().any()), "RSI join yielded no computed values")
    return {
        "input_rows": len(bars),
        "joined_rows": len(joined),
        "indicator_rows": len(frame),
        "indicator_columns": list(frame.columns),
        "to_df_index": index_name,
        "raw_columns_in_output": sorted(set(OHLCV_COLUMNS[1:]) & set(frame.columns)),
        "unused_columns_in_output": "probe_unused_feature" in frame,
        "first_input_date": normalized["date"].iloc[0],
        "first_computed_date": frame.loc[frame["rsi"].notna(), "date"].iloc[0],
        "null_rows_after_join": int(joined["rsi"].isna().sum()),
        "warnings": _warnings(result),
    }


def run_openbb_checks() -> dict[str, object]:
    """Return observed API contracts. Fixture or API failures propagate to the caller."""
    from openbb import obb

    bars = ohlcv()
    divergence = divergence_bars()
    # With the fixture's one-unit wick, a one-unit close change merely touches the band.
    breakout_bars = bars_from_closes([100.0] * 25 + [103.0, 106.0, 100.0, 94.0, 90.0])
    technical = obb.technical
    signals = technical.signals
    anchor = bars.loc[bars["close"].idxmax(), "date"]
    as_of = _date_string(anchor)
    all_dates = {_date_string(value) for value in bars["date"]}
    divergence_dates = {_date_string(value) for value in divergence["date"]}
    crossover_params = {"fast_length": 25, "slow_length": 75, "mamode": "sma"}
    breakout_params = {"method": "donchian", "length": 20}
    divergence_params = {
        "indicator": "rsi",
        "indicator_length": 14,
        "lookback": 90,
        "min_swing_distance": 5,
    }
    dated = {"date_columns": ("date",), "allowed_dates": all_dates}

    crossover = signals.crossovers(data=bars.copy(), **crossover_params)
    us_crossover = signals.crossovers(
        data=bars.copy(), fast_length=50, slow_length=200, mamode="sma"
    )
    breakout = signals.breakouts(data=breakout_bars.copy(), **breakout_params)
    divergence_result = signals.divergences(data=divergence.copy(), **divergence_params)
    candle_bars = bars.iloc[:3].copy()
    candle_bars.loc[1, ["open", "high", "low", "close"]] = [100.0, 101.1, 97.0, 101.0]
    candles = signals.candlestick_patterns(
        data=candle_bars.copy(), patterns=["doji", "hammer"]
    )
    oscillator = signals.oscillator_signals(
        data=bars.copy(),
        indicator="rsi",
        length=14,
        overbought_threshold=70.0,
        oversold_threshold=30.0,
    )
    regime = signals.regime(
        data=bars.copy(),
        adx_length=14,
        choppiness_length=14,
        adx_trend_threshold=25.0,
        choppiness_range_threshold=61.8,
    )
    catalog = technical.indicators(category="all")
    multi = technical.multi(
        data=bars.copy(),
        indicators=[
            {"indicator": "rsi", "params": {"length": 14}},
            {"indicator": "atr", "params": {"length": 14}},
        ],
    )
    mirrored = bars_from_closes((200 - bars["close"]).tolist())
    basket = pd.concat(
        [bars.assign(symbol="SYNTH_A"), mirrored.assign(symbol="SYNTH_B")],
        ignore_index=True,
    )
    screen_params = {
        "combine": "and",
        "conditions": [
            {
                "indicator": "rsi",
                "column": "rsi",
                "operator": "gte",
                "value": 70.0,
                "indicator_params": {"length": 14},
            },
        ],
    }
    prefix = basket.loc[basket["date"] <= anchor].copy()
    # OpenBB may normalize the passed DataFrame in place. Use a disposable copy.
    screen_input = basket.copy()
    input_date_dtype = str(screen_input["date"].dtype)
    screen = technical.screen(
        data=screen_input, as_of_date=date.fromisoformat(as_of), **screen_params
    )
    output_date_dtype = str(screen_input["date"].dtype)
    screen_prefix = technical.screen(data=prefix, **screen_params)
    screen_latest = technical.screen(data=basket.copy(), **screen_params)
    commands = {
        "crossovers": _summarize(
            signals.crossovers,
            crossover,
            {"date", "direction", "fast_value", "slow_value", "price", "distance"},
            enums={"direction": {"bullish", "bearish"}},
            **dated,
        ),
        "breakouts": _summarize(
            signals.breakouts,
            breakout,
            {"date", "direction", "band", "price", "magnitude", "bars_in_range"},
            date_columns=("date",),
            allowed_dates={_date_string(value) for value in breakout_bars["date"]},
            enums={"direction": {"upside", "downside"}},
        ),
        "divergences": _summarize(
            signals.divergences,
            divergence_result,
            DIVERGENCE_COLUMNS,
            date_columns=("confirmation_date", "prior_swing_date"),
            allowed_dates=divergence_dates,
            enums={"kind": DIVERGENCE_KINDS},
        ),
        "candlestick_patterns": _summarize(
            signals.candlestick_patterns,
            candles,
            {"date", "pattern", "direction", "confidence"},
            enums={"direction": {"bullish", "bearish", "neutral"}},
            **dated,
        ),
        "oscillator_signals": _summarize(
            signals.oscillator_signals,
            oscillator,
            {"date", "value", "regime", *CROSSING_FLAGS},
            enums={"regime": {"overbought", "oversold", "neutral"}},
            boolean_columns=CROSSING_FLAGS,
            **dated,
        ),
        "regime": _summarize(
            signals.regime,
            regime,
            {"date", "adx", "choppiness", "regime", "regime_changed"},
            enums={"regime": {"strong_trend", "weak_trend", "ranging", "transition"}},
            boolean_columns={"regime_changed"},
            **dated,
        ),
        "indicators": _summarize(technical.indicators, catalog, {"indicators"}),
        "multi": _summarize(technical.multi, multi, {"date", "values"}, **dated),
        "screen": _summarize(
            technical.screen,
            screen,
            {"symbol", "as_of_date", "matched_conditions", "values"},
            date_columns=("as_of_date",),
            allowed_dates={as_of},
            enums={"symbol": {"SYNTH_A", "SYNTH_B"}},
        ),
    }
    catalog_entries = _records(catalog)[0]["indicators"]
    commands["indicators"]["sample"] = [{"indicators": catalog_entries[:2]}]
    commands["indicators"]["entries"] = len(catalog_entries)
    _require(bool(catalog_entries), "indicator catalogue is empty")
    multi_keys = {key for record in _records(multi) for key in record["values"]}
    commands["multi"]["value_keys"] = sorted(multi_keys)
    _require(
        {"rsi.rsi", "atr.atr"} <= multi_keys,
        f"unexpected multi indicator keys {multi_keys}",
    )
    screen_matches = _records(screen)
    prefix_matches = _records(screen_prefix)
    latest_matches = _records(screen_latest)
    _require(
        screen_matches == prefix_matches,
        "screen's as-of selection differs from its physical prefix",
    )
    _require(
        [match["symbol"] for match in screen_matches] == ["SYNTH_A"]
        and not latest_matches,
        "screen did not distinguish the prefix from the later observations",
    )
    local_market_crossovers = {
        market: {
            direction: [_date_string(bars.loc[index, "date"]) for index in indices]
            for direction, indices in _crossovers(bars, fast, slow).items()
        }
        for market, fast, slow in [("JP", 25, 75), ("US", 50, 200)]
    }

    flat = _flat_bars(bars)
    return {
        "commands": commands,
        "market_crossovers": {"JP": _records(crossover), "US": _records(us_crossover)},
        "local_market_crossovers": local_market_crossovers,
        "candle_events": _records(candles),
        "screen_as_of": {
            "anchor": as_of,
            "input_date_dtype_before_call": input_date_dtype,
            "input_date_dtype_after_call": output_date_dtype,
            "anchor_matches": screen_matches,
            "prefix_matches": prefix_matches,
            "latest_matches": latest_matches,
        },
        "empty_events": {
            "crossovers": _events_on_flat_data(
                signals.crossovers(data=flat.copy(), **crossover_params)
            ),
            "breakouts": _events_on_flat_data(
                signals.breakouts(data=flat.copy(), **breakout_params)
            ),
        },
        "indicator_join": _indicator_join(technical, bars),
        "divergence_observations": _divergence_observations(
            signals.divergences, divergence, divergence_params
        ),
    }
