"""Smoke tests against the installed OpenBB Python V5 extension."""

import importlib
import json
import unittest


class OpenBBProbeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            probe = importlib.import_module("phase0.openbb_probe")
        except ModuleNotFoundError as exc:
            if exc.name in {"phase0", "phase0.openbb_probe"}:
                raise AssertionError("the OpenBB runtime probe must exist") from exc
            raise
        cls.report = probe.run_openbb_checks()

    def test_all_nine_commands_return_observed_results(self):
        commands = self.report["commands"]
        self.assertEqual(
            set(commands),
            {
                "crossovers",
                "breakouts",
                "divergences",
                "candlestick_patterns",
                "oscillator_signals",
                "regime",
                "indicators",
                "multi",
                "screen",
            },
        )
        for name, result in commands.items():
            with self.subTest(command=name):
                self.assertGreater(result["rows"], 0)
                self.assertTrue(result["columns"])
                self.assertTrue(result["sample"])
        json.dumps(self.report, allow_nan=False)

    def test_breakout_report_captures_consecutive_breaches(self):
        breakout = self.report["commands"]["breakouts"]
        self.assertEqual(breakout["rows"], 4)
        self.assertEqual(breakout["enums"]["direction"], ["downside", "upside"])
        self.assertEqual(breakout["sample"][0]["band"], 101.0)
        self.assertEqual(breakout["sample"][1]["bars_in_range"], 1)

    def test_empty_event_results_are_accepted(self):
        for name in ("crossovers", "breakouts"):
            with self.subTest(command=name):
                self.assertEqual(self.report["empty_events"][name]["rows"], 0)

    def test_divergence_observation_tracks_the_input_prefix(self):
        observations = self.report["divergence_observations"]
        self.assertTrue(observations)
        self.assertEqual(
            [
                (
                    event["kind"],
                    event["confirmation_date"],
                    event["first_observed_as_of"],
                )
                for event in observations
            ],
            [("regular_bullish", "2024-05-07", "2024-05-14")],
        )

    def test_market_presets_expose_strict_crossover_behavior(self):
        crossovers = self.report["market_crossovers"]
        self.assertEqual(
            {
                market: [(event["date"], event["direction"]) for event in events]
                for market, events in crossovers.items()
            },
            {"JP": [("2025-02-03", "bearish")], "US": [("2025-03-07", "bearish")]},
        )

    def test_local_crossover_includes_moves_from_equality(self):
        local = self.report["local_market_crossovers"]
        self.assertEqual(local["JP"]["bullish"], ["2024-11-04"])
        self.assertEqual(local["US"]["bullish"], ["2024-11-04"])
        self.assertEqual(local["JP"]["bearish"], ["2025-02-03"])
        self.assertEqual(local["US"]["bearish"], ["2025-03-07"])

    def test_screen_as_of_matches_a_physical_prefix(self):
        screen = self.report["screen_as_of"]
        self.assertEqual(screen["anchor"], "2024-12-20")
        self.assertEqual(screen["anchor_matches"], screen["prefix_matches"])
        self.assertEqual(
            [match["symbol"] for match in screen["anchor_matches"]], ["SYNTH_A"]
        )
        self.assertEqual(screen["latest_matches"], [])

    def test_named_candlestick_fixture_detects_bullish_hammer(self):
        events = self.report["candle_events"]
        self.assertIn(
            {
                "date": "2024-01-02",
                "pattern": "hammer",
                "direction": "bullish",
                "confidence": 1.0,
            },
            events,
        )

    def test_rsi_joins_back_to_input_on_date(self):
        join = self.report["indicator_join"]
        self.assertEqual(join["indicator_columns"], ["date", "rsi"])
        self.assertEqual(join["input_rows"], join["joined_rows"])
        self.assertFalse(join["raw_columns_in_output"])
        self.assertFalse(join["unused_columns_in_output"])
