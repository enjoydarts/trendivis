"""Causal daily feature calculations with explicit seeds and missing-data rules."""

import numpy as np
import pandas as pd

FEATURE_VERSION = "features-v03-local-v1"
SMA_PERIODS = (5, 20, 25, 50, 75, 200)
EMA_PERIODS = (12, 26, 50)
DONCHIAN_PERIODS = (20, 55)
ROC_PERIODS = (5, 20, 60)
COMPARISON_PERIODS = (20, 60)
DRAWDOWN_PERIODS = (60, 252)
PRICE_COLUMNS = ["open", "high", "low", "close"]
FEATURE_COLUMNS = (
    *(f"sma_{period}" for period in SMA_PERIODS),
    *(f"ema_{period}" for period in EMA_PERIODS),
    "rsi_14",
    "macd_line",
    "macd_signal",
    "macd_hist",
    "adx_14",
    "di_plus_14",
    "di_minus_14",
    "supertrend",
    "stoch_k",
    "stoch_d",
    "bb_upper",
    "bb_mid",
    "bb_lower",
    "bb_width",
    "atr_14",
    "atr_pct",
    "obv",
    "mfi_14",
    "rvol_20",
    *(
        f"donchian_{side}_{period}"
        for period in DONCHIAN_PERIODS
        for side in ("high", "low")
    ),
    "high_252",
    "low_252",
    *(f"roc_{period}" for period in ROC_PERIODS),
    *(f"return_{period}_pct" for period in COMPARISON_PERIODS),
    *(f"relative_strength_{period}" for period in COMPARISON_PERIODS),
    *(f"max_drawdown_{period}" for period in DRAWDOWN_PERIODS),
)


def _smooth(values: pd.Series, period: int, alpha: float) -> pd.Series:
    """Seed the recursion with the first full SMA, including after a missing value."""
    output = np.full(len(values), np.nan)
    count = 0
    total = 0.0
    state = float("nan")
    for row, value in enumerate(values.to_numpy()):
        if not np.isfinite(value):
            count = 0
            total = 0.0
            state = float("nan")
        elif count < period:
            count += 1
            total += value
            if count == period:
                state = total / period
        else:
            state += (value - state) * alpha
        output[row] = state
    return pd.Series(output, index=values.index)


def _wilder(values: pd.Series, period: int = 14) -> pd.Series:
    return _smooth(values, period, 1 / period)


def _ratio(numerator: pd.Series, denominator: pd.Series) -> pd.Series:
    return numerator / denominator.mask(denominator == 0)


def _true_range(bars: pd.DataFrame) -> pd.Series:
    previous = bars.close.shift()
    return pd.concat(
        [
            bars.high - bars.low,
            (bars.high - previous).abs(),
            (bars.low - previous).abs(),
        ],
        axis=1,
    ).max(axis=1)


def _momentum(bars: pd.DataFrame, true_range: pd.Series) -> dict[str, pd.Series]:
    change = bars.close.diff()
    gain = _wilder(change.clip(lower=0))
    loss = _wilder(-change.clip(upper=0))
    total = gain + loss
    rsi = (100 * _ratio(gain, total)).mask(total == 0, 50)

    up = bars.high.diff()
    down = -bars.low.diff()
    up_move = up.where((up > 0) & (up > down), 0).where(up.notna())
    down_move = down.where((down > 0) & (down > up), 0).where(down.notna())
    plus = _wilder(up_move)
    minus = _wilder(down_move)
    # Directional movement needs a prior session, unlike standalone ATR.
    directional_range = _wilder(true_range.where(up.notna()))
    dx = 100 * _ratio((plus - minus).abs(), plus + minus)
    dx = dx.mask((plus + minus == 0) | (directional_range == 0), 0)
    return {
        "rsi_14": rsi,
        "di_plus_14": (100 * _ratio(plus, directional_range)).mask(
            directional_range == 0, 0
        ),
        "di_minus_14": (100 * _ratio(minus, directional_range)).mask(
            directional_range == 0, 0
        ),
        "adx_14": _wilder(dx),
    }


