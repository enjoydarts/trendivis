CREATE TABLE market_daily_scan_failures (
    job_id TEXT NOT NULL REFERENCES market_daily_scans (id) ON DELETE CASCADE,
    generation INTEGER NOT NULL CHECK (generation >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('delivery', 'processing')),
    failed_at INTEGER NOT NULL,
    replay_token TEXT,
    PRIMARY KEY (job_id, generation)
) STRICT, WITHOUT ROWID;
