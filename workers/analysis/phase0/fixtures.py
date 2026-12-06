"""Deterministic, original synthetic prices for the Phase 0 dependency probe."""

from collections.abc import Sequence

import pandas as pd


def bars_from_closes(closes: Sequence[float]) -> pd.DataFrame:
    """Use synthetic weekdays, a one-unit spread about each close, and 1,000 shares."""
    close = pd.Series(closes, dtype="float64")
    return pd.DataFrame(
        {
            "date": pd.bdate_range("2024-01-01", periods=len(close)),
            "open": close,
            "high": close + 1,
            "low": close - 1,
            "close": close,
            "volume": 1000.0,
        }
    )


def ohlcv() -> pd.DataFrame:
    """Provide 340 rows with flat, trending, and choppy sections.

    The first rising close is at row 220, the peak is at row 254, and the
    decline reverses at row 324. The bars include volume spikes and candles
    with open away from close. Dates are labels for a fictitious exchange.
    """
    closes = (
        [100.0] * 220
        + list(range(101, 136))
        + list(range(134, 64, -1))
        + [66, 64, 68, 63, 65, 68, 64, 69, 71, 66, 70, 72, 68, 67, 70]
    )
    bars = bars_from_closes(closes)
    bars.loc[221, ["open", "low", "volume"]] = [100.0, 99.5, 2500.0]
    bars.loc[260, ["open", "high", "volume"]] = [132.0, 132.5, 2200.0]
    return bars


def divergence_bars() -> pd.DataFrame:
    """Provide a regular bullish RSI divergence with price lows at rows 64 and 91.

    Both lows have five strictly higher closes to either side. The earliest
    time the second pivot can be observed with five right-hand bars is row 96.
    """
    closes = (
        [110, 111, 109] * 18
        + [110]
        + list(range(108, 89, -2))
        + [92, 94, 96, 98, 100]
        + [100 - step / 2 for step in range(1, 23)]
        + [90, 92, 94, 96, 98, 100, 102]
    )
    return bars_from_closes(closes)
