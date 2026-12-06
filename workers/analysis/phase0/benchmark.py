"""Measure a real pandas-ta ROC call before and after Numba caches it."""

import hashlib
import json
import os
import resource
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory


def _measure_process() -> dict[str, object]:
    started = time.perf_counter()
    import pandas as pd
    import pandas_ta as ta

    import_seconds = time.perf_counter() - started
    prices = pd.Series([100 + index / 7 + (index % 11) * 0.3 for index in range(360)])
    started = time.perf_counter()
    cpu_started = time.process_time()
    cold = ta.roc(prices, length=20, talib=False)
    first_call_seconds = time.perf_counter() - started
    first_call_cpu_seconds = time.process_time() - cpu_started

    started = time.perf_counter()
    warm = ta.roc(prices, length=20, talib=False)
    warm_call_seconds = time.perf_counter() - started
    if not cold.equals(warm):
        raise RuntimeError("The in-process warm ROC differs from the first call")

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return {
        "import_seconds": import_seconds,
        "first_call_seconds": first_call_seconds,
        "first_call_cpu_seconds": first_call_cpu_seconds,
        "warm_call_seconds": warm_call_seconds,
        "peak_rss_kib": rss // 1024 if sys.platform == "darwin" else rss,
        "rows": len(warm),
        "computed_rows": int(warm.count()),
        "sha256": hashlib.sha256(
            warm.to_json(double_precision=12).encode()
        ).hexdigest(),
    }


def measure_numba() -> dict[str, object]:
    """Call ROC in two fresh interpreters using the same initially empty disk cache."""
    with TemporaryDirectory(prefix="trendivis-numba-") as cache_dir:
        env = {**os.environ, "NUMBA_CACHE_DIR": cache_dir, "NUMBA_DISABLE_JIT": "0"}
        command = [sys.executable, "-m", "phase0.benchmark"]
        first = json.loads(subprocess.check_output(command, env=env, timeout=180))
        cache_files = len(list(Path(cache_dir).rglob("*nb_roc*.nbc")))
        if not cache_files:
            raise RuntimeError("ROC did not create a Numba cache entry")
        cached = json.loads(subprocess.check_output(command, env=env, timeout=180))
        if first["sha256"] != cached["sha256"]:
            raise RuntimeError(
                "The cached ROC differs from the initially compiled result"
            )
        return {
            "indicator": "pandas_ta.roc(length=20)",
            "first_process": first,
            "cached_process": cached,
            "cache_files": cache_files,
        }


if __name__ == "__main__":
    print(json.dumps(_measure_process(), allow_nan=False))
