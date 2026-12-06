import base64
import io
import unittest

import pyarrow.parquet as pq

from engine.batch_runner import calculate


def bar(identity, session, value):
    return {
        "instrument_id": identity,
        "market": "JP",
        "provider": "fixture",
        "currency": "JPY",
        "session": session,
        "available_at": session + "T06:00:00Z",
        "revision": "fixture-v1",
        "adjustment_policy": "raw",
        "open": value,
        "high": value + 1,
        "low": value - 1,
        "close": value,
        "volume": 1000,
        "quality_flags": [],
    }


class BatchRunnerTests(unittest.TestCase):
    def test_isolates_failed_row_and_writes_only_confirmed_parquet(self):
        sessions = ("2026-01-05", "2026-01-06", "2026-01-07")
        good = {"id": "0001", "bars": [bar("0001", date, 100) for date in sessions]}
        bad = {"id": "0002", "bars": [bar("0002", sessions[0], -2)]}
        result = calculate(
            {
                "as_of": "2026-01-06T06:00:00Z",
                "calendar": [
                    {"date": date, "closes_at": date + "T06:00:00Z"}
                    for date in sessions
                ],
                "instruments": [good, bad],
            }
        )
        self.assertEqual(len(result["snapshots"]["0001"]), 2)
        self.assertEqual(result["failures"], {"0002": "feature_input_invalid"})
        [partition] = result["partitions"]
        table = pq.read_table(io.BytesIO(base64.b64decode(partition["data"])))
        self.assertEqual(table.num_rows, 2)
        self.assertEqual(table["instrument_id"].to_pylist(), ["0001", "0001"])
        self.assertEqual(str(table.schema.field("session").type), "date32[day]")
