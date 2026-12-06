import unittest
from math import sqrt

import pandas as pd

from engine import FEATURE_VERSION, calculate_features
from phase0.fixtures import bars_from_closes, ohlcv


class FeatureTests(unittest.TestCase):
    def test_matches_typescript_indicator_seed_and_warmup(self):
        result = calculate_features(bars_from_closes(list(range(10, 230))))
        self.assertEqual(FEATURE_VERSION, "features-v03-local-v1")
        self.assertTrue(pd.isna(result.ema_12.iloc[10]))
        self.assertEqual(result.ema_12.iloc[11], 15.5)
        self.assertEqual(result.sma_20.iloc[19], 19.5)
        self.assertAlmostEqual(result.bb_upper.iloc[19], 19.5 + 2 * sqrt(33.25))
        self.assertAlmostEqual(result.bb_width.iloc[19], 4 * sqrt(33.25) / 19.5)
        self.assertTrue(pd.isna(result.rsi_14.iloc[13]))
        self.assertEqual(result.rsi_14.iloc[14], 100)
        self.assertEqual(result.macd_line.iloc[25], 7)
        self.assertTrue(pd.isna(result.macd_signal.iloc[32]))
        self.assertEqual(result.macd_signal.iloc[33], 7)
        self.assertEqual(result.macd_hist.iloc[33], 0)
        self.assertEqual(result.atr_14.iloc[13], 2)
        self.assertAlmostEqual(result.atr_pct.iloc[13], 200 / 23)
        self.assertEqual(result.adx_14.iloc[27], 100)
        self.assertAlmostEqual(result.di_plus_14.iloc[14], 50)
        self.assertEqual(result.di_minus_14.iloc[14], 0)

    def test_normalization_preserves_labels_and_feature_registry(self):
        bars = ohlcv().set_axis(pd.RangeIndex(500, 840))
        features = calculate_features(bars)
        self.assertTrue(features.index.equals(bars.index))
        self.assertEqual(features.index.name, bars.index.name)
        self.assertGreaterEqual(len(features.columns), 40)
        self.assertTrue(features.relative_strength_20.isna().all())
        self.assertTrue(pd.isna(features.high_252.iloc[250]))
        self.assertEqual(features.high_252.iloc[251], bars.high.iloc[:252].max())
        self.assertTrue(pd.isna(features.donchian_high_55.iloc[54]))
        self.assertEqual(features.donchian_high_55.iloc[55], bars.high.iloc[:55].max())
        self.assertEqual(features.roc_20.iloc[260], features.return_20_pct.iloc[260])

    def test_prefix_results_equal_full_history_through_cutoff(self):
        bars = ohlcv()
        benchmark = pd.Series(
            bars.close.to_numpy() * 3, index=pd.DatetimeIndex(bars.date)
        )
        full = calculate_features(bars, benchmark)
        self.assertAlmostEqual(full.relative_strength_20.iloc[256], 0)
        for length in (1, 19, 34, 52, 221, 270, len(bars)):
            with self.subTest(length=length):
                prefix = calculate_features(bars.iloc[:length], benchmark)
                pd.testing.assert_frame_equal(
                    prefix, full.iloc[:length], check_exact=False
                )

    def test_missing_prices_break_lookback_and_volume_stays_optional(self):
        bars = ohlcv()
        bars.loc[30, "close"] = None
        bars.loc[54, "volume"] = None
        result = calculate_features(bars)
        self.assertTrue(result.iloc[30].isna().all())
        self.assertTrue(pd.isna(result.ema_12.iloc[41]))
        self.assertEqual(result.ema_12.iloc[42], 100)
        self.assertEqual(result.rsi_14.iloc[45], 50)
        self.assertEqual(result.adx_14.iloc[58], 0)
        self.assertTrue(pd.isna(result.donchian_high_20.iloc[50]))
        self.assertEqual(result.donchian_high_20.iloc[51], 101)
        self.assertTrue(pd.isna(result.rvol_20.iloc[54]))
        self.assertTrue(pd.isna(result.rvol_20.iloc[74]))
        self.assertEqual(result.rvol_20.iloc[75], 1)
        self.assertTrue(pd.isna(result.obv.iloc[54]))
        self.assertEqual(result.obv.iloc[55], 1000)
        self.assertEqual(result.sma_20.iloc[54], 100)
        zero = calculate_features(bars.assign(volume=0))
        self.assertTrue(zero.rvol_20.isna().all())
        self.assertTrue(zero.mfi_14.isna().all())

    def test_uses_prior_windows_and_consecutive_benchmark_closes(self):
        bars = bars_from_closes([100] * 25 + [104] * 40)
        bars.loc[25, ["high", "volume"]] = [115, 2000]
        benchmark = pd.Series(100.0, index=bars.index)
        benchmark.iloc[24] = None
        result = calculate_features(bars, benchmark)
        self.assertEqual(result.donchian_high_20.iloc[25], 101)
        self.assertEqual(result.rvol_20.iloc[25], 2)
        self.assertTrue(pd.isna(result.relative_strength_20.iloc[26]))
        self.assertAlmostEqual(result.relative_strength_20.iloc[45], 0)

    def test_additional_indicators_are_bounded_and_drawdown_is_peak_ordered(self):
        bars = bars_from_closes([100] * 58 + [120, 60, 70, 90])
        result = calculate_features(bars)
        self.assertAlmostEqual(result.max_drawdown_60.iloc[59], -50)
        self.assertAlmostEqual(result.max_drawdown_60.iloc[-1], -50)
        for key in ("stoch_k", "stoch_d", "mfi_14"):
            self.assertTrue(result[key].dropna().between(0, 100).all())
            self.assertFalse(result[key].dropna().empty)
        self.assertTrue(pd.isna(result.supertrend.iloc[8]))
        self.assertTrue(pd.notna(result.supertrend.iloc[9]))

    def test_rejects_duplicate_or_reversed_dates_and_invalid_ohlcv(self):
        source = ohlcv()
        invalid = [
            source.iloc[::-1],
            pd.concat([source.iloc[:1], source]),
            source.assign(high=1),
            source.assign(volume=-1),
        ]
        for bars in invalid:
            with self.subTest(example=len(bars)), self.assertRaises(ValueError):
                calculate_features(bars)
