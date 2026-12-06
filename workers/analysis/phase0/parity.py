"""Compare the pinned library with the existing TypeScript indicator contract."""

from collections.abc import Sequence
from math import isclose, sqrt

import pandas as pd
import pandas_ta as ta

from .fixtures import bars_from_closes, divergence_bars, ohlcv

RELATIVE_TOLERANCE = 1e-9
ABSOLUTE_TOLERANCE = 1e-10
MACD_COLUMNS = {
    "macd": "MACD_12_26_9",
    "macd_signal": "MACDs_12_26_9",
    "macd_histogram": "MACDh_12_26_9",
}


def _smooth(values: Sequence[float | None], period: int, alpha: float) -> pd.Series:
    """Reference for the SMA seed and recursive smoothing in core/indicators.ts."""
    seed = []
    current = None
    result = []
    for value in values:
        if value is None:
            seed.clear()
            current = None
        elif current is not None:
            current += (value - current) * alpha
        else:
            seed.append(value)
            if len(seed) == period:
                current = sum(seed) / period
        result.append(current)
    return pd.Series(result, dtype="float64")


def _typescript_reference(bars: pd.DataFrame) -> dict[str, pd.Series]:
    close = bars.close.tolist()
    high = bars.high.tolist()
    low = bars.low.tolist()
    true_range = [high[0] - low[0]]
    gains = [None]
    losses = [None]
    plus_dm = [None]
    minus_dm = [None]
    for row in range(1, len(close)):
        change = close[row] - close[row - 1]
        gains.append(max(change, 0))
        losses.append(max(-change, 0))
        true_range.append(
            max(
                high[row] - low[row],
                abs(high[row] - close[row - 1]),
                abs(low[row] - close[row - 1]),
            )
        )
        up = high[row] - high[row - 1]
        down = low[row - 1] - low[row]
        plus_dm.append(up if up > max(down, 0) else 0)
        minus_dm.append(down if down > max(up, 0) else 0)

    avg_gain = _smooth(gains, 14, 1 / 14)
    avg_loss = _smooth(losses, 14, 1 / 14)
    rsi = 100 - 100 / (1 + avg_gain / avg_loss)
    rsi = rsi.mask((avg_gain == 0) & (avg_loss == 0), 50)
    plus = _smooth(plus_dm, 14, 1 / 14)
    minus = _smooth(minus_dm, 14, 1 / 14)
    dx = 100 * abs(plus - minus) / (plus + minus)
    dx = dx.mask((plus + minus) == 0, 0)
    ema12 = _smooth(close, 12, 2 / 13)
    ema26 = _smooth(close, 26, 2 / 27)
    macd = ema12 - ema26
    signal = _smooth([None if pd.isna(value) else value for value in macd], 9, 2 / 10)
    center = bars.close.rolling(20).mean()
    deviation = bars.close.rolling(20).std(ddof=0)
    return {
        "ema_12": ema12,
        "ema_26": ema26,
        "ema_50": _smooth(close, 50, 2 / 51),
        "sma_20": center,
        "sma_50": bars.close.rolling(50).mean(),
        "sma_200": bars.close.rolling(200).mean(),
        "bb_upper": center + 2 * deviation,
        "bb_lower": center - 2 * deviation,
        "bb_width": 4 * deviation / center,
        "atr_14": _smooth(true_range, 14, 1 / 14),
        "rsi_14": rsi,
        "adx_14": _smooth(
            [None if pd.isna(value) else value for value in dx], 14, 1 / 14
        ),
        "macd": macd,
        "macd_signal": signal,
        "macd_histogram": macd - signal,
    }


