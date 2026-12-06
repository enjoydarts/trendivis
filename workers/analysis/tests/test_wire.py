import json
import unittest

from engine.wire import analyze
from phase0.fixtures import ohlcv


def bars_for(instrument="001A"):
    bars = ohlcv()
    return [
        {
            "instrument_id": instrument,
            "market": "JP",
            "session": row.date.date().isoformat(),
            "provider": "synthetic",
            "revision": "fixture-v1",
            "available_at": f"{row.date.date()}T07:00:00Z",
            "currency": "JPY",
            "adjustment_policy": "split_adjusted",
            "open": float(row.open),
            "high": float(row.high),
            "low": float(row.low),
            "close": float(row.close),
            "volume": float(row.volume),
            "quality_flags": ["verified_price_adjustment"],
        }
        for row in bars.itertuples()
    ]


def fixture_analysis(bars, *, as_of, benchmark_bars=None):
    calendar = [
        {"date": row["session"], "closes_at": row["available_at"]} for row in bars_for()
    ]
    return analyze(bars, as_of=as_of, calendar=calendar, benchmark_bars=benchmark_bars)


def fixture_snapshots(bars, **options):
    return fixture_analysis(bars, **options)["snapshots"]


class SnapshotWireTests(unittest.TestCase):
    def test_preserves_identity_and_emits_null_as_invalid(self):
        bars = bars_for()
        snapshots = fixture_snapshots(bars, as_of=bars[-1]["available_at"])
        self.assertEqual(len(snapshots), len(bars))
        first, last = snapshots[0], snapshots[-1]
        self.assertEqual(first["instrument_id"], "001A")
        self.assertEqual(first["market"], "JP")
        self.assertEqual(first["price_basis"], "split_adjusted")
        self.assertIsNone(first["features"]["sma_200"])
        self.assertFalse(first["validity"]["sma_200"])
        self.assertTrue(last["validity"]["sma_200"])
        self.assertEqual(first["unavailable_reasons"]["sma_200"], "window_unavailable")
        self.assertTrue(last["input_revision"].startswith("sha256:"))
        json.dumps(snapshots, allow_nan=False)

    def test_history_after_as_of_does_not_change_visible_results(self):
        bars = bars_for()
        cutoff = bars[239]["available_at"]
        prefix = fixture_snapshots(bars[:240], as_of=cutoff)
        self.assertEqual(prefix, fixture_snapshots(bars, as_of=cutoff))
        self.assertEqual(prefix[-1]["session"], bars[239]["session"])

    def test_delayed_prior_bar_resets_history_until_it_is_available(self):
        bars = bars_for()
        cutoff = bars[239]["available_at"]
        delayed_at = bars[241]["available_at"]
        bars[238]["available_at"] = delayed_at
        when_delayed = fixture_snapshots(bars, as_of=cutoff)
        self.assertEqual(
            when_delayed, fixture_snapshots(bars[:238] + bars[239:], as_of=cutoff)
        )
        when_available = fixture_snapshots(bars, as_of=delayed_at)
        blocked = when_delayed[-1]
        recalculated = next(
            snapshot
            for snapshot in when_available
            if snapshot["session"] == blocked["session"]
        )
        self.assertIsNone(blocked["features"]["sma_25"])
        self.assertEqual(recalculated["available_at"], delayed_at)
        self.assertTrue(recalculated["validity"]["sma_25"])
        self.assertNotEqual(recalculated["input_revision"], blocked["input_revision"])

    def test_benchmark_must_be_comparable_and_known_at_cutoff(self):
        bars = bars_for()
        bench = bars_for("BENCH")
        cutoff = bars[239]["available_at"]
        comparison = fixture_snapshots(bars, as_of=cutoff, benchmark_bars=bench)
        self.assertAlmostEqual(comparison[-1]["features"]["relative_strength_20"], 0)
        bench[239]["available_at"] = bench[240]["available_at"]
        comparison = fixture_snapshots(bars, as_of=cutoff, benchmark_bars=bench)
        self.assertIsNone(comparison[-1]["features"]["relative_strength_20"])
        for bar in bench:
            bar["market"] = "US"
        with self.assertRaisesRegex(ValueError, "same market"):
            fixture_snapshots(bars, as_of=cutoff, benchmark_bars=bench)

    def test_rejects_duplicate_dates_mixed_bases_and_missing_flags(self):
        bars = bars_for()
        cutoff = bars[-1]["available_at"]
        with self.assertRaisesRegex(ValueError, "ascending"):
            fixture_snapshots([bars[0], bars[0]], as_of=cutoff)
        with self.assertRaisesRegex(ValueError, "basis"):
            fixture_snapshots(
                [bars[0], {**bars[1], "adjustment_policy": "raw"}], as_of=cutoff
            )
        with self.assertRaisesRegex(ValueError, "missing_close"):
            fixture_snapshots([{**bars[0], "close": None}], as_of=cutoff)

    def test_quarantines_unverified_splits_and_rejects_inconsistent_raw_secondary_prices(
        self,
    ):
        bars = bars_for()[:25]
        bars[-1]["quality_flags"] = []
        cutoff = bars[-1]["available_at"]
        snapshots = fixture_snapshots(bars, as_of=cutoff)
        self.assertIn("unverified_price_adjustment", snapshots[-1]["quality_flags"])
        self.assertEqual(
            snapshots[-1]["unavailable_reasons"]["sma_25"],
            "unverified_price_adjustment",
        )
        invalid_raw = {
            **bars[0],
            "adjustment_policy": "raw",
            "close_raw": bars[0]["close"] + 1,
        }
        with self.assertRaisesRegex(ValueError, "raw primary"):
            fixture_snapshots([invalid_raw], as_of=cutoff)

    def test_requires_confirmation_even_if_available_at_is_early(self):
        bar = bars_for()[0]
        valid = bar["available_at"]
        bar["available_at"] = valid.replace("T07:", "T06:")
        bar["ingested_at"] = valid
        self.assertEqual(fixture_snapshots([bar], as_of=bar["available_at"]), [])
        snapshot = fixture_snapshots([bar], as_of=valid)[0]
        self.assertEqual(snapshot["available_at"], valid)

    def test_batch_includes_causal_primitive_events(self):
        bars = bars_for()
        cutoff = bars[220]["available_at"]
        result = fixture_analysis(bars, as_of=cutoff)
        self.assertEqual(
            result["events"][0],
            {
                "session": bars[220]["session"],
                "kind": "crossover",
                "direction": "bull",
                "observed_at": cutoff,
            },
        )
        self.assertEqual(result, fixture_analysis(bars[:221], as_of=cutoff))

    def test_late_benchmark_does_not_change_primitive_observation_time(self):
        bars = bars_for()
        benchmark = bars_for("BENCH")
        cutoff = bars[220]["available_at"]
        later = cutoff.replace("T07:", "T08:")
        benchmark[220]["available_at"] = later
        initial = fixture_analysis(bars, as_of=cutoff, benchmark_bars=benchmark)
        after_benchmark = fixture_analysis(bars, as_of=later, benchmark_bars=benchmark)
        self.assertEqual(initial["events"], after_benchmark["events"])
        self.assertEqual(after_benchmark["snapshots"][-1]["available_at"], later)
