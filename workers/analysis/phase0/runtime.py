"""Record the installed dependency set and exercise local Parquet interoperability."""

import hashlib
import platform
from importlib import metadata, util
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
import pyarrow as pa
import pyarrow.parquet as pq
from packaging.requirements import Requirement

from .fixtures import ohlcv

LICENSE_DISTRIBUTIONS = ("openbb-core", "openbb-technical", "pandas-ta-openbb")
BAR_SCHEMA = pa.schema(
    [
        ("code", pa.string()),
        ("date", pa.date32()),
        ("open", pa.float64()),
        ("high", pa.float64()),
        ("low", pa.float64()),
        ("close", pa.float64()),
        ("volume", pa.float64()),
    ]
)


def _installed_version(name: str) -> str | None:
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def _locked_versions() -> dict[str, str]:
    lock = Path(__file__).resolve().parents[1] / "requirements.lock"
    versions = {}
    for line in lock.read_text(encoding="utf-8").splitlines():
        if not line or line[0].isspace() or line.startswith("#"):
            continue
        requirement = Requirement(line.removesuffix("\\").rstrip())
        if requirement.marker is None or requirement.marker.evaluate():
            versions[requirement.name] = next(iter(requirement.specifier)).version
    return versions


def _license(name: str) -> dict[str, object]:
    distribution = metadata.distribution(name)
    headers = distribution.metadata
    hashes = {}
    for path in distribution.files or ():
        if path.name.upper().startswith(("LICENSE", "LICENCE", "COPYING")):
            content = Path(distribution.locate_file(path)).read_bytes()
            hashes[path.as_posix()] = hashlib.sha256(content).hexdigest()
    return {
        "expression": headers.get("License-Expression"),
        "license": headers.get("License"),
        "declared_files": headers.get_all("License-File") or [],
        "files": hashes,
    }


def _parquet_roundtrip() -> dict[str, object]:
    bars = ohlcv()
    bars["date"] = bars["date"].dt.date
    bars["code"] = "0001"
    bars.loc[len(bars) // 2 :, "code"] = "130A"
    bars.loc[0, "volume"] = None
    bars.loc[1, "volume"] = 0.0
    fixture = pa.Table.from_pandas(bars, schema=BAR_SCHEMA, preserve_index=False)
    expected_rows = [tuple(row.values()) for row in fixture.to_pylist()]

    with TemporaryDirectory(prefix="trendivis-parquet-") as directory:
        arrow_path = Path(directory) / "pyarrow.parquet"
        duckdb_path = Path(directory) / "duckdb.parquet"
        pq.write_table(fixture, arrow_path)
        with duckdb.connect(":memory:") as connection:
            arrow_read = connection.read_parquet(str(arrow_path)).order("date")
            duckdb_types = [str(column_type) for column_type in arrow_read.types]
            duckdb_rows = arrow_read.fetchall()
            connection.register("fixture", fixture)
            connection.table("fixture").order("date").write_parquet(str(duckdb_path))
        duckdb_read = pq.read_table(duckdb_path)

    return {
        "rows": duckdb_read.num_rows,
        "types": {field.name: str(field.type) for field in duckdb_read.schema},
        "codes": sorted(set(duckdb_read["code"].to_pylist())),
        "null_volume_rows": duckdb_read["volume"].null_count,
        "zero_volume_rows": duckdb_read["volume"].to_pylist().count(0.0),
        "pyarrow_to_duckdb_exact": (
            duckdb_rows == expected_rows
            and duckdb_types
            == ["VARCHAR", "DATE", "DOUBLE", "DOUBLE", "DOUBLE", "DOUBLE", "DOUBLE"]
        ),
        "duckdb_to_pyarrow_exact": duckdb_read.equals(fixture, check_metadata=False),
    }


def runtime_report() -> dict[str, object]:
    """Return JSON-compatible evidence from the Python environment and local fixtures."""
    locked = _locked_versions()
    packages = {name: _installed_version(name) for name in locked}
    return {
        "python": platform.python_version(),
        "python_implementation": platform.python_implementation(),
        "system": platform.system(),
        "architecture": platform.machine(),
        "packages": packages,
        "packages_match_lock": packages == locked,
        "licenses": {name: _license(name) for name in LICENSE_DISTRIBUTIONS},
        "talib_present": util.find_spec("talib") is not None,
        "openbb_bundle_present": _installed_version("openbb") is not None,
        "openbb_provider_extensions": sorted(
            entry_point.name
            for entry_point in metadata.entry_points(group="openbb_provider_extension")
        ),
        "parquet": _parquet_roundtrip(),
    }