def _library_indicators(
    bars: pd.DataFrame,
) -> tuple[dict[str, pd.Series], dict[str, int | None]]:
    high, low, close = bars.high, bars.low, bars.close
    macd = ta.macd(close, fast=12, slow=26, signal=9, talib=False)
    bands = ta.bbands(close, length=20, std=2, ddof=0, talib=False)
    adx = ta.adx(high, low, close, length=14, talib=False)
    center = bands["BBM_20_2"]
    results = {
        "ema_12": ta.ema(close, length=12, talib=False),
        "ema_26": ta.ema(close, length=26, talib=False),
        "ema_50": ta.ema(close, length=50, talib=False),
        "sma_20": ta.sma(close, length=20, talib=False),
        "sma_50": ta.sma(close, length=50, talib=False),
        "sma_200": ta.sma(close, length=200, talib=False),
        "bb_upper": bands["BBU_20_2"],
        "bb_lower": bands["BBL_20_2"],
        "bb_width": (bands["BBU_20_2"] - bands["BBL_20_2"]) / center,
        "atr_14": ta.atr(high, low, close, length=14, talib=False),
        "rsi_14": ta.rsi(close, length=14, talib=False),
        "adx_14": adx["ADX_14"],
    }
    results.update(
        {indicator: macd[column] for indicator, column in MACD_COLUMNS.items()}
    )
    return results, {
        column: adx[column].first_valid_index() for column in ("DMP_14", "DMN_14")
    }


def _observation(value: float) -> float | None:
    return None if pd.isna(value) or abs(value) == float("inf") else float(value)


def _comparison(expected: pd.Series, actual: pd.Series) -> dict[str, object]:
    expected_values = [_observation(value) for value in expected]
    actual_values = [_observation(value) for value in actual]
    null_rows = []
    value_rows = []
    differences = []
    for row, (reference, observed) in enumerate(
        zip(expected_values, actual_values, strict=True)
    ):
        if (reference is None) != (observed is None):
            null_rows.append(row)
        if reference is not None and observed is not None:
            differences.append(abs(reference - observed))
            if not isclose(
                reference,
                observed,
                rel_tol=RELATIVE_TOLERANCE,
                abs_tol=ABSOLUTE_TOLERANCE,
            ):
                value_rows.append(row)

    expected_first = next(
        (row for row, value in enumerate(expected_values) if value is not None), None
    )
    actual_first = next(
        (row for row, value in enumerate(actual_values) if value is not None), None
    )
    return {
        "matches": not null_rows and not value_rows,
        "different_null_rows": len(null_rows),
        "different_value_rows": len(value_rows),
        "first_null_difference_row": next(iter(null_rows), None),
        "first_value_difference_row": next(iter(value_rows), None),
        "maximum_absolute_difference": max(differences, default=None),
        "first_expected_row": expected_first,
        "first_observed_row": actual_first,
        "first_expected_value": None
        if expected_first is None
        else expected_values[expected_first],
        "first_observed_value": None
        if actual_first is None
        else actual_values[actual_first],
        "expected_last": expected_values[-1],
        "observed_last": actual_values[-1],
    }


def _prior_windows(bars: pd.DataFrame) -> pd.DataFrame:
    prior_volume = bars.volume.shift(1).rolling(20).mean()
    return pd.DataFrame(
        {
            "high": bars.high.shift(1).rolling(20).max(),
            "low": bars.low.shift(1).rolling(20).min(),
            "mean_volume": prior_volume,
            "rvol": bars.volume / prior_volume.mask(prior_volume == 0),
        }
    )


def _fresh_breakouts(bars: pd.DataFrame) -> dict[str, list[int]]:
    windows = _prior_windows(bars)
    bullish = bars.close > windows.high
    bearish = bars.close < windows.low
    eligible = windows.rvol >= 1.5
    # The immediately prior row needs a valid window to establish prior state.
    prior_window_available = windows.high.shift(1).notna()
    return {
        "bullish": list(
            bars.index[
                bullish
                & ~bullish.shift(fill_value=False)
                & eligible
                & prior_window_available
            ]
        ),
        "bearish": list(
            bars.index[
                bearish
                & ~bearish.shift(fill_value=False)
                & eligible
                & prior_window_available
            ]
        ),
    }


def _crossovers(bars: pd.DataFrame, fast: int, slow: int) -> dict[str, list[int]]:
    gap = bars.close.rolling(fast).mean() - bars.close.rolling(slow).mean()
    prior_gap = gap.shift(1)
    return {
        "bullish": list(bars.index[(gap > 0) & (prior_gap <= 0)]),
        "bearish": list(bars.index[(gap < 0) & (prior_gap >= 0)]),
    }


def _events_before(
    events: dict[str, list[int]], prefix_length: int
) -> dict[str, list[int]]:
    return {
        direction: [row for row in rows if row < prefix_length]
        for direction, rows in events.items()
    }


