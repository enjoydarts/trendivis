"""Exercise the Phase 0 runtime report against the installed wheels."""

import importlib
import json
import platform
import unittest


class RuntimeReportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            runtime = importlib.import_module("phase0.runtime")
        except ModuleNotFoundError as exc:
            if exc.name == "phase0.runtime":
                raise AssertionError("the Phase 0 runtime report must exist") from exc
            raise
        cls.report = runtime.runtime_report()

    def test_reports_installed_lock_versions(self):
        self.assertEqual(self.report["python"], platform.python_version())
        self.assertEqual(self.report["architecture"], platform.machine())
        self.assertTrue(self.report["packages_match_lock"])
        packages = self.report["packages"]
        self.assertEqual(packages["pandas-ta-openbb"], "0.4.25")
        self.assertEqual(packages["openbb-core"], "2.0.1")
        self.assertEqual(packages["openbb-technical"], "2.0.1")
        for package in ("duckdb", "pyarrow", "numba", "llvmlite"):
            self.assertTrue(packages[package])
        json.dumps(self.report, allow_nan=False)

    def test_reports_released_license_metadata_and_wheel_files(self):
        licenses = self.report["licenses"]
        pandas_ta = licenses["pandas-ta-openbb"]
        self.assertEqual(pandas_ta["expression"], "MIT")
        self.assertTrue(pandas_ta["files"])
        for name in ("openbb-core", "openbb-technical"):
            license_report = licenses[name]
            self.assertEqual(
                license_report["expression"] or license_report["license"], "Apache-2.0"
            )
        for package in licenses.values():
            for path, checksum in package["files"].items():
                self.assertIn("LICENSE", path.upper())
                self.assertRegex(checksum, r"^[0-9a-f]{64}$")

    def test_reports_uninstalled_optional_bundles(self):
        self.assertFalse(self.report["talib_present"])
        self.assertFalse(self.report["openbb_bundle_present"])
        self.assertEqual(self.report["openbb_provider_extensions"], [])

    def test_cross_reads_parquet_with_exact_original_ohlcv(self):
        parquet = self.report["parquet"]
        self.assertEqual(parquet["rows"], 340)
        self.assertEqual(parquet["types"]["code"], "string")
        self.assertEqual(parquet["types"]["date"], "date32[day]")
        self.assertEqual(parquet["codes"], ["0001", "130A"])
        self.assertEqual(parquet["null_volume_rows"], 1)
        self.assertEqual(parquet["zero_volume_rows"], 1)
        self.assertTrue(parquet["pyarrow_to_duckdb_exact"])
        self.assertTrue(parquet["duckdb_to_pyarrow_exact"])
