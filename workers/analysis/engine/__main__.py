"""Compute an offline feature snapshot batch from normalized JSON on stdin."""

import json
import sys

from .wire import analyze


def main() -> None:
    try:
        request = json.load(sys.stdin)
        if (
            not isinstance(request, dict)
            or not {"bars", "as_of", "calendar"} <= request.keys()
        ):
            raise ValueError("An object with bars, as_of, and calendar is required")
        if request.keys() - {"bars", "as_of", "calendar", "benchmark_bars"}:
            raise ValueError("Unknown snapshot input fields")
        result = analyze(
            request["bars"],
            as_of=request["as_of"],
            calendar=request["calendar"],
            benchmark_bars=request.get("benchmark_bars"),
        )
    except (TypeError, ValueError, OverflowError) as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(2) from exc
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