def _local_windows(main: pd.DataFrame) -> dict[str, object]:
    bars = bars_from_closes([100] * 20 + [101, 104, 106, 100, 109])
    bars.loc[[21, 22, 24], "volume"] = 2000
    mirrored = bars.assign(
        open=200 - bars.open,
        close=200 - bars.close,
        high=200 - bars.low,
        low=200 - bars.high,
    )
    windows = _prior_windows(bars)
    changed_today = bars.copy()
    changed_today.loc[21, ["high", "volume"]] = [150, 5000]
    changed_windows = _prior_windows(changed_today)
    zero_volume = bars.assign(volume=0.0)
    missing_volume = bars.copy()
    missing_volume.loc[1, "volume"] = float("nan")
    small_cross = bars_from_closes([100] * 10 + [102, 103, 104, 105, 94, 93, 92])
    breakout_events = _fresh_breakouts(bars)
    crossover_events = _crossovers(small_cross, 3, 5)
    return {
        "fresh_bullish_rows": breakout_events["bullish"],
        "fresh_bearish_rows": _fresh_breakouts(mirrored)["bearish"],
        "rvol_at_first_breakout": float(windows.rvol.iloc[21]),
        "today_high_and_volume_excluded_from_prior_windows": windows.iloc[
            21, :3
        ].equals(changed_windows.iloc[21, :3]),
        "all_prefixes_match": all(
            windows.iloc[:length].equals(_prior_windows(bars.iloc[:length]))
            for length in range(1, len(bars) + 1)
        ),
        "breakout_prefixes_match": all(
            _fresh_breakouts(bars.iloc[:length])
            == _events_before(breakout_events, length)
            for length in range(1, len(bars) + 1)
        ),
        "crossover_prefixes_match": all(
            _crossovers(small_cross.iloc[:length], 3, 5)
            == _events_before(crossover_events, length)
            for length in range(1, len(small_cross) + 1)
        ),
        "zero_and_missing_volume_are_unavailable": bool(
            _prior_windows(zero_volume).rvol.isna().all()
            and pd.isna(_prior_windows(missing_volume).rvol.iloc[21])
        ),
        "crossovers": {
            "3/5": crossover_events,
            "25/75": _crossovers(main, 25, 75),
            "50/200": _crossovers(main, 50, 200),
        },
    }


def _split_basis(bars: pd.DataFrame) -> dict[str, object]:
    split_row = 230
    before = bars.index < split_row
    price_columns = ["open", "high", "low", "close"]
    raw = bars.copy()
    raw.loc[before, price_columns] *= 2
    raw.loc[before, "volume"] /= 2
    adjusted = raw.copy()
    adjusted.loc[before, price_columns] /= 2
    adjusted.loc[before, "volume"] *= 2
    close_only = raw.copy()
    close_only.loc[before, "close"] /= 2
    return {
        "split_row": split_row,
        "adjusted_matches_unsplit": adjusted.equals(bars),
        "adjusted_indicators_match_unsplit": _prior_windows(adjusted).equals(
            _prior_windows(bars)
        ),
        "raw_has_mechanical_break": bool(
            raw.close.iloc[split_row] < _prior_windows(raw).low.iloc[split_row]
        ),
        "adjusted_has_mechanical_break": bool(
            adjusted.close.iloc[split_row]
            < _prior_windows(adjusted).low.iloc[split_row]
        ),
        "close_only_adjustment_is_invalid": bool(
            (close_only.close < close_only.low).any()
        ),
    }


