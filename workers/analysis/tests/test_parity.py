import json
import unittest

from phase0.fixtures import divergence_bars, ohlcv
from phase0.parity import run_parity_checks


class Phase0ParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = run_parity_checks()

    def test_fixture_is_valid_synthetic_ohlcv(self):
        for bars in (ohlcv(), divergence_bars()):
            with self.subTest(length=len(bars)):
                self.assertEqual(
                    set(bars.columns),
                    {"date", "open", "high", "low", "close", "volume"},
                )
                self.assertTrue(bars.date.is_unique)
                self.assertTrue(bars.date.is_monotonic_increasing)
                self.assertTrue(
                    (bars.high >= bars[["open", "close"]].max(axis=1)).all()
                )
                self.assertTrue((bars.low <= bars[["open", "close"]].min(axis=1)).all())
                self.assertTrue((bars.volume >= 0).all())
        self.assertGreaterEqual(len(ohlcv()), 320)

    def test_direct_library_macd_maps_distinct_values(self):
        columns = self.report["direct_pandas_ta"]["macd_columns"]
        self.assertEqual(set(columns), {"macd", "macd_signal", "macd_histogram"})
        self.assertEqual(len(set(columns.values())), 3)
        self.assertTrue(self.report["direct_pandas_ta"]["macd_histogram_identity"])
        check = self.report["direct_pandas_ta"]["nondegenerate_macd"]
        self.assertEqual(len(set(check["actual"].values())), 3)
        self.assertEqual(len(set(check["expected"].values())), 3)

    def test_typescript_goldens_hold_and_library_differences_are_decomposed(self):
        self.assertTrue(all(self.report["typescript_goldens"].values()))
        comparisons = self.report["direct_pandas_ta"]["comparisons"]
        self.assertTrue(comparisons["ramp"]["ema_12"]["matches"])
        self.assertTrue(comparisons["ramp"]["bb_upper"]["matches"])
        flat_rsi = comparisons["flat"]["rsi_14"]
        market_adx = comparisons["market_shapes"]["adx_14"]
        self.assertEqual(flat_rsi["first_expected_value"], 50)
        self.assertIsNone(flat_rsi["first_observed_row"])
        self.assertGreater(market_adx["different_value_rows"], 0)
        self.assertFalse(self.report["direct_pandas_ta"]["all_match"])
        json.dumps(self.report, allow_nan=False)

    def test_local_windows_detect_positive_negative_and_boundary_examples(self):
        windows = self.report["local_windows"]
        self.assertEqual(windows["fresh_bullish_rows"], [21, 24])
        self.assertEqual(windows["fresh_bearish_rows"], [21, 24])
        self.assertEqual(windows["rvol_at_first_breakout"], 2)
        self.assertTrue(windows["today_high_and_volume_excluded_from_prior_windows"])
        self.assertTrue(windows["all_prefixes_match"])
        self.assertTrue(windows["breakout_prefixes_match"])
        self.assertTrue(windows["crossover_prefixes_match"])
        self.assertTrue(windows["zero_and_missing_volume_are_unavailable"])
        self.assertEqual(
            windows["crossovers"]["3/5"], {"bullish": [10], "bearish": [14]}
        )
        for periods in ("25/75", "50/200"):
            with self.subTest(periods=periods):
                self.assertTrue(windows["crossovers"][periods]["bullish"])
                self.assertTrue(windows["crossovers"][periods]["bearish"])

    def test_split_reconstructs_full_ohlcv_basis(self):
        split = self.report["split_basis"]
        self.assertTrue(split["adjusted_matches_unsplit"])
        self.assertTrue(split["adjusted_indicators_match_unsplit"])
        self.assertTrue(split["raw_has_mechanical_break"])
        self.assertFalse(split["adjusted_has_mechanical_break"])
        self.assertTrue(split["close_only_adjustment_is_invalid"])

    def test_divergence_first_observed_after_right_confirmation(self):
        confirmation = self.report["divergence_confirmation"]
        self.assertEqual(confirmation["price_pivot_rows"], [64, 91])
        self.assertEqual(confirmation["first_observed_row"], 96)
        self.assertTrue(confirmation["all_earlier_prefixes_exclude_event"])
        self.assertLess(confirmation["price"][1], confirmation["price"][0])
        self.assertGreater(confirmation["rsi"][1], confirmation["rsi"][0])


if __name__ == "__main__":
    unittest.main()