def _supertrend(bars: pd.DataFrame, true_range: pd.Series) -> pd.Series:
    center = (bars.high + bars.low) / 2
    offset = 3 * _wilder(true_range, 10)
    upper = (center + offset).to_numpy(copy=True)
    lower = (center - offset).to_numpy(copy=True)
    close = bars.close.to_numpy()
    output = np.full(len(bars), np.nan)
    trend_up = True
    for row in range(9, len(bars)):
        if row > 9:
            if upper[row] > upper[row - 1] and close[row - 1] <= upper[row - 1]:
                upper[row] = upper[row - 1]
            if lower[row] < lower[row - 1] and close[row - 1] >= lower[row - 1]:
                lower[row] = lower[row - 1]
            if trend_up:
                trend_up = close[row] >= lower[row]
            else:
                trend_up = close[row] > upper[row]
        output[row] = lower[row] if trend_up else upper[row]
    return pd.Series(output, index=bars.index)


def _volume_features(bars: pd.DataFrame) -> dict[str, pd.Series]:
    volume = bars.volume
    available = volume.notna()
    direction = np.sign(bars.close.diff()).where(available.shift(fill_value=False), 1)
    obv = (direction * volume).groupby((~available).cumsum()).cumsum()

    typical = (bars.high + bars.low + bars.close) / 3
    change = typical.diff()
    flow = typical * volume
    positive = (
        flow.where(change > 0, 0).where(available & change.notna()).rolling(14).sum()
    )
    negative = (
        flow.where(change < 0, 0).where(available & change.notna()).rolling(14).sum()
    )
    return {
        "obv": obv,
        "mfi_14": 100 * _ratio(positive, positive + negative),
        "rvol_20": _ratio(volume, volume.shift().rolling(20).mean()),
    }


def _return_percent(close: pd.Series, period: int) -> pd.Series:
    return 100 * (_ratio(close, close.shift(period)) - 1)


def _drawdown(window: np.ndarray) -> float:
    peak = np.maximum.accumulate(window)
    return float((window / peak - 1).min() * 100)


def _calculate_segment(bars: pd.DataFrame, benchmark: pd.Series) -> pd.DataFrame:
    close = bars.close
    features = {f"sma_{period}": close.rolling(period).mean() for period in SMA_PERIODS}
    features.update(
        {
            f"ema_{period}": _smooth(close, period, 2 / (period + 1))
            for period in EMA_PERIODS
        }
    )
    macd = features["ema_12"] - features["ema_26"]
    signal = _smooth(macd, 9, 2 / 10)
    middle = features["sma_20"]
    band_offset = 2 * close.rolling(20).std(ddof=0)
    true_range = _true_range(bars)
    atr = _wilder(true_range)
    low_14 = bars.low.rolling(14).min()
    high_14 = bars.high.rolling(14).max()
    stoch_k = (100 * _ratio(close - low_14, high_14 - low_14)).rolling(3).mean()
    features.update(
        {
            "macd_line": macd,
            "macd_signal": signal,
            "macd_hist": macd - signal,
            "bb_mid": middle,
            "bb_upper": middle + band_offset,
            "bb_lower": middle - band_offset,
            "bb_width": _ratio(2 * band_offset, middle),
            "atr_14": atr,
            "atr_pct": 100 * _ratio(atr, close),
            "stoch_k": stoch_k,
            "stoch_d": stoch_k.rolling(3).mean(),
            "supertrend": _supertrend(bars, true_range),
            "high_252": bars.high.rolling(252).max(),
            "low_252": bars.low.rolling(252).min(),
        }
    )
    features.update(_momentum(bars, true_range))
    features.update(_volume_features(bars))
    for period in DONCHIAN_PERIODS:
        features[f"donchian_high_{period}"] = bars.high.shift().rolling(period).max()
        features[f"donchian_low_{period}"] = bars.low.shift().rolling(period).min()
    for period in ROC_PERIODS:
        features[f"roc_{period}"] = _return_percent(close, period)
    for period in COMPARISON_PERIODS:
        stock_return = features[f"roc_{period}"]
        benchmark_return = _return_percent(benchmark, period).where(
            benchmark.rolling(period + 1).count().eq(period + 1)
        )
        features[f"return_{period}_pct"] = stock_return
        features[f"relative_strength_{period}"] = stock_return - benchmark_return
    for period in DRAWDOWN_PERIODS:
        features[f"max_drawdown_{period}"] = close.rolling(period).apply(
            _drawdown, raw=True
        )
    return pd.DataFrame(features, columns=FEATURE_COLUMNS)


