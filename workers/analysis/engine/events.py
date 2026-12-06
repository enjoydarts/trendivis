"""Causal one-session crossover and breakout primitives for daily feature inputs."""

import numpy as np
import pandas as pd

CROSSOVER_PERIODS = {"JP": (25, 75), "US": (50, 200)}
OHLC_COLUMNS = ["open", "high", "low", "close"]
DONCHIAN_HIGH = "donchian_high_20"
DONCHIAN_LOW = "donchian_low_20"
RELATIVE_VOLUME = "rvol_20"
BREAKOUT_RVOL = 1.5


def detect_events(
    bars: pd.DataFrame, features: pd.DataFrame, market: str
) -> list[dict[str, str]]:
    """Return newly true conditions on market session dates in ascending order.

    A fresh breakout requires a strictly breached band today and an observed
    prior session that did not breach its own band in the same direction.
    Features and OHLC must describe the same sessions on a common price basis.
    """
    if market not in CROSSOVER_PERIODS:
        raise ValueError("Market must be JP or US")
    if not bars.index.equals(features.index):
        raise ValueError("Daily bars and features must have matching rows")
    if not {"date", *OHLC_COLUMNS}.issubset(bars.columns):
        raise ValueError("Daily bars must contain date and OHLC columns")
    if pd.api.types.is_numeric_dtype(bars.date):
        raise ValueError("Daily bars require calendar dates")
    dates = pd.DatetimeIndex(pd.to_datetime(bars.date)).normalize()
    if (
        dates.hasnans
        or dates.tz is not None
        or not dates.is_monotonic_increasing
        or not dates.is_unique
    ):
        raise ValueError(
            "Daily bar dates must be unique, timezone-free, and strictly ascending"
        )

    fast, slow = CROSSOVER_PERIODS[market]
    fast_key, slow_key = f"sma_{fast}", f"sma_{slow}"
    required = [fast_key, slow_key, DONCHIAN_HIGH, DONCHIAN_LOW, RELATIVE_VOLUME]
    if not set(required).issubset(features.columns):
        raise ValueError(
            "SMA, prior Donchian bands, and RVOL feature columns are required"
        )

    prices = bars[OHLC_COLUMNS].astype("float64")
    current_and_prior_observed = np.isfinite(prices).all(axis=1)
    current_and_prior_observed &= current_and_prior_observed.shift(fill_value=False)
    data = features[required].astype("float64")
    data = data.where(np.isfinite(data))

    fast_minus_slow = data[fast_key] - data[slow_key]
    previous_difference = fast_minus_slow.shift()
    close = prices.close
    previous_close = close.shift()
    previous_high_band = data[DONCHIAN_HIGH].shift()
    previous_low_band = data[DONCHIAN_LOW].shift()
    eligible_volume = data[RELATIVE_VOLUME] >= BREAKOUT_RVOL
    conditions = (
        ("crossover", "bull", (fast_minus_slow > 0) & (previous_difference <= 0)),
        ("crossover", "bear", (fast_minus_slow < 0) & (previous_difference >= 0)),
        (
            "breakout",
            "bull",
            (close > data[DONCHIAN_HIGH])
            & (previous_close <= previous_high_band)
            & eligible_volume,
        ),
        (
            "breakout",
            "bear",
            (close < data[DONCHIAN_LOW])
            & (previous_close >= previous_low_band)
            & eligible_volume,
        ),
    )
    events = [
        {"session": session.date().isoformat(), "kind": kind, "direction": direction}
        for kind, direction, matched in conditions
        for session in dates[(matched & current_and_prior_observed).to_numpy()]
    ]
    return sorted(events, key=lambda event: event["session"])
