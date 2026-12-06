CREATE TABLE market_jquants_pages (
    job_id TEXT NOT NULL REFERENCES market_daily_scans (id) ON DELETE CASCADE,
    session_date TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('master', 'prices')),
    ordinal INTEGER NOT NULL CHECK (ordinal > 0),
    input_cursor TEXT CHECK (length(input_cursor) BETWEEN 1 AND 4096),
    next_cursor TEXT CHECK (length(next_cursor) BETWEEN 1 AND 4096),
    row_count INTEGER NOT NULL CHECK (row_count >= 0),
    skipped_count INTEGER NOT NULL CHECK (skipped_count BETWEEN 0 AND row_count),
    observed_at TEXT NOT NULL,
    artifact_key TEXT NOT NULL,
    artifact_sha256 TEXT NOT NULL CHECK (length(artifact_sha256) = 64),
    PRIMARY KEY (job_id, phase, ordinal),
    CHECK ((ordinal = 1) = (input_cursor IS NULL)),
    CHECK (input_cursor IS NULL OR next_cursor IS NULL OR input_cursor <> next_cursor)
) WITHOUT ROWID;

CREATE UNIQUE INDEX market_jquants_pages_input_cursor
    ON market_jquants_pages (job_id, phase, coalesce(input_cursor, ''));