def _divergence_confirmation() -> dict[str, object]:
    bars = divergence_bars()
    close = bars.close
    rsi = _typescript_reference(bars)["rsi_14"]
    left, right = 64, 91
    radius = 5

    def confirmed_at(prefix_length: int) -> bool:
        if prefix_length <= right + radius:
            return False
        known = close.iloc[:prefix_length]
        for pivot in (left, right):
            neighborhood = known.iloc[pivot - radius : pivot + radius + 1]
            if not (known.iloc[pivot] < neighborhood.drop(pivot)).all():
                return False
        known_rsi = _typescript_reference(bars.iloc[:prefix_length])["rsi_14"]
        return bool(
            known.iloc[right] < known.iloc[left]
            and known_rsi.iloc[right] > known_rsi.iloc[left]
        )

    full_prefix_history = [confirmed_at(length) for length in range(1, len(bars) + 1)]
    first = next((row for row, found in enumerate(full_prefix_history) if found), None)
    return {
        "price_pivot_rows": [left, right],
        "price": [float(close.iloc[left]), float(close.iloc[right])],
        "rsi": [float(rsi.iloc[left]), float(rsi.iloc[right])],
        "first_observed_row": first,
        "first_observed_date": None
        if first is None
        else bars.date.iloc[first].date().isoformat(),
        "all_earlier_prefixes_exclude_event": first is not None
        and first == right + radius,
    }


def run_parity_checks() -> dict[str, object]:
    """Return measured contract differences without modifying the direct library outputs."""
    flat = bars_from_closes([100] * 220)
    flat["volume"] = 0.0
    ramp = bars_from_closes(list(range(10, 230)))
    main = ohlcv()
    fixtures = {"flat": flat, "ramp": ramp, "market_shapes": main}
    reference = {name: _typescript_reference(bars) for name, bars in fixtures.items()}
    goldens = {
        "ema_seed": pd.isna(reference["ramp"]["ema_12"].iloc[10])
        and reference["ramp"]["ema_12"].iloc[11] == 15.5
        and reference["ramp"]["ema_12"].iloc[12] == 16.5,
        "population_bollinger_bands": pd.isna(reference["ramp"]["sma_20"].iloc[18])
        and reference["ramp"]["sma_20"].iloc[19] == 19.5
        and isclose(reference["ramp"]["bb_upper"].iloc[19], 19.5 + 2 * sqrt(33.25)),
        "macd_seed": reference["ramp"]["macd"].iloc[25] == 7
        and pd.isna(reference["ramp"]["macd_signal"].iloc[32])
        and reference["ramp"]["macd_signal"].iloc[33] == 7
        and reference["ramp"]["macd_histogram"].iloc[33] == 0,
        "wilder_atr_seed": pd.isna(reference["flat"]["atr_14"].iloc[12])
        and reference["flat"]["atr_14"].iloc[13] == 2,
        "wilder_flat_and_directional_rsi": pd.isna(reference["flat"]["rsi_14"].iloc[13])
        and reference["flat"]["rsi_14"].iloc[14] == 50
        and reference["ramp"]["rsi_14"].iloc[14] == 100,
        "wilder_flat_and_directional_adx": pd.isna(reference["flat"]["adx_14"].iloc[26])
        and reference["flat"]["adx_14"].iloc[27] == 0
        and reference["ramp"]["adx_14"].iloc[27] == 100,
    }
    library = {name: _library_indicators(bars) for name, bars in fixtures.items()}
    comparisons = {
        name: {
            indicator: _comparison(expected, library[name][0][indicator])
            for indicator, expected in indicators.items()
        }
        for name, indicators in reference.items()
    }
    actual = library["market_shapes"][0]
    macd_row = 262
    histogram = _comparison(
        actual["macd"] - actual["macd_signal"], actual["macd_histogram"]
    )
    return {
        "typescript_goldens": {rule: bool(passed) for rule, passed in goldens.items()},
        "direct_pandas_ta": {
            "tolerance": {
                "relative": RELATIVE_TOLERANCE,
                "absolute": ABSOLUTE_TOLERANCE,
            },
            "comparisons": comparisons,
            "all_match": all(
                comparison["matches"]
                for indicators in comparisons.values()
                for comparison in indicators.values()
            ),
            "macd_columns": MACD_COLUMNS.copy(),
            "macd_histogram_identity": histogram["matches"],
            "nondegenerate_macd": {
                "row": macd_row,
                "actual": {
                    key: _observation(actual[key].iloc[macd_row])
                    for key in MACD_COLUMNS
                },
                "expected": {
                    key: _observation(reference["market_shapes"][key].iloc[macd_row])
                    for key in MACD_COLUMNS
                },
            },
            "di_first_rows": {name: data[1] for name, data in library.items()},
        },
        "local_windows": _local_windows(main),
        "split_basis": _split_basis(main),
        "divergence_confirmation": _divergence_confirmation(),
    }