def _price_values(bars: pd.DataFrame) -> pd.DataFrame:
    numeric = bars[PRICE_COLUMNS + ["volume"]].apply(pd.to_numeric).astype("float64")
    numeric = numeric.where(np.isfinite(numeric))
    prices = numeric[PRICE_COLUMNS]
    if (prices <= 0).any().any() or (numeric.volume < 0).any():
        raise ValueError("OHLC prices must be positive and volume must be nonnegative")
    highest = numeric[["open", "close", "low"]].max(axis=1)
    lowest = numeric[["open", "close", "high"]].min(axis=1)
    if (numeric.high < highest).any() or (numeric.low > lowest).any():
        raise ValueError("OHLC high and low do not enclose the observed prices")
    return numeric.reset_index(drop=True)


def _benchmark_on_sessions(
    bars: pd.DataFrame, dates: pd.DatetimeIndex, benchmark_close: pd.Series | None
) -> pd.Series:
    if benchmark_close is None:
        return pd.Series(np.nan, index=pd.RangeIndex(len(bars)))
    if not benchmark_close.index.is_unique:
        raise ValueError("Benchmark sessions must be unique")
    if benchmark_close.index.equals(bars.index) and pd.api.types.is_numeric_dtype(
        bars.index
    ):
        aligned = benchmark_close
    else:
        if pd.api.types.is_numeric_dtype(benchmark_close.index):
            raise ValueError(
                "Benchmark must provide session dates or the matching bar index"
            )
        benchmark_dates = pd.DatetimeIndex(
            pd.to_datetime(benchmark_close.index)
        ).normalize()
        if benchmark_dates.hasnans or not benchmark_dates.is_unique:
            raise ValueError("Benchmark sessions must have unique, nonempty dates")
        aligned = benchmark_close.set_axis(benchmark_dates).reindex(dates)
    values = pd.to_numeric(aligned).astype("float64").reset_index(drop=True)
    return values.where(np.isfinite(values) & (values > 0))


def calculate_features(
    bars: pd.DataFrame, benchmark_close: pd.Series | None = None
) -> pd.DataFrame:
    """Return feature columns on the input index for one ascending daily price basis.

    Supply benchmark closes with session dates or an identical numeric bar index.
    Missing OHLC restarts the price lookback. Missing volume affects only
    volume features. Session labels represent the market date, without timezones.
    """
    required = set(PRICE_COLUMNS + ["date", "volume"])
    if not required.issubset(bars.columns):
        raise ValueError(
            f"Missing daily bar columns: {sorted(required - set(bars.columns))}"
        )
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

    numeric = _price_values(bars)
    benchmark = _benchmark_on_sessions(bars, dates, benchmark_close)
    valid = numeric[PRICE_COLUMNS].notna().all(axis=1)
    result = pd.DataFrame(np.nan, index=numeric.index, columns=FEATURE_COLUMNS)
    for _, segment in numeric.loc[valid].groupby((~valid).cumsum()):
        features = _calculate_segment(segment, benchmark.loc[segment.index])
        result.loc[segment.index] = features
    return result.where(np.isfinite(result)).set_axis(bars.index)
