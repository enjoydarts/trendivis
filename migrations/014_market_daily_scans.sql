CREATE TABLE market_daily_scans (
    id TEXT PRIMARY KEY NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixture', 'live')),
    provider TEXT NOT NULL,
    exchange TEXT NOT NULL,
    session_date TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'retry', 'complete', 'partial', 'failed')),
    available_at INTEGER NOT NULL,
    lease_token TEXT,
    UNIQUE (mode, provider, exchange, session_date),
    CHECK ((provider = 'jquants' AND exchange = 'JP') OR (provider = 'eodhd' AND exchange = 'US')),
    CHECK ((status = 'active') = (lease_token IS NOT NULL))
) WITHOUT ROWID;

CREATE INDEX market_daily_scans_ready ON market_daily_scans (mode, available_at, id)
    WHERE status IN ('queued', 'retry', 'active');

CREATE INDEX market_daily_scans_recent ON market_daily_scans (session_date DESC, id);

CREATE TABLE market_daily_scan_symbols (
    job_id TEXT NOT NULL REFERENCES market_daily_scans (id) ON DELETE CASCADE,
    symbol TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'complete', 'failed')),
    cursor TEXT,
    pages INTEGER NOT NULL DEFAULT 0 CHECK (pages >= 0),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    error_code TEXT,
    PRIMARY KEY (job_id, symbol),
    CHECK (status <> 'complete' OR (cursor IS NULL AND error_code IS NULL AND attempts = 0)),
    CHECK (status <> 'failed' OR error_code IS NOT NULL)
) WITHOUT ROWID;

CREATE INDEX market_daily_scan_symbols_status
    ON market_daily_scan_symbols (job_id, status, symbol);
