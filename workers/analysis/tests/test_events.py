import unittest

from engine import calculate_features
from engine.events import detect_events
from phase0.fixtures import bars_from_closes, ohlcv


class BasicEventTests(unittest.TestCase):
    def test_market_periods_match_known_crosses(self):
        bars = ohlcv()
        features = calculate_features(bars)
        for market, bearish_row in (("JP", 285), ("US", 309)):
            with self.subTest(market=market):
                events = detect_events(bars, features, market)
                crosses = [event for event in events if event["kind"] == "crossover"]
                self.assertEqual(
                    crosses,
                    [
                        {
                            "session": bars.date.iloc[220].date().isoformat(),
                            "kind": "crossover",
                            "direction": "bull",
                        },
                        {
                            "session": bars.date.iloc[bearish_row].date().isoformat(),
                            "kind": "crossover",
                            "direction": "bear",
                        },
                    ],
                )

    def test_fresh_breakouts_require_strict_boundary_and_inclusive_volume_threshold(
        self,
    ):
        bars = bars_from_closes([100] * 20 + [101, 104, 106, 100, 109, 100, 112])
        bars.loc[[21, 22, 24, 26], "volume"] = [1500, 2000, 1000, 2000]
        features = calculate_features(bars)
        for direction, sample in (
            ("bull", bars),
            (
                "bear",
                bars.assign(
                    open=200 - bars.open,
                    close=200 - bars.close,
                    high=200 - bars.low,
                    low=200 - bars.high,
                ),
            ),
        ):
            with self.subTest(direction=direction):
                events = detect_events(sample, calculate_features(sample), "JP")
                self.assertEqual(
                    events,
                    [
                        {
                            "session": bars.date.iloc[row].date().isoformat(),
                            "kind": "breakout",
                            "direction": direction,
                        }
                        for row in (21, 26)
                    ],
                )
        self.assertEqual(features.rvol_20.iloc[21], 1.5)

    def test_touching_a_band_with_high_volume_is_not_a_breakout(self):
        bars = bars_from_closes([100] * 21 + [101])
        bars.loc[21, "volume"] = 2000
        features = calculate_features(bars)
        self.assertEqual(bars.close.iloc[21], features.donchian_high_20.iloc[21])
        self.assertEqual(features.rvol_20.iloc[21], 2)
        self.assertEqual(detect_events(bars, features, "US"), [])

    def test_missing_previous_row_or_band_cannot_create_fresh_event(self):
        bars = bars_from_closes([100] * 20 + [101, 104])
        bars.loc[21, "volume"] = 2000
        features = calculate_features(bars)
        missing_price = bars.copy()
        missing_price.loc[20, "open"] = None
        missing_band = features.copy()
        missing_band.loc[20, "donchian_high_20"] = None
        missing_volume = features.copy()
        missing_volume.loc[21, "rvol_20"] = None
        for sample, indicators in (
            (missing_price, features),
            (bars, missing_band),
            (bars, missing_volume),
        ):
            self.assertEqual(detect_events(sample, indicators, "US"), [])

    def test_prefix_has_the_same_events_as_full_history(self):
        bars = ohlcv()
        bars.loc[221, ["open", "low", "close"]] = [101.0, 100.5, 102.5]
        full = detect_events(bars, calculate_features(bars), "US")
        self.assertIn("breakout", {event["kind"] for event in full})
        for length in (1, 19, 199, 220, 221, 222, 223, 285, 310, len(bars)):
            with self.subTest(length=length):
                prefix = bars.iloc[:length]
                cutoff = prefix.date.iloc[-1].date().isoformat()
                self.assertEqual(
                    detect_events(prefix, calculate_features(prefix), "US"),
                    [event for event in full if event["session"] <= cutoff],
                )

    def test_rejects_unknown_market_and_misaligned_feature_rows(self):
        bars = ohlcv()
        features = calculate_features(bars)
        with self.assertRaises(ValueError):
            detect_events(bars, features, "ALL")
        with self.assertRaises(ValueError):
            detect_events(bars, features.iloc[:-1], "US")
        with self.assertRaises(ValueError):
            detect_events(bars.iloc[::-1], features.iloc[::-1], "US")
