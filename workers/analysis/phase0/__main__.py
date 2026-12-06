"""Run the versioned, offline Phase 0 compatibility checks."""

import argparse
import json
import sys
from contextlib import redirect_stdout


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--benchmark", action="store_true", help="Include cold/warm Numba measurements."
    )
    options = parser.parse_args()

    with redirect_stdout(sys.stderr):
        from .openbb_probe import run_openbb_checks
        from .parity import run_parity_checks
        from .runtime import runtime_report

        report = {
            "report_version": 1,
            "data": "synthetic",
            "runtime": runtime_report(),
            "openbb": run_openbb_checks(),
            "parity": run_parity_checks(),
        }
        if options.benchmark:
            from .benchmark import measure_numba

            report["numba"] = measure_numba()

    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
