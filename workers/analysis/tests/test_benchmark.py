import unittest

from phase0.benchmark import measure_numba


class NumbaMeasurementTests(unittest.TestCase):
    def test_roc_has_identical_results_after_compiling_and_reloading_the_cache(self):
        result = measure_numba()
        self.assertEqual(result["indicator"], "pandas_ta.roc(length=20)")
        self.assertTrue(result["cache_files"])
        self.assertEqual(
            result["first_process"]["sha256"], result["cached_process"]["sha256"]
        )
        for sample in (result["first_process"], result["cached_process"]):
            self.assertEqual(sample["rows"], 360)
            self.assertEqual(sample["computed_rows"], 340)
            self.assertGreater(sample["peak_rss_kib"], 0)
            for timing in ("import_seconds", "first_call_seconds", "warm_call_seconds"):
                self.assertGreaterEqual(sample[timing], 0)
