CREATE TABLE market_jquants_capture_witnesses (
    job_id TEXT PRIMARY KEY REFERENCES market_daily_scans (id) ON DELETE CASCADE,
    witnessed_at TEXT NOT NULL CHECK (
        strftime('%Y-%m-%dT%H:%M:%fZ', witnessed_at) IS witnessed_at
    ),
    pages_sha256 TEXT NOT NULL CHECK (
        length(pages_sha256) = 64 AND pages_sha256 NOT GLOB '*[^a-f0-9]*'
    ),
    pages_json TEXT NOT NULL CHECK (json_type(pages_json) = 'array')
) STRICT, WITHOUT ROWID;

CREATE TABLE market_import_capture_witnesses (
    import_id TEXT PRIMARY KEY REFERENCES market_import_jobs (id) ON DELETE CASCADE,
    witnessed_at TEXT NOT NULL CHECK (
        strftime('%Y-%m-%dT%H:%M:%fZ', witnessed_at) IS witnessed_at
    )
) STRICT, WITHOUT ROWID;

CREATE INDEX market_bar_observations_by_capture
    ON market_bar_observations (job_order, instrument_id, available_at DESC);
